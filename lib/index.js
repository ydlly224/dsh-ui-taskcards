/**
 * dsh-ui-taskcards — host half.
 *
 * Registers the capabilities the browser half (`./client.js`) consumes:
 *
 * 1. the agent tool `taskcard_notify` — the agent creates one 【待办任务】 card
 *    and presets the session that receives the task when the user presses
 *    「执行」 in the panel;
 * 2. the agent tool `taskcard_delete` — the agent asks the panel to remove a
 *    card again, addressed either by card id (cards this tool created, keyed
 *    `notify:<id>`) or by `(sessionId, content)` (titles captured from a
 *    session's todo list);
 * 3. the session projection `taskcards` — a per-session ring of the freshest
 *    notices plus the freshest deletion requests, read by the panel as
 *    `projectionValues.taskcards`.
 * 4. the login-fenced host route `POST /api/collab/taskcard-execute` —
 *    programmatic dispatch of one task to a session (or to a fresh session
 *    created in a workspace), with 10-minute requestId idempotency and a
 *    30-per-60s sliding-window rate limit (v0.7.0, fully additive).
 *
 * Both tools are main-agent only (`assertMainAgent`), and `delegationDepth` is
 * the *only* thing that decides: a session with `delegationDepth === 0` (or a
 * header that omits the field, which means top level) may call them, a session
 * with `delegationDepth >= 1` is refused, because the panel is a delivery
 * surface for finished work and a subagent must report its conclusion to the
 * main agent instead of filling the panel itself. A **forked main session**
 * counts as a main agent: a fork keeps `delegationDepth: 0` and merely records
 * its origin in `parentSession`, so `parentSession` says nothing about
 * delegation and must not gate these tools.
 *
 * Shared wire contract (keep in sync with ./client.js):
 *   projection key   "taskcards"
 *   projection state { notices: [], deletions: [] } | null      (stateVersion 2)
 *   rings            notices 20, deletions 50 (freshest kept)
 *   normalization    card titles compare after the client's `normText`
 *                    (case/punctuation/whitespace folded)
 *   session records  "plugin:ui-taskcards/notify", data = one notice
 *                    { id, target, content, createdAt }
 *                    (the pre-0.4 type "taskcards/notify" is still folded)
 *                    "plugin:ui-taskcards/delete", data = exactly one of
 *                    { kind: "id", id } | { kind: "content", sessionId, content }
 *                    (a `kind: "id"` record always carries the *complete* card
 *                    id: a unique prefix the caller passed is completed against
 *                    this session's own notices first — see `resolveDeleteId` —
 *                    because the client matches the literal key `notify:<id>`)
 *                    (only written when the calling session's own log shows the
 *                    card announced after its last deletion, or the caller passes
 *                    force; see `STATUS` — cards themselves live in the browser's
 *                    localStorage, which the host cannot query)
 *   tools            taskcard_notify({ target, content }) -> { ok, id, target }
 *                    taskcard_delete({ id } | { content }, force?)
 *                      -> { ok, kind, id? | content?, status }
 *                      status   deleted | already_deleted | forced |
 *                               not_found | submitted
 *   http route       POST /api/collab/taskcard-execute (v0.7.0) — registered on
 *                    the connection service inside the DSH login fence;
 *                    body { content, sessionId? | workspaceId?, requestId? } ->
 *                    200 { ok, sessionId, workspaceId?, requestId } or
 *                    { ok: false, reason } (reason table in the README)
 *
 * No npm *dependencies* on purpose: this plugin ships without `node_modules`, so
 * every schema below is a plain JSON-schema object and the projection
 * registry's schema slots — which are only ever used through `.parse` — get a
 * pass-through stand-in instead of a schemastery/zod schema. The single import,
 * the host's `appendPluginRecord`, is a guarded, optional peer (see below):
 * DSH 0.2.x exports it from `@deepseek-ai/dsh-session`, 0.3.0 moved it to
 * `@deepseek-ai/dsh-session-store`, and this module probes both.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { basename, dirname, join } from "node:path";

/** Cordis plugin name. */
export const name = "ui-taskcards";

/** Required host services: tool registration and the session projection registry. */
export const inject = ["tools", "sessionProjections"];

/**
 * Stand-in for the projection registry's `stateSchema`/`viewSchema` slots.
 * `@deepseek-ai/dsh-session-projection` only calls `.parse(value)` on them (fold,
 * snapshot read, change feed), so identity is exactly the behavior a plain-JSON
 * state needs — and it keeps the host half dependency-free.
 */
const passthrough = { parse: (value) => value };

/** Projection key the client reads from `projectionValues.taskcards`. */
const PROJECTION_KEY = "taskcards";
/**
 * Session event carrying one whole notice (the log's whole-value event rule).
 *
 * Written as a *plugin record*: an event committed through
 * `appendPluginRecord()`, which stamps `ignorable: true` on the envelope and
 * names the type under this package's own `plugin:` namespace. A bare
 * `session.append("taskcards/notify", ...)` produced a type outside the
 * harness's `KNOWN_SESSION_EVENT_TYPES` with no ignorable marker, so the
 * persistence read path rejected every session log that used this tool after a
 * host restart ("contains event type ... unknown ... not marked ignorable").
 */
const NOTICE_EVENT = "plugin:ui-taskcards/notify";
/** Pre-0.4 event type: history written by older builds must keep folding. */
const LEGACY_EVENT = "taskcards/notify";
/** Every event type that folds into one notice. */
const NOTICE_EVENTS = new Set([NOTICE_EVENT, LEGACY_EVENT]);
/** Ring size: the panel only needs the freshest cards. */
const MAX_NOTICES = 20;
/**
 * Ceiling on one card's body text, in characters.
 *
 * A report-style notification routinely runs to a few thousand characters, so
 * the old 4000 ceiling cut real content off mid-sentence with no trace: the tool
 * still answered "card created", the panel showed a complete-looking card, and
 * the missing tail was only discoverable by diffing against what the caller sent.
 * The ceiling is therefore both raised and made *visible* ({@link readArguments}
 * appends a truncation marker), so an over-long body is obvious to the reader
 * instead of silently lossy.
 */
const MAX_NOTICE_CONTENT = 20000;
/**
 * Session event carrying one deletion request for a card this plugin created.
 *
 * A plugin record like {@link NOTICE_EVENT}, so it commits through the same
 * guarded path with the same failure policy. `data` carries exactly one of two
 * addresses:
 *
 *   { kind: "id", id }                        -> drop diffKey `notify:<id>`
 *   { kind: "content", sessionId, content }    -> drop diffKey
 *                                                `<sessionId>:<normText(content)>`
 *
 * The client applies each entry to both the live and the archived list and
 * dedupes by entry fingerprint, so replaying a log never removes a card twice.
 */
const DELETE_EVENT = "plugin:ui-taskcards/delete";
/** Ring size for deletion requests: enough history for a panel that missed a fold. */
const MAX_DELETIONS = 50;
/**
 * Session event carrying a whole todo list (`{ todos: TodoItem[] }`).
 *
 * It is the only *existence* evidence the host has for the `content` address of
 * {@link DELETE_EVENT}: a card captured from this session's todo list was
 * necessarily announced by one of these snapshots, so a title that never appears
 * in any of them never became a card here.
 */
const TODO_EVENT = "todo/write";

/**
 * Outcome statuses of `taskcard_delete`.
 *
 * The cards live in the browser's localStorage, so the host cannot query them.
 * It *can* read the calling session's own event log ({@link inspectCardHistory}),
 * which is enough to tell "this session announced such a card" from "this
 * session has already deleted it" — and therefore to refuse a deletion that
 * cannot hit anything instead of silently reporting success.
 */
const STATUS = Object.freeze({
  /** The newest announcement of the card is newer than any deletion, so this call wrote it. */
  DELETED: "deleted",
  /**
   * A deletion record is newer than the newest announcement: nothing was written,
   * so replayed calls are harmless.
   */
  ALREADY_DELETED: "already_deleted",
  /** The log shows no such card but the caller passed `force`: the record was written anyway. */
  FORCED: "forced",
  /** The log shows no such card and `force` was absent: nothing was written. */
  NOT_FOUND: "not_found",
  /**
   * The log could not be read — unreadable, or skipped because it exceeds the
   * safe-read size gate — so existence is unknown: the record was written
   * (pre-0.4 behavior).
   */
  SUBMITTED: "submitted"
});

/**
 * Packages that may carry the host commit path for plugin records, in probe order.
 *
 * `appendPluginRecord` moved in DSH **0.3.0**: `@deepseek-ai/dsh-session` stopped
 * exporting it and `@deepseek-ai/dsh-session-store` took it over (verified live on
 * 0.3.0-rc.1 — the old specifier resolves but yields `undefined`, which is why the
 * probe checks the *shape* and not just the import). The store is probed first and
 * the pre-0.3 session package second, so one build of this plugin runs on both
 * generations. A host that resolves neither leaves {@link appendPluginRecord}
 * `null`, and the tools report the missing capability instead of writing an
 * unreadable session log; every candidate is guarded separately, because a package
 * that is absent on one generation must not abort the probe for the other.
 */
const APPEND_RECORD_PACKAGES = [
  "@deepseek-ai/dsh-session-store",
  "@deepseek-ai/dsh-session"
];

/**
 * Host commit path for plugin records, resolved once at load.
 *
 * These packages are host peers rather than dependencies (the plugin ships without
 * `node_modules`), so each import is guarded: whichever candidate resolves to a
 * function wins, and a host that resolves none leaves this `null`. From this
 * plugin's directory the specifier resolves through the harness install to the very
 * module instance the host itself loaded — `appendPluginRecord` reaches a private
 * method of the `Session` class, so a second copy of the package would not accept
 * the live session objects.
 */
/**
 * Bare-specifier resolution works when the host's plugin loader is in charge (it
 * routes `@deepseek-ai/*` into the harness install), but plain Node — the test
 * runner, a script that imports this module directly — resolves relative to *this
 * file* and finds nothing. The fallback below therefore derives absolute paths from
 * packages that do resolve, so the same probe works in both contexts.
 *
 * @param specifier - the package specifier to resolve.
 * @returns the imported namespace, or `null` when nothing resolved.
 */
async function importHostPackage(specifier) {
  try {
    return await import(specifier);
  } catch {
    // Fall through to the absolute-path probes.
  }
  // Probe 2: sibling of a package that DOES resolve through the host install.
  const require = createRequire(import.meta.url);
  const anchors = ["@deepseek-ai/dsh-session-store", "@deepseek-ai/dsh-session", "@deepseek-ai/dsh/package.json"];
  const suffixes = [
    "lib/index.js",
    "index.js"
  ];
  for (const anchor of anchors) {
    let anchorPath = null;
    try {
      anchorPath = require.resolve(anchor);
    } catch {
      continue;
    }
    // <install>/node_modules/@deepseek-ai/<pkg>/lib/index.js — walk up from the
    // anchor to the directory that holds the @deepseek-ai scope.
    let dir = dirname(anchorPath);
    for (let depth = 0; depth < 6; depth += 1) {
      if (basename(dir) === "@deepseek-ai") break;
      dir = dirname(dir);
    }
    if (basename(dir) !== "@deepseek-ai") continue;
    const scopeDir = dir;
    const pkgName = specifier.slice("@deepseek-ai/".length);
    for (const suffix of suffixes) {
      try {
        return await import(pathToFileURL(join(scopeDir, pkgName, suffix)).href);
      } catch {
        // try the next suffix
      }
    }
  }
  return null;
}

let appendPluginRecord = null;
for (const specifier of APPEND_RECORD_PACKAGES) {
  try {
    const mod = await importHostPackage(specifier);
    const candidate = mod === null || mod === undefined ? undefined : mod.appendPluginRecord;
    if (typeof candidate === "function") {
      appendPluginRecord = candidate;
      break;
    }
  } catch {
    // Absent on this host generation: try the next candidate rather than giving up.
  }
}

/** UUID v4 with a crypto.randomUUID fallback for older Node runtimes. */
function newId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
    const r = Math.floor(Math.random() * 16);
    const v = ch === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Normalize a card title exactly the way the browser half does (`normText` in
 * ./client.js): lower-case, every run of whitespace *or* Unicode punctuation
 * collapsed to one space, both ends trimmed.
 *
 * Both halves must apply the *same* rule, because they decide about the same
 * card: the client keys a captured todo card by
 * `<sessionId>:<normText(content)>` and compares an incoming deletion record with
 * that very key. A stricter host rule would answer `not_found` for a card the
 * client would happily remove ("Deploy X" vs "deploy x", "部署：镜像" vs
 * "部署 镜像"), which is exactly the false negative this helper exists to remove;
 * a looser rule would write records that match nothing while reporting
 * `deleted`.
 *
 * `\p{P}` is a Unicode property escape, so the `u` flag is mandatory — without it
 * the pattern is a syntax error on older Node and a different (ASCII-only) class
 * elsewhere. The host tests pin the agreement with ./client.js.
 *
 * @param value - anything; `null`/`undefined` normalize to the empty string.
 * @returns the normalized text.
 */
function normText(value) {
  return String(value == null ? "" : value)
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, " ")
    .trim();
}

/** Model-facing argument schema for `taskcard_notify`. */
const parameters = {
  type: "object",
  additionalProperties: false,
  properties: {
    target: { type: "string" },
    content: { type: "string" }
  },
  required: ["target", "content"]
};

/** Canonical tool result schema. */
const resultSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    ok: { type: "boolean" },
    id: { type: "string" },
    target: { type: "string" }
  },
  required: ["ok", "id", "target"]
};

/**
 * Model-facing argument schema for `taskcard_delete`.
 *
 * Neither address is `required`: the contract is "exactly one of them", which
 * plain JSON Schema cannot state without `oneOf`, so `readDeleteArguments`
 * enforces the exclusivity and the non-emptiness at call time. `force` is the
 * escape hatch for a `not_found` verdict the caller knows to be wrong (the card
 * came from another session, or from a build whose history predates this log).
 */
const deleteParameters = {
  type: "object",
  additionalProperties: false,
  properties: {
    id: { type: "string" },
    content: { type: "string" },
    force: { type: "boolean" }
  }
};

/**
 * Canonical result schema for `taskcard_delete`.
 *
 * `status` is required and mirrors {@link STATUS}: it says whether a deletion
 * record was written and, when it was not, why — `ok` alone cannot express
 * "handled, but there was nothing to delete".
 */
const deleteResultSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    ok: { type: "boolean" },
    kind: { type: "string" },
    id: { type: "string" },
    content: { type: "string" },
    status: { type: "string", enum: Object.values(STATUS) }
  },
  required: ["ok", "kind", "status"]
};

/**
 * Cut `s` to at most `n` UTF-16 code units without ending on half a character.
 *
 * The ceilings are measured in code units ({@link MAX_NOTICE_CONTENT} is
 * `String#length`) because that is the unit every other comparison uses, but one
 * user-visible character can occupy two of them. A cut that lands between the two
 * halves of a surrogate pair leaves a lone high surrogate at the end of the kept
 * text: the panel renders it as a replacement glyph, and the stored body is then
 * neither a clean prefix of what the caller sent nor shorter by a meaningful
 * amount. Dropping that orphan costs one code unit, which is invisible next to a
 * truncation marker.
 *
 * @param s - the string to cut.
 * @param n - target length in code units; `<= 0` yields the empty string.
 * @returns a prefix of `s` of at most `n` code units, never ending on a high surrogate.
 */
function safeCut(s, n) {
  if (n <= 0) return "";
  if (n >= s.length) return s;
  const code = s.charCodeAt(n - 1);
  return code >= 0xd800 && code <= 0xdbff ? s.slice(0, n - 1) : s.slice(0, n);
}

/**
 * Validate the model-supplied arguments. A raw `tools.register()` definition
 * does not get the implicit parameter validation `defineTool` installs, so the
 * tool enforces its own declared schema here. Whitespace-padded values are
 * trimmed: `target` is matched against session titles/id prefixes and `content`
 * becomes the card title, so surrounding whitespace only breaks matching.
 *
 * @param args - parsed call arguments, however malformed.
 * @returns the normalized `{ target, content }`.
 * @throws when either field is missing or not a non-empty string.
 */
function readArguments(args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("taskcard_notify expects an object argument { target, content }");
  }
  const target = typeof args.target === "string" ? args.target.trim().slice(0, 200) : "";
  const raw = typeof args.content === "string" ? args.content.trim() : "";
  // Truncate only at {@link MAX_NOTICE_CONTENT}, and say so in the body: a card
  // that silently loses its tail reads as complete, which is worse than a short
  // card that shows where it was cut. The marker is paid for *out of* the ceiling
  // rather than appended on top of it: a body cut at the full ceiling plus a marker
  // overshot {@link MAX_DELETE_CONTENT} by the marker's length, and such a card
  // could then only be deleted by id — the title address, which is the one an agent
  // can reproduce from the card it just created, was refused as "too long". Keeping
  // the whole stored body inside the ceiling keeps both addresses usable.
  let content = raw;
  if (raw.length > MAX_NOTICE_CONTENT) {
    const marker = `\n\n…（内容过长已截断：原文 ${raw.length} 字，上限 ${MAX_NOTICE_CONTENT} 字）`;
    const cut = Math.max(0, MAX_NOTICE_CONTENT - marker.length);
    content = safeCut(raw, cut) + marker;
  }
  if (!target) {
    throw new Error("taskcard_notify.target must be a non-empty string: the target session title or a session-id prefix");
  }
  if (!content) {
    throw new Error("taskcard_notify.content must be a non-empty string: the task the card dispatches");
  }
  return { target, content };
}

/**
 * Length ceilings for the two deletion addresses. They bound the committed
 * record, and they *reject* rather than truncate: the client matches an address
 * against a card key, so a silently shortened value would match nothing while
 * the tool still reported success. {@link MAX_NOTICE_CONTENT} is the cap the
 * notice path already applies to card bodies, and this one must track it: a card
 * the panel accepted must stay addressable by content, so lowering the delete
 * ceiling below the notice ceiling would make the longest legal cards
 * undeletable by title. Ids are generated, so 200 is generous.
 */
const MAX_DELETE_ID = 200;
/** Must stay == {@link MAX_NOTICE_CONTENT}: every body the panel can hold must be deletable by title. */
const MAX_DELETE_CONTENT = 20000;

/**
 * Validate the model-supplied `taskcard_delete` arguments: exactly one non-empty
 * address, with both fields trimmed first (the panel compares normalized text,
 * so surrounding whitespace only breaks matching).
 *
 * @param args - parsed call arguments, however malformed.
 * @returns `{ kind: "id", id, force }` or `{ kind: "content", content, force }`.
 * @throws when neither address or both addresses are supplied, one is too long,
 *   or the content address normalizes to the empty string — such a title could
 *   never match a card, so the call is refused instead of answered `not_found`.
 */
function readDeleteArguments(args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("taskcard_delete 需要对象参数：{ id } 或 { content }（二选一）");
  }
  const id = typeof args.id === "string" ? args.id.trim() : "";
  const content = typeof args.content === "string" ? args.content.trim() : "";
  if (id && content) {
    throw new Error(
      "taskcard_delete 只能二选一：请只传 id（按卡片 id 删除）或 content（按卡片标题内容删除），不要同时传两者"
    );
  }
  if (!id && !content) {
    throw new Error(
      "taskcard_delete 需要恰好一个非空参数：id（非空字符串，卡片 id）或 content（非空字符串，卡片标题内容）；两者都为空时无法确定删除目标"
    );
  }
  if (id.length > MAX_DELETE_ID) {
    throw new Error(`taskcard_delete.id 过长（${id.length} > ${MAX_DELETE_ID}）：id 是 taskcard_notify 返回的卡片 id，请直接使用该返回值`);
  }
  if (content.length > MAX_DELETE_CONTENT) {
    throw new Error(`taskcard_delete.content 过长（${content.length} > ${MAX_DELETE_CONTENT}），无法作为卡片标题精确匹配；请在【待办任务】面板手动删除这张卡片`);
  }
  // A punctuation-only title survives the `trim()` above but normalizes to the
  // empty string. The client keys a captured todo card by
  // `<sessionId>:<normText(content)>` and ignores a deletion entry whose
  // normalized text is empty, while this host would answer `not_found`/`forced`
  // — two halves disagreeing about whether anything was deleted. Refusing here,
  // before the existence decision and before any record is written, keeps the
  // one outcome the caller can act on: nothing was (or can be) deleted, so pass
  // a real title or the card id. Pure whitespace never reaches this check: the
  // non-empty test above already refuses it, with the same effect (throw, no
  // record, no status).
  if (content && normText(content) === "") {
    throw new Error(
      "taskcard_delete content 归一化后为空（纯空白/标点），无法定位待办卡片；请改用 id 模式或提供可识别的标题内容"
    );
  }
  // Only a literal `true` forces: `force` bypasses the not_found guard, so a
  // sloppy truthy value ("true", 1) must not be able to disable that check.
  const force = args.force === true;
  return id ? { kind: "id", id, force } : { kind: "content", content, force };
}

/**
 * Read the calling session's own events synchronously, or report why not.
 *
 * **This is the FIRST-choice channel, not the fallback — deliberately.**
 * `Session#ownEvents()` is `@deprecated` on DSH 0.2.2-rc.5 ("Existing logic may
 * remain unmigrated for now, but new calls are prohibited", Agent Note
 * 2026-09-09-deprecate-synchronous-session-event-reads), and this plugin calls it
 * anyway because it is the **only** read that cannot block the host's event
 * loop: it returns `snapshotEvents(inheritedEventCount)` — the log's cached
 * snapshot reused verbatim when nothing is inherited, otherwise one
 * `Array#slice` of the child-owned tail. The supported channel,
 * `ctx.sessionQuery.readSession()`, is *synchronous inside*: it builds
 * `Session.create(...)` (which deep-copies and replay-validates every event via
 * `snapshotJsonValue` → `walkJsonValue`, @deepseek-ai/dsh-session
 * lib/index.js:1130/1456/1480) and then `events.map(snapshotSessionEvent)`.
 * On this machine that blocked the main thread for tens of seconds on the
 * 147MB / 143MB / 106MB zstd session logs (hundreds of thousands of events), so
 * dsh web's HTTP and WebSocket links stopped answering — a hung server, not a
 * slow call. Hence: read live first, and reach `readSession` only when the live
 * read is unavailable *and* the log passes the size gate
 * ({@link READ_SESSION_MAX_EVENTS} / {@link READ_SESSION_MAX_BYTES}) — see
 * {@link readOwnEventLogForDelete}.
 *
 * The read is fork-safe — it starts after the fork-inherited prefix, so a session
 * that merely inherited an ancestor's cards must not treat them as its own; the
 * async channel reproduces exactly that with `inheritedEventCount`. Every
 * unreadable case (the accessor missing on a stub session, a throw from a host
 * build that dropped the deprecated method, a non-array result) answers
 * `events: null` = "unknown", never "empty": an empty log would turn every
 * deletion into `not_found` and make the tool useless. The `reason` is only
 * ever logged — it carries no data from the log.
 *
 * @param session - the session that owns the tool call.
 * @returns `{ events, reason }`; `events` is the own-event array or `null` when
 *   existence cannot be judged, `reason` labels the outcome for the debug log.
 */
function probeOwnEventLog(session) {
  if (session === null || typeof session !== "object") return { events: null, reason: "no-session" };
  let read;
  try {
    read = session.ownEvents;
  } catch {
    return { events: null, reason: "ownEvents-threw" };
  }
  if (typeof read !== "function") return { events: null, reason: "ownEvents-missing" };
  try {
    const events = read.call(session);
    return Array.isArray(events)
      ? { events, reason: "ownEvents" }
      : { events: null, reason: "ownEvents-not-array" };
  } catch {
    return { events: null, reason: "ownEvents-threw" };
  }
}

/**
 * Budget for one `ctx.sessionQuery` read, in milliseconds.
 *
 * **A budget is not a cancellation.** `readSession` takes no AbortSignal and its
 * expensive half runs *synchronously* host-side (`Session.create` +
 * `events.map(snapshotSessionEvent)`), so an expiry here only stops the caller
 * from *awaiting* the promise: the host keeps cloning and validating the whole
 * log on the main thread until it is done, and the event loop stays blocked
 * meanwhile. The 750ms ceiling therefore protects the *call* latency only.
 *
 * The real defence is the size gate below: a session whose log is too big never
 * reaches `readSession` at all, so the synchronous work it would do is never
 * started. Keep both — the timeout so one anomalous medium session cannot pin a
 * delete call, the gate so nothing big enough to freeze the host is ever read
 * that way.
 */
const SESSION_QUERY_TIMEOUT_MS = 750;

/**
 * Largest own-log the async `readSession` channel may be asked for, in events.
 *
 * `readSession` deep-copies and replay-validates the **complete raw log**
 * (inherited fork prefix included) on the main thread before it resolves, and the
 * cost is linear in that length. The 2026-11 production incident: three session
 * logs of 147MB / 143MB / 106MB (hundreds of thousands of events) were read this
 * way on every `taskcard_delete`, each read synchronously blocking the event loop
 * for tens of seconds until dsh web's HTTP/WebSocket traffic stopped being
 * served. ``settleWithin`` did not help — see {@link SESSION_QUERY_TIMEOUT_MS}.
 *
 * 50 000 events is far above a normal session (~17k on this host) and far below
 * the sizes that froze it. Evaluated against the log length (`Session#seq`,
 * inherited prefix included — the conservative reading) before any read starts.
 */
const READ_SESSION_MAX_EVENTS = 50_000;

/**
 * Largest own-log the async `readSession` channel may be asked for, in bytes of
 * raw log.
 *
 * Same reasoning as {@link READ_SESSION_MAX_EVENTS}, measured the way the incident
 * was measured. The byte size is used only when the session already exposes it
 * cheaply ({@link BYTE_SIZE_KEYS}); nothing here measures or serializes the log to
 * find out, because that would be the very work being avoided. When the size is
 * unknown the event count alone decides.
 */
const READ_SESSION_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Cheap, already-computed byte-size fields a session (or its header) may carry.
 *
 * A live `Session` on rc.5 exposes none of them (its surface is `header`, `id`,
 * `seq`, `isOwnSeq`, `ownEvents`, …), so in practice the byte half of the gate
 * stays unknown and only the event count guards `readSession`. The list exists so
 * that a build which *does* publish a size is honoured without this plugin ever
 * deriving one: probing a getter is free, serializing the log to measure it is
 * exactly the cost the gate exists to avoid.
 */
const BYTE_SIZE_KEYS = Object.freeze(["byteLength", "logBytes", "logSizeBytes"]);

/** Cheap event-count fields to try when `Session#seq` is unavailable. */
const EVENT_COUNT_KEYS = Object.freeze(["eventCount", "eventsCount", "eventLogLength", "seq"]);

/**
 * First finite, non-negative number among `keys` on `record`, or `null`.
 *
 * Every read is guarded: a stub/proxy-backed session can throw on an undeclared
 * member, and this helper is on the delete path, where no probe may ever escape as
 * an exception.
 *
 * @param record - the object to probe (a session or its header).
 * @param keys - candidate property names, in preference order.
 * @returns the truncated count, or `null` when nothing usable is exposed.
 */
function numericProbe(record, keys) {
  if (record === null || typeof record !== "object") return null;
  for (const key of keys) {
    try {
      const value = record[key];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.trunc(value);
    } catch {
      // Undeclared member on a strict proxy — try the next candidate.
    }
  }
  return null;
}

/**
 * Estimate the size of the log `readSession` would have to clone, without doing
 * any of that work.
 *
 * `Session#seq` is `this.log.length` (the `seq = log.length` contiguity contract)
 * and therefore free, but it counts the fork-inherited prefix too — the whole raw
 * log, which is exactly what `readSession` copies, so the over-estimate for a fork
 * is the *correct* figure for this gate. The persisted header is consulted only
 * when the live getter is missing (a stub session, a host build without `seq`).
 *
 * Either half may stay `null` = "unknown", and the gate then simply cannot rule
 * that dimension out — see {@link readSessionGate}.
 *
 * @param session - the session that owns the tool call.
 * @returns `{ events, bytes }`, each a count or `null` when unknown.
 */
function sessionSizeEstimate(session) {
  const estimate = { events: null, bytes: null };
  if (session === null || typeof session !== "object") return estimate;
  try {
    const seq = session.seq;
    if (typeof seq === "number" && Number.isFinite(seq) && seq >= 0) estimate.events = Math.trunc(seq);
  } catch {
    // No seq on this session shape — fall through to the header probe.
  }
  let header = null;
  try {
    header = session.header;
  } catch {
    header = null;
  }
  if (estimate.events === null) estimate.events = numericProbe(header, EVENT_COUNT_KEYS);
  estimate.bytes = numericProbe(session, BYTE_SIZE_KEYS);
  if (estimate.bytes === null) estimate.bytes = numericProbe(header, BYTE_SIZE_KEYS);
  return estimate;
}

/**
 * Decide whether the async `readSession` channel may be used for this session.
 *
 * Any limit reached blocks the read, because the read cannot be interrupted once
 * started (see {@link SESSION_QUERY_TIMEOUT_MS}): on an over-limit log the only
 * safe answer is the live read, already attempted by the caller, and then `null`
 * = "existence unknown" ({@link STATUS.SUBMITTED}) — never a frozen host.
 *
 * @param size - the estimate from {@link sessionSizeEstimate}.
 * @returns `null` when the read is allowed, otherwise the skip reason for the log.
 */
function readSessionGate(size) {
  // Inclusive: "50,000 events or more must be refused". A log exactly at a limit
  // is already too big — the measured synchronous half of readSession at 50k
  // events was ~184ms of blocked main thread, over the 100ms budget this gate
  // exists to enforce, so `>=` is the only bound that keeps the promise.
  if (size.events !== null && size.events >= READ_SESSION_MAX_EVENTS) {
    return `skip-readSession:events=${size.events}>=${READ_SESSION_MAX_EVENTS}`;
  }
  if (size.bytes !== null && size.bytes >= READ_SESSION_MAX_BYTES) {
    return `skip-readSession:bytes=${size.bytes}>=${READ_SESSION_MAX_BYTES}`;
  }
  return null;
}

/**
 * The calling session's id, or `null` when the session carries none.
 *
 * Used as the address of the async channel. `session.id` is the non-deprecated
 * getter; `header.id` is its durable copy and the only field a stub session (and
 * every pre-rc host) sets, so both are accepted. A stub with neither simply
 * skips the async channel and leaves the synchronous fallback in charge — this
 * helper never throws, because it must not be able to break a delete call.
 *
 * @param session - the session that owns the tool call.
 * @returns a non-empty id, or `null`.
 */
function sessionIdOf(session) {
  try {
    if (session === null || typeof session !== "object") return null;
    const id = session.id;
    if (typeof id === "string" && id !== "") return id;
  } catch {
    // A proxy-backed stub may throw on an undeclared member.
  }
  try {
    const headerId = session === null || typeof session !== "object" ? undefined : session.header?.id;
    if (typeof headerId === "string" && headerId !== "") return headerId;
  } catch {
    // Same: never let the probe escape.
  }
  return null;
}

/**
 * Cut a complete raw log down to this session's own range.
 *
 * `inheritedEventCount` is the exact fork-inherited prefix length the snapshot
 * carries, so truncating at it reproduces the fork-safe rule `ownEvents()`
 * encodes: inherited cards are history, not this session's announcements, and a
 * fork must not be able to delete cards it only inherited. `seq` doubles as the
 * index in a contiguous log and filtering on it is the exact form when every
 * event carries a finite one (the same convention {@link inspectCardHistory}
 * uses for its ordering); the plain index slice is the fallback for a log whose
 * events omit `seq`.
 *
 * @param events - the complete raw event log from the snapshot.
 * @param inheritedEventCount - the snapshot's fork-inherited prefix length.
 * @returns the own-range events, in log order (possibly empty).
 */
function ownEventRange(events, inheritedEventCount) {
  const list = Array.isArray(events) ? events : [];
  const cut = Number.isFinite(inheritedEventCount) && inheritedEventCount > 0
    ? Math.trunc(inheritedEventCount)
    : 0;
  if (cut <= 0) return list;
  const sequenced = list.every(
    (event) => event !== null && typeof event === "object" && Number.isFinite(event.seq)
  );
  return sequenced ? list.filter((event) => event.seq >= cut) : list.slice(cut);
}

/**
 * Settle one promise, or answer `null` when it does not settle within `ms`.
 *
 * **This does not cancel anything.** `readSession` takes no AbortSignal, and the
 * expensive half of it runs synchronously host-side (see
 * {@link SESSION_QUERY_TIMEOUT_MS}), so an expiry only stops *this* caller from
 * awaiting: the read keeps running and keeps the event loop blocked until it
 * finishes. Do not treat the budget as a safeguard for the host — that is what
 * {@link READ_SESSION_MAX_EVENTS} is for. What this wrapper does buy is that a
 * read nobody waits for any more cannot surface as an unhandled rejection and
 * take the host process down: both settle paths are attached below. The budget
 * timer is cleared on every settle, so it can only ever outlive the promise in
 * the expiry case — which is exactly where it has to fire.
 *
 * @param promise - the promise to race.
 * @param ms - budget in milliseconds.
 * @param onExpire - optional callback fired when the budget expires, so the
 *   caller can log "timeout" instead of conflating it with a rejection.
 * @returns the promise's value, or `null` on expiry/failure.
 */
function settleWithin(promise, ms, onExpire) {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      // Lets the caller label its debug line "timeout" rather than the catch-all
      // "unavailable"; it cannot change the outcome.
      if (typeof onExpire === "function") onExpire();
      settle(null);
    }, ms);
    promise.then(settle, () => settle(null));
  });
}

/**
 * One-line, bounded rendering of a thrown value for the debug log: no stack and
 * no newlines, so one log entry stays one line.
 *
 * @param error - anything thrown.
 * @returns at most 200 characters.
 */
function describeFailure(error) {
  try {
    const text = error instanceof Error ? error.message : String(error);
    return text.replace(/\s+/g, " ").trim().slice(0, 200) || "unknown error";
  } catch {
    return "unknown error";
  }
}

/**
 * Read this session's own events through the host's asynchronous
 * `ctx.sessionQuery` service, or `null` when that channel cannot answer.
 *
 * Why `readSession` and not `inspectSession`: the migration target is
 * "no new calls to a deprecated reader". `inspectSession(id, s => s.ownEvents())`
 * would keep calling one from plugin code, and rc.5's `Session` exposes **no**
 * non-deprecated event enumeration to put in the getter instead — the public
 * prototype is `surface`, `id`, `eventAt` (deprecated), `snapshotEvents`
 * (deprecated), `ownEvents` (deprecated), `isOwnSeq`, `seq`,
 * `currentBatchPublication`, `append`, `requestHeader`, `requestContext`,
 * `toolHistory`, `deriveMessages`, `deriveEventMessage`: no `events` getter, no
 * `[Symbol.iterator]`, no `snapshot()`. `readSession` performs the whole read
 * host-side (`SessionCorpus.load` → `snapshotLive` → `session.snapshotEvents()`)
 * and answers a detached `{ session, inheritedEventCount, events }` whose
 * `events` is the complete raw log from seq 0 — inherited prefix included, hence
 * {@link ownEventRange}. A live session is resolved from memory first, so a
 * notice appended moments earlier is visible.
 *
 * Every failure mode answers `null` and never throws: service absent (a host
 * build without dsh-session-query, or an undeclared service on the strict
 * context proxy), a non-function `readSession`, a rejection (not-found,
 * persistence/replay-validation failure), a shape that is not an event array, and
 * the {@link SESSION_QUERY_TIMEOUT_MS} budget.
 *
 * **Callers must run {@link readSessionGate} first.** This is the only read in the
 * plugin that does synchronous full-log work on the host's main thread, and once
 * started it cannot be interrupted; the gate is what keeps a 300k-event log from
 * ever getting here. It is the *fallback*, reached only when the live read
 * ({@link probeOwnEventLog}) is unavailable — see
 * {@link readOwnEventLogForDelete}. Every failure is additionally logged here with
 * its reason (`timeout` / `rejected: ...` / `unavailable` / `unusable shape`), so a
 * degradation can never be mistaken for a plain "no events"; the caller's own
 * report line still records which path answered.
 *
 * @param ctx - Cordis plugin context.
 * @param sessionId - the calling session id.
 * @returns the own-event array (possibly empty), or `null` when unknown.
 */
async function readOwnEventLogViaQuery(ctx, sessionId) {
  const label = `taskcard_delete readSession ${sessionId}`;
  const reportFailure = (reason, elapsed) => {
    executeLog(ctx, "debug", `${label}: failed (${reason}) after ${elapsed}ms — existence unknown`);
  };
  try {
    const query = probeService(ctx, "sessionQuery");
    if (query === null || typeof query !== "object" || typeof query.readSession !== "function") {
      reportFailure("unavailable: sessionQuery.readSession missing", 0);
      return null;
    }
    const startedAt = Date.now();
    let failure = null;
    let expired = false;
    let read;
    try {
      read = query.readSession(sessionId);
    } catch (error) {
      reportFailure("rejected: " + describeFailure(error), Date.now() - startedAt);
      return null;
    }
    // Map the read's rejection to null right here: the losing promise must not
    // surface as an unhandled rejection once nobody waits for it any more.
    // settleWithin keeps its own rejection handler as well, so both settle paths
    // stay attached however this read ends.
    const guarded = Promise.resolve(read).then(
      (value) => value,
      (error) => {
        failure = describeFailure(error);
        return null;
      }
    );
    const snapshot = await settleWithin(guarded, SESSION_QUERY_TIMEOUT_MS, () => { expired = true; });
    const elapsed = Date.now() - startedAt;
    if (snapshot === null) {
      reportFailure(failure !== null ? `rejected: ${failure}` : expired ? "timeout" : "answered null", elapsed);
      return null;
    }
    if (typeof snapshot !== "object") {
      reportFailure("unusable shape (not an object)", elapsed);
      return null;
    }
    if (!Array.isArray(snapshot.events)) {
      reportFailure("unusable shape (events is not an array)", elapsed);
      return null;
    }
    return ownEventRange(snapshot.events, snapshot.inheritedEventCount);
  } catch (error) {
    reportFailure("rejected: " + describeFailure(error), 0);
    return null;
  }
}

/**
 * Read the calling session's own events, cheapest channel first.
 *
 * Order — fixed by the 2026-11 production incident (host freeze), not by the
 * deprecation note:
 *
 * 0. `Session#ownEvents()` (see {@link probeOwnEventLog}) — **first choice**.
 *    Deprecated on rc.5, kept deliberately: it is one cached array slice and
 *    cannot block the event loop, which is the one property that matters here.
 * 1. Size gate ({@link readSessionGate}) — consulted only when the live read is
 *    unavailable, and never skipped: an over-limit log takes the live answer (or
 *    `null` = unknown → `submitted`) rather than a synchronous full-log clone.
 * 2. `ctx.sessionQuery.readSession(sessionId)` (see
 *    {@link readOwnEventLogViaQuery}) — the documented migration channel, still
 *    used, but strictly as the fallback and only for a log small enough that its
 *    synchronous clone cannot stall the host.
 * 3. The live read once more, as a free last resort (see the retry below).
 * 4. `null` = "unknown", never an empty array: an empty log would turn every
 *    deletion into `not_found` and make the tool useless.
 *
 * Exactly one debug line per call records the decision path, the estimated size,
 * the limits and the reason for any degradation — counts and reasons only, never
 * event content. The array one channel attempt answers is handed to both
 * {@link resolveDeleteId} and {@link inspectCardHistory}, so the two consumers
 * never trigger a second read of the log (the only repeat is the deliberately
 * cheap live retry described below, and it only runs when nothing else answered).
 *
 * Never throws: every probe is guarded, so a delete call can only fail on its own
 * validation after this point.
 *
 * @param ctx - Cordis plugin context.
 * @param session - the session that owns the tool call.
 * @returns the own-event array, or `null` when existence cannot be judged.
 */
async function readOwnEventLogForDelete(ctx, session) {
  const startedAt = Date.now();
  const sessionId = sessionIdOf(session);
  // Size first: `Session#seq` is O(1) and the estimate must be in hand before any
  // channel is chosen, so the single log line can report it on every path.
  const size = sessionSizeEstimate(session);
  const gate = readSessionGate(size);
  const report = (path, own, reason) => {
    executeLog(
      ctx,
      "debug",
      "taskcard_delete read session=" + (sessionId ?? "unknown")
        + " path=" + path
        + " events=" + (size.events === null ? "unknown" : String(size.events))
        + " bytes=" + (size.bytes === null ? "unknown" : String(size.bytes))
        + " own=" + (own === null ? "unknown" : String(own))
        + " elapsed=" + (Date.now() - startedAt) + "ms"
        + " limits=events>=" + READ_SESSION_MAX_EVENTS + ",bytes>=" + READ_SESSION_MAX_BYTES
        + " gate=" + (gate ?? "open")
        + " reason=" + reason
    );
  };
  // 0. Live read first: O(1) when nothing is inherited, and the only channel that
  // can never block the host's event loop.
  const live = probeOwnEventLog(session);
  if (live.events !== null) {
    report("live", live.events.length, live.reason);
    return live.events;
  }
  // 1. Without an id the async channel cannot be addressed at all.
  if (sessionId === null) {
    report("null", null, live.reason + ",no-session-id");
    return null;
  }
  // 2. Async channel, for a log small enough to be cloned synchronously. The
  // gate blocks it entirely on an over-limit log: such a read is not slow, it is
  // unstoppable, and it is exactly what froze dsh web in v0.7.1.
  if (gate === null) {
    const viaQuery = await readOwnEventLogViaQuery(ctx, sessionId);
    if (viaQuery !== null) {
      report("readSession", viaQuery.length, live.reason);
      return viaQuery;
    }
  }
  // 3. Last resort: try the live read once more. It is O(1)/one slice, so a second
  // attempt is free, and it can still settle the verdict when the first attempt hit
  // a transient accessor failure (or when the async read just expired). When it
  // does not, the answer stays `null` = unknown → `submitted`.
  const retry = probeOwnEventLog(session);
  if (retry.events !== null) {
    report("live", retry.events.length, live.reason + ",retry:" + retry.reason);
    return retry.events;
  }
  report(gate === null ? "null" : "skip", null, live.reason
    + (gate === null ? ",readSession-unavailable" : "")
    + ",retry:" + retry.reason);
  return null;
}

/**
 * Shortest id fragment that may be completed as a prefix (see
 * {@link resolveDeleteId}).
 *
 * A shorter fragment is never used as a prefix — it still addresses a card when
 * it is *exactly* a known id. Four hexadecimal characters already cover a
 * 1-in-65 536 slice of a uuid, so a shorter one would turn a typo into a
 * confident hit on the wrong card, and a deletion record is not recoverable.
 */
const MIN_ID_PREFIX = 4;

/**
 * Complete a card id the caller supplied as a unique prefix.
 *
 * The panel keys every card this plugin created by `notify:<full id>` (see
 * ./client.js), so a deletion record carrying a *truncated* id matches nothing:
 * the card stays in the panel while the tool answers `deleted`. Agents routinely
 * pass the first eight characters of the uuid, which is exactly that failure, so
 * the id address is completed against this session's own log **before** any
 * verdict — every later comparison (`latestCreate`, `latestDelete`,
 * `planDeletion`) and the committed record then speak about the same complete id.
 *
 * Rules, in order:
 *
 * 1. An unreadable log completes nothing and returns the fragment unchanged: there
 *    is no evidence to complete it with, so the call keeps the pre-0.4
 *    `submitted` path, which writes whatever the caller passed.
 * 2. A fragment that *is* a known id is used verbatim (the exact-match rule; ids
 *    are hexadecimal and compared byte-exactly, so no case folding here).
 * 3. A fragment shorter than {@link MIN_ID_PREFIX} stops here for the same
 *    verbatim use — see that constant.
 * 4. Otherwise every id this session's log knows is a candidate when it starts
 *    with the fragment. A candidate that merely *abbreviates* another candidate is
 *    not a rival card but the same one, and is folded away: the pre-fix build
 *    wrote the truncated id into its deletion records, and counting such a record
 *    as a second candidate would resurrect the very ambiguity — announced as
 *    `8f3bf8a1-…`, once "deleted" as `8f3bf8a1` — that this function exists to
 *    repair. Exactly one candidate → that complete id; two or more → throw, because
 *    deleting an arbitrary one of them is worse than asking for more characters;
 *    none → the fragment is returned unchanged, so the verdict stays `not_found`
 *    (or `forced`) and a forced record keeps the caller's id verbatim, which is
 *    the "the caller said so explicitly" semantics `force` is for.
 *
 * Candidates come from the notice events *and* from the ids existing deletion
 * records carry: the second source lets a fragment address an id this session
 * already recorded (typically a `forced` deletion of a card created elsewhere),
 * which otherwise only ever answered `not_found`.
 *
 * @param events - this session's own events, or `null` when the log is
 *   unreadable (both readers answer `null`; see {@link readOwnEventLogForDelete}).
 *   Passed in rather than read here so the id completion and the verdict below
 *   judge the *same* log cut.
 * @param id - the trimmed, non-empty id address the caller passed.
 * @returns the complete id to use from here on, or `id` itself when nothing
 *   matched it (the caller's own value is then authoritative).
 * @throws when the fragment matches more than one card id.
 */
function resolveDeleteId(events, id) {
  if (events === null) return id;
  /** Ids announced by a notice ({@link NOTICE_EVENT} / {@link LEGACY_EVENT}). */
  const noticed = [];
  /** Ids a deletion record already carries ({@link DELETE_EVENT}, `kind: "id"`). */
  const recorded = [];
  for (const event of events) {
    if (event === null || typeof event !== "object") continue;
    const data = event.data;
    if (data === null || typeof data !== "object") continue;
    if (NOTICE_EVENTS.has(event.type)) {
      if (typeof data.id === "string" && data.id !== "") noticed.push(data.id);
      continue;
    }
    if (event.type === DELETE_EVENT && data.kind === "id" && typeof data.id === "string" && data.id !== "") {
      recorded.push(data.id);
    }
  }
  if (noticed.includes(id)) return id;
  if (id.length < MIN_ID_PREFIX) return id;
  const matching = [...new Set([...noticed, ...recorded])].filter((known) => known.startsWith(id));
  const candidates = matching.filter((candidate) => !matching.some(
    (other) => other !== candidate && other.startsWith(candidate)
  ));
  if (candidates.length === 0) return id;
  if (candidates.length === 1) return candidates[0];
  const shown = candidates.slice(0, 3).map((candidate) => `「${candidate}」`).join("、");
  throw new Error(
    `taskcard_delete.id 前缀「${id}」不唯一：本会话日志中有 ${candidates.length} 张卡片以它开头` +
    `（前 ${Math.min(3, candidates.length)} 个：${shown}${candidates.length > 3 ? " 等" : ""}）；` +
    "请传入更长的 id 前缀，或直接使用 taskcard_notify 返回的完整 id"
  );
}

/**
 * Look the addressed card up in the calling session's own event log, as a pair
 * of sequence numbers rather than two booleans.
 *
 * `latestCreate` is the seq of the newest event that *announced* the addressed
 * card and `latestDelete` the seq of the newest record that *deleted* it; `-1`
 * stands for "this log never did that". The card counts as `deleted` only while
 * the newest deletion is **later** than the newest announcement
 * (`latestDelete > latestCreate`). Comparing sequence numbers on purpose: the
 * older "a deletion record exists" rule could never be escaped, so a card that
 * was deleted and then announced again — a fresh `taskcard_notify` id, or a
 * later `todo/write` snapshot listing the title once more — answered
 * `already_deleted` forever and the rebuilt card could not be removed.
 *
 * Evidence per address:
 * * `kind: "id"` — announcement: a notice ({@link NOTICE_EVENT} or the legacy
 *   {@link LEGACY_EVENT}) carrying this id; deletion: `{ kind: "id", id }`.
 * * `kind: "content"` — announcement: a {@link TODO_EVENT} snapshot listing a
 *   todo whose `content` normalizes to the target; deletion:
 *   `{ kind: "content", sessionId, content }` for *this* session whose content
 *   normalizes to the same text. The session id is part of the address because
 *   the client keys a captured todo card by `<sessionId>:<normText(content)>`,
 *   so the same title in another session is no evidence here.
 *
 * Text is compared with {@link normText} — the client's own rule — in both the
 * existence and the deletion check, so a case/punctuation/whitespace variant of
 * a real title is neither answered `not_found` nor deleted from the wrong card.
 *
 * @param events - this session's own events, read once by
 *   {@link readOwnEventLogForDelete} (live `ownEvents()` first, the size-gated
 *   async `sessionQuery` channel as the fallback), or `null` when unknown.
 * @param address - the validated address (without `force`).
 * @param sessionId - this session's id; only consulted for the content address.
 * @returns `{ known, exists, deleted, latestCreate, latestDelete }`;
 *   `known: false` means the log is unreadable and neither seq was computed.
 */
function inspectCardHistory(events, address, sessionId) {
  if (events === null) {
    return { known: false, exists: false, deleted: false, latestCreate: -1, latestDelete: -1 };
  }
  const byId = address.kind === "id";
  const target = byId ? address.id : normText(address.content);
  // `seq` is the log's own order. A log whose events carry no numeric seq (a stub
  // session) falls back to array order instead — one scale for the whole scan, so
  // the two seqs stay comparable.
  const sequenced = events.every((event) => event !== null
    && typeof event === "object"
    && Number.isFinite(event.seq));
  let latestCreate = -1;
  let latestDelete = -1;
  events.forEach((event, index) => {
    if (event === null || typeof event !== "object") return;
    const data = event.data;
    if (data === null || typeof data !== "object") return;
    const seq = sequenced ? event.seq : index;
    if (event.type === DELETE_EVENT) {
      if (byId) {
        if (data.kind === "id" && data.id === address.id) latestDelete = Math.max(latestDelete, seq);
      } else if (data.kind === "content" && data.sessionId === sessionId && normText(data.content) === target) {
        latestDelete = Math.max(latestDelete, seq);
      }
      return;
    }
    if (byId) {
      if (NOTICE_EVENTS.has(event.type) && data.id === address.id) latestCreate = Math.max(latestCreate, seq);
      return;
    }
    if (event.type !== TODO_EVENT || !Array.isArray(data.todos)) return;
    for (const todo of data.todos) {
      if (todo === null || typeof todo !== "object" || typeof todo.content !== "string") continue;
      if (normText(todo.content) !== target) continue;
      latestCreate = Math.max(latestCreate, seq);
      return;
    }
  });
  return {
    known: true,
    exists: latestCreate >= 0,
    deleted: latestDelete > latestCreate,
    latestCreate,
    latestDelete
  };
}

/**
 * Turn the log evidence into the call's outcome.
 *
 * Precedence: unreadable → `submitted` (pre-0.4 behavior, the only case that may
 * write blind); a deletion newer than the newest announcement → `already_deleted`
 * (a card is never removed twice, so replaying a call is safe, while a card
 * announced *after* its deletion counts as alive again and is deletable once
 * more); announced → `deleted`; otherwise `force` decides between `forced` and
 * `not_found`.
 *
 * @param history - the evidence from {@link inspectCardHistory}.
 * @param force - whether the caller overrode the not_found guard.
 * @returns `{ status, write }` — `write` says whether to commit a deletion record.
 */
function planDeletion(history, force) {
  if (!history.known) return { status: STATUS.SUBMITTED, write: true };
  if (history.deleted) return { status: STATUS.ALREADY_DELETED, write: false };
  if (history.exists) return { status: STATUS.DELETED, write: true };
  return force ? { status: STATUS.FORCED, write: true } : { status: STATUS.NOT_FOUND, write: false };
}

/**
 * Read this session's id for the content address.
 *
 * Both the existence check and the committed record need it: the client keys a
 * captured todo card by `<sessionId>:<normText(content)>`, so a record without
 * the owning session id could delete another session's identically titled card.
 *
 * @param session - the session that owns the tool call.
 * @returns the non-empty session id.
 * @throws when the session header carries no usable id.
 */
function requireSessionId(session) {
  const sessionId = session?.header?.id;
  if (typeof sessionId !== "string" || sessionId === "") {
    throw new Error(
      "taskcard_delete 无法读取当前会话 id（exec.agent.session.header.id 不可用）；" +
      "按 content 删除需要会话 id 才能定位卡片归属，请改用 id 删除"
    );
  }
  return sessionId;
}

/**
 * Projection fold: keep the last {@link MAX_NOTICES} notices and the last
 * {@link MAX_DELETIONS} deletion requests of this session.
 *
 * State is `{ notices, deletions }` (stateVersion 2). Pre-0.4 state was either
 * `null` or `{ notices }`; both are still accepted and are promoted in place
 * the first time an event folds — the notice half keeps its exact old semantics,
 * so an old log folds to the same `notices` array as before plus an empty
 * `deletions`. Unrelated events return the incoming state reference unchanged,
 * which is what the registry's `Object.is` change detection relies on.
 *
 * @param state - folded state, `null` before the first notice or deletion.
 * @param event - one committed session event.
 * @returns the next state.
 */
function foldState(state, event) {
  if (event === null || typeof event !== "object") return state;
  const isNotice = NOTICE_EVENTS.has(event.type);
  const isDeletion = event.type === DELETE_EVENT;
  if (!isNotice && !isDeletion) return state;
  const data = event.data;
  if (data === null || typeof data !== "object") return state;
  const previous = state !== null && typeof state === "object" ? state : {};
  const notices = Array.isArray(previous.notices) ? previous.notices : [];
  const deletions = Array.isArray(previous.deletions) ? previous.deletions : [];
  if (isNotice) return { notices: [...notices, data].slice(-MAX_NOTICES), deletions };
  return { notices, deletions: [...deletions, data].slice(-MAX_DELETIONS) };
}

/**
 * Commit one plugin record (a notice or a deletion request) on the owning
 * agent's session.
 *
 * There is deliberately no fallback to `session.append()`: an unmarked custom
 * event type poisons the whole session log for the persistence read path, so a
 * missing host capability must fail the tool call instead of writing data that
 * only becomes unreadable after the next restart. Both tools share this path, so
 * a deletion request can never be written where a notice could not.
 *
 * @param session - the live session of the agent that owns the tool call.
 * @param eventType - {@link NOTICE_EVENT} or {@link DELETE_EVENT}.
 * @param data - one whole record, losslessly JSON-serializable.
 * @param toolName - the calling tool, for the failure message.
 * @throws when `@deepseek-ai/dsh-session` did not resolve, or the commit fails.
 */
function appendRecord(session, eventType, data, toolName) {
  if (appendPluginRecord === null) {
    throw new Error(
      `${toolName} 需要宿主提供 appendPluginRecord，当前未能解析到它` +
      `（0.3.x 在 ${APPEND_RECORD_PACKAGES[0]}，0.2.x 在 ${APPEND_RECORD_PACKAGES[1]}）；` +
      "不会回退到裸 session.append()，因为未标记 ignorable 的自定义事件类型会让宿主重启后整份会话日志读取失败"
    );
  }
  try {
    appendPluginRecord(session, eventType, data);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${toolName} 写入插件记录 "${eventType}" 失败：${reason}；` +
      "若提示 Receiver must be an instance of class Session，说明传入的 session 不是真实 Session，" +
      `或本插件与宿主解析到了不同副本的会话包（${APPEND_RECORD_PACKAGES.join(" / ")}）`,
      { cause: error }
    );
  }
}

/**
 * Main-agent guard for both tools: refuses a *delegated* session, allows a main
 * one.
 *
 * The panel is a delivery surface: a subagent reports its conclusion to the main
 * agent, which decides what becomes a card. `delegationDepth` is persisted in
 * the session header and is `>= 1` exactly for a delegated child (a missing
 * field means top level), so it alone catches a delegated call even when the
 * tool filter of the child preset did not.
 *
 * `parentSession` is deliberately **not** consulted. It marks where a session
 * came from, not how deep it sits: a forked main session — `subagent_fork` on a
 * main-control session — keeps `delegationDepth: 0` and still carries the
 * `parentSession` of the session it was forked from. Gating on it therefore
 * refused exactly the forked main-control sessions these tools exist to serve
 * (observed locally: session-4f599cfd… → parentSession=session-24984d9d…,
 * delegationDepth=0; 6 of 1434 session headers are depth 0 with a parent, all
 * `isSeeded: true` forks), while every real subagent has depth >= 1 (993 of
 * 1434 headers, each with a parent). A missing or `null` field counts as 0 (top
 * level, the rule the rest of the host already uses), and no malformed value can
 * widen access: the host only ever writes a non-negative safe integer, and a
 * numeric string such as `"1"` still compares as > 0 and is refused.
 *
 * @param exec - the tool execution context.
 * @param toolName - the calling tool, for the refusal message.
 * @throws when the calling session is a delegated (subagent) session.
 */
function assertMainAgent(exec, toolName) {
  const header = exec !== null && typeof exec === "object" ? exec.agent?.session?.header : undefined;
  const depth = header?.delegationDepth ?? 0;
  if (depth > 0) {
    throw new Error(
      `${toolName} 仅允许主代理会话调用（delegationDepth=0；fork 出来的主会话同样允许）；` +
      "子代理请把结论/任务回报给主代理，由主代理统一建卡/删卡"
    );
  }
}

/** Model-facing description of `taskcard_notify`. */
const TOOL_DESCRIPTION = [
  "在 DSH 右侧边栏的【待办任务】面板创建一张任务卡片，并预设这张卡片的执行会话：",
  "用户在该卡片上点击「执行」时，content 会作为任务内容投递到 target 指定的会话。",
  "target 支持两种写法：目标会话的标题，或目标会话 id 的前缀（足够唯一即可）。",
  "content 是任务内容，同时用作卡片的标题与派发文本；请写清目标、范围与验收标准。",
  "每调用一次创建一张卡片，卡片在面板中标记为来自 agent（source=agent-notify）。",
  "仅主代理会话（delegationDepth=0）可调用：fork 出来的主会话同样允许（fork 只记录 parentSession，delegationDepth 仍为 0），",
  "子代理（delegationDepth>=1）调用会被拒绝，请把结论/任务回报给主代理，由主代理统一建卡。"
].join("");

/** Model-facing description of `taskcard_delete`. */
const DELETE_TOOL_DESCRIPTION = [
  "删除【待办任务】面板里的一张卡片；参数二选一（必须恰好一个）：",
  "id：删除 taskcard_notify 建出的那张卡片（卡片 id 即建卡工具返回的 id；id 支持唯一前缀：",
  "本会话日志里恰好命中一张卡片时自动补全为完整 id，命中多张则报错需写更长的前缀或完整 id）；",
  "content：删除当前会话待办列表里标题与该内容一致的卡片（按会话 + 归一化文本匹配：大小写/标点/空白差异不影响命中）。",
  "调用前会先查本会话的事件日志判断这张卡片是否存在：最近一次建卡/待办记录存在即写入删除记录（status=deleted）；",
  "若最近一条删除记录晚于最近一次建卡/待办记录，则不重复写入（status=already_deleted）；",
  "删掉之后又被重新建出（再次 notify 出该 id，或新的 todo/write 再次列出该标题）的卡片，可以再次删除并写入新的删除记录；",
  "日志里查不到（id 打错、或卡片由别的会话创建）时默认不写入并返回 status=not_found，",
  "确认卡片确实存在可传 force=true 强制提交（status=forced）。",
  "只在需要撤回或纠正上一张卡时使用：卡片不可编辑，撤回后再用 taskcard_notify 重建。",
  "仅主代理会话（delegationDepth=0）可调用：fork 出来的主会话同样允许（fork 只记录 parentSession，delegationDepth 仍为 0），",
  "子代理（delegationDepth>=1）调用会被拒绝，请把删除需求回报给主代理，由主代理统一删卡。"
].join("");

/** One-line subject of a deletion result, for the render sentence. */
function deleteAddressLabel(value) {
  return value.kind === "id"
    ? `待办卡片 ${value.id}`
    : `本会话中标题与「${value.content}」一致的待办卡片`;
}

/**
 * One Chinese sentence describing what the call did, keyed by {@link STATUS}.
 *
 * Every branch names its `status` and says whether a deletion record was written,
 * because the model reads this text back: "already_deleted" and "not_found" are
 * *successful* refusals of a redundant write, and saying so plainly is what stops
 * a retry loop over a card that is gone or was never here.
 *
 * @param value - the tool result.
 * @returns the rendered text.
 */
function deleteRenderText(value) {
  const label = deleteAddressLabel(value);
  switch (value.status) {
    case STATUS.DELETED:
      return `已删除${label}（status=deleted）：本条删除记录晚于该卡片最近一次建卡/待办记录，已写入本会话日志，【待办任务】面板收到后会移除这张卡片（含已归档的同一条）。`;
    case STATUS.ALREADY_DELETED:
      return `未重复写入：${label} 最近一条删除记录晚于最近一次建卡/待办记录（status=already_deleted），本会话日志里已覆盖这张卡片，面板状态保持不变；若该卡片之后又被重新建出，再次删除即可写入新的删除记录。`;
    case STATUS.FORCED:
      return `已按 force 强制写入删除记录（status=forced）：本会话日志里查不到${label}，面板收到该记录后会尝试移除匹配卡片，无匹配则无变化。`;
    case STATUS.NOT_FOUND:
      return `未写入删除记录：本会话日志里不存在${label}（status=not_found），可能是 id 写错或该卡片由其他会话创建；确认它确实存在时可传 force=true 强制提交。`;
    case STATUS.SUBMITTED:
      return `已写入删除记录但无法确认是否存在（status=submitted）：当前会话的事件日志不可读或超出安全读取阈值，存在性无从判定，已按旧行为提交，由面板决定是否命中${label}。`;
    default:
      return `已提交删除请求（status=${String(value.status)}）：${label}。`;
  }
}

/* ------------------------------------------------------------------------- *
 * v0.7.0 — host HTTP execute API: POST /api/collab/taskcard-execute
 * ------------------------------------------------------------------------- */

/**
 * The exact API path of the execute route, registered on the connection
 * service. It sits under the /api/collab/ prefix on purpose: the DSH web
 * host admits every request on that prefix through its login fence (browser
 * cookie or API token), and an unauthenticated request is answered 401 by the
 * host's admit layer before this plugin's handler ever runs.
 */
const EXECUTE_PATH = "/api/collab/taskcard-execute";
/**
 * Ceiling for content, in UTF-16 code units measured *after* trim. It matches
 * MAX_NOTICE_CONTENT: one execute request carries exactly one task body, so
 * the same size class the card tool accepts applies here.
 */
const EXECUTE_MAX_CONTENT = 20000;
/** Ceiling for a caller-supplied requestId. */
const EXECUTE_MAX_REQUEST_ID = 200;
/** Sliding-window budget: at most RATE_LIMIT requests … */
const RATE_LIMIT = 30;
/** … per this window length (60 seconds). */
const RATE_WINDOW_MS = 60_000;
/** A cached idempotent response stays replayable for 10 minutes. */
const IDEMPOTENCY_TTL_MS = 10 * 60_000;
/**
 * Hard cap on remembered idempotent responses. Beyond it the oldest entry is
 * dropped (Map insertion order), so a burst of distinct keys cannot grow the
 * cache without bound.
 */
const IDEMPOTENCY_MAX = 500;
/** Ceiling for sessionId / workspaceId after trim. */
const EXECUTE_MAX_TARGET = 200;

/** Sentinel returned by readOptionalTarget for a present-but-invalid target. */
const TARGET_INVALID = Symbol("target-invalid");

/**
 * Read an optional sessionId / workspaceId field.
 *
 * undefined and null mean "absent" (JSON null is treated as omitted — the
 * error taxonomy has no reason to distinguish them); any other value must be a
 * string that trims to a non-empty string of at most EXECUTE_MAX_TARGET code
 * units. Targets are *rejected*, never truncated: a shortened id would address
 * a different session while the caller believes it succeeded.
 *
 * @param value - the raw request-body field.
 * @returns "" when absent, the trimmed string when valid, TARGET_INVALID otherwise.
 */
function readOptionalTarget(value) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") return TARGET_INVALID;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > EXECUTE_MAX_TARGET) return TARGET_INVALID;
  return trimmed;
}

/**
 * Read an optional host service through the two safe channels.
 *
 * Cordis contexts are strict proxies: reading a property that was not declared
 * through inject *throws* instead of returning undefined, and this plugin
 * deliberately keeps its static inject at ["tools", "sessionProjections"]
 * (changing it would alter the host contract). So: try the direct read first
 * and fall back to ctx.reflect.get(name, false) — false keeps an unresolved
 * dependency from becoming a hard registration-time error. Every failure mode
 * answers null, which callers treat as "service unavailable" and degrade
 * gracefully.
 *
 * @param ctx - Cordis plugin context.
 * @param serviceName - service name, e.g. "sessionController".
 * @returns the service object, or null when it cannot be reached.
 */
function probeService(ctx, serviceName) {
  try {
    const direct = ctx[serviceName];
    if (direct !== null && direct !== undefined) return direct;
  } catch {
    // Undeclared on a strict proxy — fall through to reflect.
  }
  try {
    const reflect = ctx.reflect;
    if (reflect !== null && reflect !== undefined && typeof reflect.get === "function") {
      const viaReflect = reflect.get(serviceName, false);
      if (viaReflect !== null && viaReflect !== undefined) return viaReflect;
    }
  } catch {
    // reflect itself may be undeclared on a strict proxy.
  }
  return null;
}

/**
 * Best-effort logger: ctx.logger is itself a property this plugin never
 * injected, so both the read and the call are guarded. Logging must never be
 * able to break the plugin.
 *
 * @param ctx - Cordis plugin context.
 * @param level - logger method name, e.g. "debug" / "warning".
 * @param message - the message to log.
 */
function executeLog(ctx, level, message) {
  try {
    const logger = ctx !== null && typeof ctx === "object" ? ctx.logger : null;
    if (logger !== null && logger !== undefined && typeof logger[level] === "function") {
      logger[level]("[ui-taskcards] " + message);
    }
  } catch {
    // ctx.logger undeclared on a strict proxy — nothing to do.
  }
}

/** One JSON response of the execute route; every branch funnels through here. */
function executeResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}

/** 4xx/5xx body of the execute route — { ok: false, reason } and nothing else. */
function executeError(status, reason) {
  return executeResponse(status, { ok: false, reason });
}

/**
 * Mutable per-registration state of the execute route.
 *
 * Created inside installExecuteRoute, so every apply() — hence every host
 * plugin load, which runs apply exactly once — gets exactly one fresh window
 * and one fresh cache, and no quota or cached response can leak across host
 * restarts. Tests rely on the same isolation by calling apply on fresh fake
 * contexts.
 */
function createExecuteState() {
  return {
    /** Dispatch-attempt timestamps inside the current 60s window. */
    rateWindow: [],
    /** requestId -> { body, expiresAt } for the idempotent replay cache. */
    idempotency: new Map()
  };
}

/**
 * Fetch a still-fresh cached response for requestId, dropping it when the TTL
 * has lapsed (a stale entry must not suppress a legitimate retry).
 */
function recallIdempotent(state, requestId) {
  const entry = state.idempotency.get(requestId);
  if (entry === undefined) return null;
  if (entry.expiresAt <= Date.now()) {
    state.idempotency.delete(requestId);
    return null;
  }
  return entry.body;
}

/** Cache one successful response body under requestId, honoring TTL + size cap. */
function rememberIdempotent(state, requestId, body) {
  const now = Date.now();
  for (const [key, entry] of state.idempotency) {
    if (entry.expiresAt <= now) state.idempotency.delete(key);
  }
  state.idempotency.set(requestId, { body, expiresAt: now + IDEMPOTENCY_TTL_MS });
  while (state.idempotency.size > IDEMPOTENCY_MAX) {
    state.idempotency.delete(state.idempotency.keys().next().value);
  }
}

/**
 * Extract the session id from a sessionController.create result. The host
 * returns a session-shaped object ({ sessionId } / { id }); a bare string is
 * accepted so a thinner fake or a future shape keeps working.
 *
 * @returns the non-empty session id, or null when the result carries none.
 */
function extractSessionId(created) {
  if (typeof created === "string") return created === "" ? null : created;
  if (created !== null && typeof created === "object") {
    if (typeof created.sessionId === "string" && created.sessionId !== "") return created.sessionId;
    if (typeof created.id === "string" && created.id !== "") return created.id;
  }
  return null;
}

/**
 * The execute route's handler: validate → idempotency → rate limit → resolve
 * the target → queue one prompt. Outermost try blocks turn every failure mode
 * into a closed JSON error — the response body never echoes an internal
 * message.
 *
 * @param request - the host's buffered Request (login already verified).
 * @param ctx - Cordis plugin context, for service probing.
 * @param state - this registration's rate/idempotency state.
 * @returns a Promise<Response> — always JSON, never a throw.
 */
async function handleExecute(request, ctx, state) {
  let body;
  try {
    body = await request.json();
  } catch {
    return executeError(400, "body-invalid");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return executeError(400, "body-invalid");
  }
  try {
    return await dispatchValidatedExecute(body, ctx, state);
  } catch {
    // Unexpected internal failure: 500 without leaking anything.
    return executeError(500, "internal-error");
  }
}

/** Validation + dispatch half of handleExecute, on an already-object body. */
async function dispatchValidatedExecute(body, ctx, state) {
  if (typeof body.content !== "string") {
    return executeError(400, "content-invalid");
  }
  const content = body.content.trim();
  if (content.length < 1 || content.length > EXECUTE_MAX_CONTENT) {
    return executeError(400, "content-invalid");
  }
  const sessionId = readOptionalTarget(body.sessionId);
  const workspaceId = readOptionalTarget(body.workspaceId);
  if (sessionId === TARGET_INVALID || workspaceId === TARGET_INVALID) {
    return executeError(400, "target-invalid");
  }
  let requestId = null;
  const rawRequestId = body.requestId;
  if (rawRequestId !== undefined && rawRequestId !== null) {
    if (typeof rawRequestId !== "string"
      || rawRequestId.length < 1
      || rawRequestId.length > EXECUTE_MAX_REQUEST_ID) {
      return executeError(400, "request-id-invalid");
    }
    requestId = rawRequestId;
  }

  // Idempotency comes *before* the rate limit on purpose: a replay is served
  // from the cache and must not eat into the 30-per-60s budget.
  if (requestId !== null) {
    const cached = recallIdempotent(state, requestId);
    if (cached !== null) return executeResponse(200, cached);
  }

  const now = Date.now();
  state.rateWindow = state.rateWindow.filter((at) => now - at < RATE_WINDOW_MS);
  if (state.rateWindow.length >= RATE_LIMIT) {
    return executeError(429, "rate-limited");
  }
  state.rateWindow.push(now);

  let targetSessionId;
  if (sessionId !== "") {
    // Optional existence probe. Its outcome is deliberately ignored —
    // sessionController.prompt is the authoritative error source (its error
    // codes map to the documented reasons), so a probe that throws or misses
    // changes nothing. A rejected probe promise is swallowed so an async
    // agents.get can never surface as an unhandled rejection.
    const agents = probeService(ctx, "agents");
    if (agents !== null && typeof agents.get === "function") {
      try {
        const probed = agents.get(sessionId);
        if (probed !== null && probed !== undefined && typeof probed.catch === "function") {
          probed.catch(() => {});
        }
      } catch {
        // probe only — prompt decides
      }
    }
    targetSessionId = sessionId;
  } else if (workspaceId !== "") {
    const registry = probeService(ctx, "workspaceRegistry");
    if (registry !== null && typeof registry.list === "function") {
      let workspaces = null;
      try {
        workspaces = await registry.list();
      } catch {
        workspaces = null;
      }
      if (Array.isArray(workspaces)) {
        const known = workspaces.some((workspace) => workspace !== null
          && typeof workspace === "object"
          && (workspace.id === workspaceId || workspace.workspaceId === workspaceId));
        if (!known) return executeError(404, "workspace-not-found");
      }
      // A missing/unreadable list only skips pre-validation: create() below is
      // still allowed to answer 404 workspace-not-found on its own.
    }
    const controllerForCreate = probeService(ctx, "sessionController");
    if (controllerForCreate === null || typeof controllerForCreate.create !== "function") {
      return executeError(502, "create-failed");
    }
    let created;
    try {
      created = await controllerForCreate.create({ workspaceId });
    } catch (error) {
      if (error !== null && typeof error === "object" && error.code === "workspace/not-found") {
        return executeError(404, "workspace-not-found");
      }
      return executeError(502, "create-failed");
    }
    targetSessionId = extractSessionId(created);
    if (targetSessionId === null) {
      return executeError(502, "create-failed");
    }
  } else {
    return executeError(400, "target-unresolved");
  }

  const sessionController = probeService(ctx, "sessionController");
  if (sessionController === null || typeof sessionController.prompt !== "function") {
    return executeError(502, "dispatch-failed");
  }
  try {
    const result = await sessionController.prompt(
      {
        sessionId: targetSessionId,
        content: [{ type: "text", text: content }],
        mode: "queue",
        ...(requestId !== null ? { requestId } : {})
      },
      new AbortController().signal
    );
    if (result !== null && typeof result === "object" && result.accepted === false) {
      return executeError(502, "dispatch-failed");
    }
  } catch (error) {
    const code = error !== null && typeof error === "object" ? error.code : undefined;
    if (code === "session/not-found") {
      return executeError(404, "session-not-found");
    }
    if (code === "session/agent-busy" || code === "session/writer-held") {
      return executeError(409, "session-busy");
    }
    // No error.message anywhere in the body, by design.
    return executeError(502, "dispatch-failed");
  }

  const responseBody = {
    ok: true,
    sessionId: targetSessionId,
    ...(workspaceId !== "" ? { workspaceId } : {}),
    requestId: requestId ?? newId()
  };
  // Only caller-supplied keys are cached: a generated requestId can never be
  // replayed as an idempotency key by a retrying caller, so caching it would
  // only push real entries out of the bounded cache.
  if (requestId !== null) rememberIdempotent(state, requestId, responseBody);
  return executeResponse(200, responseBody);
}

/**
 * Disposers returned by connection.fetch.register. Kept so the registration
 * is inspectable, but never invoked by this plugin: apply runs once per host
 * load and the connection service owns the route's lifetime.
 */
const executeRouteDisposers = new Set();

/**
 * Register the execute route on one connection service.
 *
 * Degrades silently when the connection surface is missing (older host, a
 * profile without the web server): no route, one debug note, and every tool /
 * projection registration in apply keeps working unchanged.
 *
 * @param connection - the host's connection service (may be null).
 * @param ctx - Cordis plugin context, for probing and logging.
 */
function installExecuteRoute(connection, ctx) {
  const fetchSurface = connection !== null && typeof connection === "object"
    && connection.fetch !== null
    && typeof connection.fetch === "object"
    ? connection.fetch
    : null;
  if (fetchSurface === null || typeof fetchSurface.register !== "function") {
    executeLog(ctx, "debug", "connection.fetch.register unavailable — " + EXECUTE_PATH + " not installed (tools/projections unaffected)");
    return;
  }
  const state = createExecuteState();
  const disposer = fetchSurface.register({
    path: EXECUTE_PATH,
    methods: ["POST"],
    requestBody: "buffered",
    fetch: (request) => handleExecute(request, ctx, state)
  });
  if (typeof disposer === "function") executeRouteDisposers.add(disposer);
  executeLog(ctx, "debug", EXECUTE_PATH + " installed (POST, inside the DSH login fence)");
}

/**
 * Register the projection and the tools on the host plugin context.
 *
 * @param ctx - Cordis plugin context carrying `tools` and `sessionProjections`.
 */
export function apply(ctx) {
  ctx.sessionProjections.register({
    key: PROJECTION_KEY,
    stateSchema: passthrough,
    init: () => null,
    apply: foldState,
    wire: {
      viewSchema: passthrough,
      view: (state) => state
    },
    // 2: `state` gained `deletions`, so a cached v1 state must be refolded.
    stateVersion: 2
  });

  ctx.tools.register({
    name: "taskcard_notify",
    description: TOOL_DESCRIPTION,
    parameters,
    output: {
      schema: resultSchema,
      render: (_args, value) => [{
        type: "text",
        text: `已创建待办卡片 ${value.id} → 目标会话「${value.target}」；用户在【待办任务】面板点击「执行」即投递任务内容。`
      }]
    },
    async execute(args, exec) {
      assertMainAgent(exec, "taskcard_notify");
      if (!exec.agent) throw new Error("taskcard_notify requires an owning agent session");
      const { target, content } = readArguments(args);
      const id = newId();
      appendRecord(
        exec.agent.session,
        NOTICE_EVENT,
        { id, target, content, createdAt: new Date().toISOString() },
        "taskcard_notify"
      );
      return { ok: true, id, target };
    }
  });

  ctx.tools.register({
    name: "taskcard_delete",
    description: DELETE_TOOL_DESCRIPTION,
    parameters: deleteParameters,
    output: {
      schema: deleteResultSchema,
      render: (_args, value) => [{
        type: "text",
        text: deleteRenderText(value)
      }]
    },
    async execute(args, exec) {
      assertMainAgent(exec, "taskcard_delete");
      if (!exec.agent) throw new Error("taskcard_delete requires an owning agent session");
      const session = exec.agent.session;
      const { force, ...parsed } = readDeleteArguments(args);
      // Existence evidence, read once for the whole call. The live
      // `Session#ownEvents()` read comes first *because* `readSession` clones and
      // replay-validates the whole raw log synchronously and froze the host on
      // large-corpus sessions (v0.7.1 P0); the deprecated reader is the safe
      // channel here, kept deliberately. The async `ctx.sessionQuery` channel is
      // the fallback, gated by log size so it can never block the event loop on a
      // big log; `null` = unknown. Sharing the one array keeps the id completion
      // and the verdict below on the same log cut.
      const events = await readOwnEventLogForDelete(ctx, session);
      // Complete a truncated id *before* the verdict: the panel matches a card by
      // its full id (`notify:<id>`), so a record written from a prefix removes
      // nothing while the tool would still answer `deleted`. A fragment that
      // matches no card id stays verbatim, so the not_found/forced pair keeps
      // describing exactly what the caller asked for.
      const address = parsed.kind === "id"
        ? { ...parsed, id: resolveDeleteId(events, parsed.id) }
        : parsed;
      // Resolve the session id first for the content address: it is required for
      // the committed record (the client keys a captured todo card by
      // `<sessionId>:<normText(content)>`) *and* for the existence check, so a
      // header without an id must fail here rather than fall through as "unknown".
      const sessionId = address.kind === "content" ? requireSessionId(session) : undefined;
      const plan = planDeletion(inspectCardHistory(events, address, sessionId), force);
      if (plan.write) {
        appendRecord(
          session,
          DELETE_EVENT,
          address.kind === "id"
            ? { kind: "id", id: address.id }
            : { kind: "content", sessionId, content: address.content },
          "taskcard_delete"
        );
      }
      const fields = address.kind === "id"
        ? { kind: "id", id: address.id }
        : { kind: "content", content: address.content };
      return { ok: plan.status !== STATUS.NOT_FOUND, ...fields, status: plan.status };
    }
  });

  // v0.7.0 — host HTTP execute route (POST /api/collab/taskcard-execute).
  // Fully additive: when the connection service is unavailable (older host, a
  // profile without the web server) this degrades to a debug note and every
  // registration above keeps working unchanged. The dynamic ctx.inject keeps
  // the plugin's static inject export untouched; the callback style matches
  // the host's timing-safe registration pattern. apply itself stays
  // synchronous and still returns undefined.
  try {
    if (typeof ctx.inject === "function") {
      ctx.inject(["connection"], (scope) => {
        installExecuteRoute(
          scope !== null && typeof scope === "object" ? scope.connection : null,
          ctx
        );
      });
    } else {
      const connection = probeService(ctx, "connection");
      if (connection !== null) installExecuteRoute(connection, ctx);
    }
  } catch (error) {
    executeLog(
      ctx,
      "warning",
      "execute route registration failed: "
        + (error instanceof Error ? error.message : String(error))
    );
  }
}
