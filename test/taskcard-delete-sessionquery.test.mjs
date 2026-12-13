/**
 * Tests for taskcard_delete existence read after the v0.7.2 P0 fix.
 *
 * Background: v0.7.1 read ctx.sessionQuery.readSession() FIRST. That call
 * synchronously deep-copies and replay-validates the whole raw log host-side
 * (Session.create -> snapshotJsonValue -> walkJsonValue, @dsh-session
 * lib/index.js:1130/1456/1480), so on the 147MB / 143MB / 106MB zstd session logs
 * it blocked the event loop for tens of seconds and dsh web HTTP/WebSocket traffic
 * stopped being served. The 750ms settleWithin budget does not cancel that work —
 * it only stops the caller from awaiting it.
 *
 * Current contract (lib/index.js, readOwnEventLogForDelete):
 * 1. Session#ownEvents() first — deprecated on rc.5, kept deliberately because it
 *    is the only read that cannot block the host (one cached array slice).
 * 2. only when the live read is unavailable: a size gate
 *    (READ_SESSION_MAX_EVENTS = 50000 / READ_SESSION_MAX_BYTES = 20MB), then
 *    ctx.sessionQuery.readSession() for a log small enough to clone safely.
 * 3. a live retry as the last resort; null = "unknown" -> submitted.
 *
 * What is faked and what is real:
 * - ctx is a hand-written fake (the plugin own apply contract: tools +
 *   sessionProjections + optional reflect + optional logger).
 * - sessionQuery is a fake engine: readSession answers the exact
 *   { session, inheritedEventCount, events } snapshot the host returns, built from
 *   a real Session snapshotEvents(), so the plugin own-range cut is exercised
 *   against faithful data.
 * - the session is a **real** host Session whenever the write path runs:
 *   appendPluginRecord only accepts a genuine Session receiver, so a fake one
 *   could not prove deleted/forced/submitted end-to-end. The detached-Session
 *   factory follows the host generation (Session.create on 0.2.x;
 *   ArraySessionData + Session.fromData on 0.3.x; a hand-rolled minimal
 *   SessionData as the last resort), and the write-path tests skip only where
 *   every tier is unavailable; the read-only ones keep running on stub sessions.
 * - log size is faked by shadowing the prototype getter Session#seq
 *   (pretendLogSize), which is exactly what the plugin reads.
 * - both readers are instrumented, never trusted: spies count calls (and can throw
 *   on demand) so the tests can prove *which* channel answered.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";

import { apply } from "../lib/index.js";

/**
 * Host session packages, probed exactly like lib/index.js probes them.
 *
 * DSH 0.3.0 moved `appendPluginRecord` out of `@deepseek-ai/dsh-session` into
 * `@deepseek-ai/dsh-session-store` (the old specifier still resolves but no longer
 * carries it), so the two capabilities are probed where each now lives; 0.3.0 also
 * moved the in-memory SessionData builders into `@deepseek-ai/dsh-session-data`,
 * probed the same way for the detached-Session factory below. Keeping the
 * per-package probe lets the same suite run on 0.2.x (session only) and 0.3.x
 * (session + store + session-data).
 */
/**
 * Resolve one host package the way lib/index.js does: bare specifier first (the
 * host's plugin loader routes `@deepseek-ai/*` into the harness install), then an
 * absolute path derived from a package that *does* resolve — plain Node, i.e. this
 * test runner, finds nothing for a bare specifier because resolution starts at this
 * file.
 */
const requireFromPlugin = createRequire(new URL("../lib/index.js", import.meta.url));
async function importHostPackage(specifier) {
  try {
    return await import(specifier);
  } catch {
    // Fall through to the absolute-path probe.
  }
  const anchors = ["@deepseek-ai/dsh-session-store", "@deepseek-ai/dsh-session", "@deepseek-ai/dsh/package.json"];
  for (const anchor of anchors) {
    let anchorPath = null;
    try {
      anchorPath = requireFromPlugin.resolve(anchor);
    } catch {
      continue;
    }
    let dir = path.dirname(anchorPath);
    for (let depth = 0; depth < 6; depth += 1) {
      if (path.basename(dir) === "@deepseek-ai") break;
      dir = path.dirname(dir);
    }
    if (path.basename(dir) !== "@deepseek-ai") continue;
    const pkgDir = path.join(dir, specifier.slice("@deepseek-ai/".length));
    for (const suffix of ["lib/index.js", "index.js"]) {
      try {
        return await import(pathToFileURL(path.join(pkgDir, suffix)).href);
      } catch {
        // try the next suffix
      }
    }
  }
  return null;
}

const host = await importHostPackage("@deepseek-ai/dsh-session");
const hostStore = await importHostPackage("@deepseek-ai/dsh-session-store");
const hostSessionData = await importHostPackage("@deepseek-ai/dsh-session-data");
/** The commit path, from whichever package this generation ships it in. */
const hostAppendRecord = (() => {
  if (hostStore !== null && typeof hostStore.appendPluginRecord === "function") return hostStore.appendPluginRecord;
  if (host !== null && typeof host.appendPluginRecord === "function") return host.appendPluginRecord;
  return null;
})();
/** The Session class, per host generation: 0.3.x ships it in the store, 0.2.x in the session package. */
const hostSessionClass = (hostStore !== null && typeof hostStore.Session === "function")
  ? hostStore.Session
  : (host !== null && typeof host.Session === "function" ? host.Session : null);
/** 0.3.x in-memory SessionData builders: writable data and the canonical fork seed. */
const hostArraySessionData = hostSessionData !== null && typeof hostSessionData.ArraySessionData === "function"
  ? hostSessionData.ArraySessionData
  : null;
const hostBuildForkCreation = hostSessionData !== null && typeof hostSessionData.buildForkCreation === "function"
  ? hostSessionData.buildForkCreation
  : null;
/**
 * The detached-Session factory, per host generation, three tiers.
 *
 * DSH 0.2.x exposed `Session.create(id)` on `@deepseek-ai/dsh-session`; 0.3.0 moved
 * the class to `@deepseek-ai/dsh-session-store` and replaced the factory with
 * `fromData(data, options)`, which needs a SessionData object. The tiers are tried
 * in order and the first one that builds a session wins:
 *   (a) `Session.create(id)` — the 0.2.x zero-argument factory;
 *   (b) `new ArraySessionData({ header, events })` + `Session.fromData(data,
 *       { mode: "create", projections: [] })` — the 0.3.x store's own in-memory
 *       data shape (plain id/isSeeded header, array events, writable);
 *   (c) a hand-rolled minimal SessionData (header + events + seq/isEmpty getters +
 *       snapshotEvents/append) + `fromData` — the last resort, only when (b) is
 *       unavailable, because the Session constructor reads exactly that surface.
 * The write-path cases run on whichever tier works; they skip only when all three
 * tiers are unavailable, and the skip text names the missing link.
 */
const SESSION_FACTORY_FAILURES = [];
/** The (c) last-resort SessionData: exactly the surface Session's constructor, seq getter and append path read. */
function minimalSessionData(id) {
  const events = [];
  return {
    header: { id, isSeeded: false },
    inheritedEventCount: 0,
    events,
    get seq() { return events.length; },
    get isEmpty() { return events.length === 0; },
    eventAt(seq) { return events[seq]; },
    snapshotEvents(fromSeq = 0, toSeqExclusive = events.length) {
      return Object.freeze(events.slice(fromSeq, toSeqExclusive));
    },
    readEvents(fromSeq = 0, toSeqExclusive = events.length) {
      return Promise.resolve(events.slice(fromSeq, toSeqExclusive));
    },
    append(appended) { for (const event of appended) events.push(event); }
  };
}
/** Try the three tiers for one id; the first tier that constructs a Session wins. */
function tryDetachedSession(id) {
  if (hostSessionClass !== null && typeof hostSessionClass.create === "function") {
    try {
      return { session: hostSessionClass.create(id), tier: "Session.create" };
    } catch (error) {
      SESSION_FACTORY_FAILURES.push("Session.create threw: " + error.message);
    }
  }
  if (hostSessionClass !== null && typeof hostSessionClass.fromData === "function" && hostArraySessionData !== null) {
    try {
      const data = new hostArraySessionData({ header: { id, isSeeded: false }, events: [] });
      return { session: hostSessionClass.fromData(data, { mode: "create", projections: [] }), tier: "ArraySessionData+fromData" };
    } catch (error) {
      SESSION_FACTORY_FAILURES.push("ArraySessionData+fromData threw: " + error.message);
    }
  }
  if (hostSessionClass !== null && typeof hostSessionClass.fromData === "function") {
    try {
      return { session: hostSessionClass.fromData(minimalSessionData(id), { mode: "create", projections: [] }), tier: "minimal-data+fromData" };
    } catch (error) {
      SESSION_FACTORY_FAILURES.push("minimal-data+fromData threw: " + error.message);
    }
  }
  if (hostSessionClass === null) SESSION_FACTORY_FAILURES.push("no host Session class in @deepseek-ai/dsh-session-store or @deepseek-ai/dsh-session");
  else if (typeof hostSessionClass.create !== "function" && typeof hostSessionClass.fromData !== "function") SESSION_FACTORY_FAILURES.push("host Session has neither create nor fromData");
  if (hostArraySessionData === null) SESSION_FACTORY_FAILURES.push("no ArraySessionData in @deepseek-ai/dsh-session-data");
  return { session: null, tier: null };
}
/** One throwaway probe at load: the tier that wins here wins for every real session. */
const hostSessionProbe = tryDetachedSession("taskcards-host-session-probe");
const hostSessionTier = hostSessionProbe.tier;
const hostSessionFactory = hostSessionTier === null ? null : (id) => tryDetachedSession(id).session;
/** Real detached Sessions (needed by every path that writes a deletion record). */
const HAS_HOST_SESSION = hostSessionFactory !== null && hostAppendRecord !== null;
/**
 * Why a write-path case cannot run here.
 *
 * `appendPluginRecord` itself resolves on both generations (the store on 0.3.x, the
 * session package before that). What 0.3.0 removed is the zero-argument Session
 * factory these cases built their receiver with, so the factory above reconstructs
 * the detached session from the store's own in-memory data builders. The plugin
 * never constructs a session (it receives the caller's), so a failure here costs
 * coverage of the *write* path only; the read path, the resolution path and the
 * fail-closed path still run — and the skip text names exactly which link is
 * missing.
 */
const SKIP_NO_HOST_SESSION = hostAppendRecord !== null
  ? "no host Session factory tier worked: " + (SESSION_FACTORY_FAILURES.join("; ") || "all tiers unavailable")
  : "host appendPluginRecord unavailable (probed @deepseek-ai/dsh-session-store and @deepseek-ai/dsh-session)";
/** Whether the fork cases can build a real seeded fork (0.2.x create-prefix or 0.3.x buildForkCreation). */
const HAS_HOST_FORK = HAS_HOST_SESSION && (
  (hostSessionClass !== null && typeof hostSessionClass.create === "function")
  || (hostBuildForkCreation !== null && hostArraySessionData !== null)
);
const SKIP_NO_HOST_FORK = HAS_HOST_SESSION
  ? "host fork construction unavailable (neither Session.create prefix nor buildForkCreation + ArraySessionData)"
  : SKIP_NO_HOST_SESSION;

const NOTIFY_EVENT = "plugin:ui-taskcards/notify";
const DELETE_EVENT = "plugin:ui-taskcards/delete";
const TODO_EVENT = "todo/write";

// --- harness ---------------------------------------------------------------

/**
 * Fake plugin context. sessionQuery is reachable either directly on ctx (the
 * non-strict path) or only through ctx.reflect.get (the strict-proxy path the
 * plugin actually sees in the host) — tests cover both probe channels.
 */
function makeCtx({ sessionQuery, probe = "reflect", logger = true } = {}) {
  const captured = { tools: [], projections: [], logs: [] };
  const ctx = {
    tools: { register(definition) { captured.tools.push(definition); } },
    sessionProjections: { register(definition) { captured.projections.push(definition); } }
  };
  if (probe === "direct") {
    if (sessionQuery !== undefined) ctx.sessionQuery = sessionQuery;
  } else {
    ctx.reflect = { get: (serviceName) => (serviceName === "sessionQuery" ? sessionQuery ?? null : null) };
  }
  if (logger) {
    ctx.logger = {
      debug: (message) => captured.logs.push(message),
      warning: (message) => captured.logs.push(message)
    };
  }
  apply(ctx);
  return { ctx, captured };
}

/** The registered taskcard_delete definition. */
function deleteTool(captured) {
  const tool = captured.tools.find((definition) => definition.name === "taskcard_delete");
  assert.ok(tool, "taskcard_delete registered by apply()");
  return tool;
}

/** Invoke one tool the way the host does: execute(args, exec). */
async function callDelete(captured, session, args) {
  return deleteTool(captured).execute(args, { agent: { session } });
}

/** Real detached Session seeded with plugin records (the host own write path). */
function realSession(id) {
  assert.ok(HAS_HOST_SESSION, "host detached Session available");
  return hostSessionFactory(id);
}

/** Append one plugin record to a real Session. */
function seedNotice(session, noticeData) {
  hostAppendRecord(session, NOTIFY_EVENT, noticeData);
}

/** A fake sessionQuery engine shaped like the host SessionQueryEngine. */
function makeQuery(handler) {
  const calls = { readSession: [], inspectSession: [] };
  const engine = {
    calls,
    readSession(sessionId) {
      calls.readSession.push(sessionId);
      return handler(sessionId);
    },
    inspectSession(sessionId, read) {
      calls.inspectSession.push(sessionId);
      return Promise.resolve(read(null));
    }
  };
  return engine;
}

/** The exact snapshot the host readSession answers for a real Session. */
function snapshotOf(session) {
  return {
    session: structuredClone(session.header),
    inheritedEventCount: session.inheritedEventCount,
    events: session.snapshotEvents().map((event) => structuredClone(event))
  };
}

/** Wrap a real ownEvents in a call counter (the live read evidence). */
function spyOwnEvents(session, { throwOnCall = [] } = {}) {
  const calls = { count: 0 };
  const real = session.ownEvents.bind(session);
  Object.defineProperty(session, "ownEvents", {
    configurable: true,
    value: () => {
      calls.count += 1;
      if (throwOnCall.includes(calls.count)) throw new Error("transient ownEvents() failure");
      return real();
    }
  });
  return calls;
}

/**
 * Pretend the live log is count events long.
 *
 * Session#seq is a prototype getter returning log.length; the plugin reads it as
 * this session size, so shadowing it is the faithful way to fake a
 * multi-hundred-thousand-event log without materializing one.
 */
function pretendLogSize(session, count) {
  Object.defineProperty(session, "seq", { configurable: true, value: count });
}

/** Drop the deprecated reader, like a host build that removed it. */
function dropOwnEvents(session) {
  Object.defineProperty(session, "ownEvents", { configurable: true, value: undefined });
}

/** A stub session: exactly the surface the plugin reads, no host Session. */
function stubSession(id, events) {
  return {
    header: { id, delegationDepth: 0 },
    ownEvents: () => events
  };
}

/** One debug read-report line, whatever its values. */
const READ_REPORT = /taskcard_delete read session=/;

/** The read-report lines the plugin emitted. */
const readReports = (captured) => captured.logs.filter((line) => READ_REPORT.test(line));

const notice = (id) => ({
  id,
  target: "target-session",
  content: "部署 v1",
  createdAt: "2026-11-20T00:00:00.000Z"
});
const noticeEvent = (id, seq) => ({ type: NOTIFY_EVENT, seq, data: notice(id) });

// --- (a) live session first: the only non-blocking read ---------------------

test("a1: seq=312000 的大会话走 live，readSession 一次都不调用，日志留下 skip 原因", async (t) => {
  if (!HAS_HOST_SESSION) return t.skip(SKIP_NO_HOST_SESSION);
  const session = realSession("session-a1");
  const cardId = "8f3bf8a1-1111-4aaa-8bbb-0123456789ab";
  seedNotice(session, notice(cardId));
  pretendLogSize(session, 312000);
  // sessionQuery is fully available — it must still never be used for this size.
  const query = makeQuery(async () => snapshotOf(session));
  const { captured } = makeCtx({ sessionQuery: query });
  const ownEvents = spyOwnEvents(session);

  const result = await callDelete(captured, session, { id: cardId });

  assert.deepEqual(query.calls.readSession, [], "readSession must not run on a 312k-event log");
  assert.equal(ownEvents.count, 1, "the live read answered, exactly once");
  assert.equal(result.status, "deleted");
  assert.equal(result.ok, true);
  assert.equal(result.id, cardId);
  const written = session.snapshotEvents().filter((event) => event.type === DELETE_EVENT);
  assert.deepEqual(written.map((event) => event.data), [{ kind: "id", id: cardId }]);

  const reports = readReports(captured);
  assert.equal(reports.length, 1, "exactly one read report per delete: " + JSON.stringify(reports));
  const line = reports[0];
  assert.match(line, /path=live/, line);
  assert.match(line, /events=312000/, line);
  assert.match(line, /gate=skip-readSession:events=312000>=50000/, "the skip reason is recorded: " + line);
  assert.match(line, /limits=events>=50000,bytes>=20971520/, line);
  assert.doesNotMatch(line, /部署 v1/, "no event content in the log line: " + line);
});

test("a2: live 可用时小会话也不走 readSession（默认路径），前缀补全照旧", async (t) => {
  if (!HAS_HOST_SESSION) return t.skip(SKIP_NO_HOST_SESSION);
  const session = realSession("session-a2");
  const fullId = "8f3bf8a1-2222-4aaa-8bbb-0123456789ab";
  seedNotice(session, notice(fullId));
  const query = makeQuery(async () => snapshotOf(session));
  // probe: "direct" exercises ctx.sessionQuery (the non-reflect branch).
  const { captured } = makeCtx({ sessionQuery: query, probe: "direct" });

  const result = await callDelete(captured, session, { id: "8f3bf8a1" });

  assert.deepEqual(query.calls.readSession, [], "the live read wins whenever it answers");
  assert.equal(result.status, "deleted");
  assert.equal(result.id, fullId, "prefix completed to the full card id before the verdict");
  const written = session.snapshotEvents().filter((event) => event.type === DELETE_EVENT);
  assert.deepEqual(written[0].data, { kind: "id", id: fullId });
  const line = readReports(captured)[0];
  assert.match(line, /path=live/, line);
  assert.match(line, /gate=open/, "a small live log reports an open gate: " + line);
  assert.match(line, /reason=ownEvents/, line);
});

test("a3: live 路径下 already_deleted / not_found 的判定不变", async (t) => {
  if (!HAS_HOST_SESSION) return t.skip(SKIP_NO_HOST_SESSION);
  const session = realSession("session-a3");
  const cardId = "8f3bf8a1-3333-4aaa-8bbb-0123456789ab";
  seedNotice(session, notice(cardId));
  const query = makeQuery(async () => snapshotOf(session));
  const { captured } = makeCtx({ sessionQuery: query });

  const first = await callDelete(captured, session, { id: cardId });
  assert.equal(first.status, "deleted");
  const second = await callDelete(captured, session, { id: cardId });
  assert.equal(second.status, "already_deleted", "replay is a no-op");
  const missing = await callDelete(captured, session, { id: "ffffffff-0000-4000-8000-000000000000" });
  assert.equal(missing.status, "not_found");
  assert.equal(missing.ok, false);
  assert.equal(query.calls.readSession.length, 0, "three deletes, still no async read");
});

// --- (b) the size-gated async channel, live-read-unavailable only -----------

test("b1: live 不可用 + 小会话（seq=120）→ 走 readSession，status=deleted", async (t) => {
  if (!HAS_HOST_SESSION) return t.skip(SKIP_NO_HOST_SESSION);
  const session = realSession("session-b1");
  const cardId = "8f3bf8a1-4444-4aaa-8bbb-0123456789ab";
  seedNotice(session, notice(cardId));
  pretendLogSize(session, 120);
  dropOwnEvents(session);
  const query = makeQuery(async () => snapshotOf(session));
  const { captured } = makeCtx({ sessionQuery: query });

  const result = await callDelete(captured, session, { id: cardId });

  assert.deepEqual(query.calls.readSession, ["session-b1"], "small log: the async channel is allowed");
  assert.equal(result.status, "deleted");
  const written = session.snapshotEvents().filter((event) => event.type === DELETE_EVENT);
  assert.deepEqual(written.map((event) => event.data), [{ kind: "id", id: cardId }]);
  const line = readReports(captured)[0];
  assert.match(line, /path=readSession/, line);
  assert.match(line, /events=120/, line);
  assert.match(line, /gate=open/, line);
  assert.match(line, /reason=ownEvents-missing/, line);
});

test("b2: live 形状坏（缺失 / 抛错 / 非数组）→ 回退 readSession", async (t) => {
  if (!HAS_HOST_SESSION) return t.skip(SKIP_NO_HOST_SESSION);
  const shapes = ["missing", "throws", "not-array"];
  let index = 0;
  for (const shape of shapes) {
    index += 1;
    const cardId = "8f3bf8a1-5555-4aaa-8bbb-012345678" + String(index).padStart(3, "0");
    const session = realSession("session-b2-" + index);
    seedNotice(session, notice(cardId));
    if (shape === "missing") {
      dropOwnEvents(session);
    } else if (shape === "throws") {
      Object.defineProperty(session, "ownEvents", {
        configurable: true,
        value: () => { throw new Error("ownEvents exploded"); }
      });
    } else {
      Object.defineProperty(session, "ownEvents", { configurable: true, value: () => "not-an-array" });
    }
    const query = makeQuery(async () => snapshotOf(session));
    const { captured } = makeCtx({ sessionQuery: query });
    const result = await callDelete(captured, session, { id: cardId });
    assert.equal(result.status, "deleted", shape + ": the async channel answered");
    assert.deepEqual(query.calls.readSession, ["session-b2-" + index], shape + ": channel used");
    assert.match(readReports(captured)[0], /path=readSession/, shape + ": report");
  }
});

test("b3: readSession 通道下 already_deleted / not_found / 前缀补全均不变", async (t) => {
  if (!HAS_HOST_SESSION) return t.skip(SKIP_NO_HOST_SESSION);
  const session = realSession("session-b3");
  const cardId = "8f3bf8a1-6666-4aaa-8bbb-0123456789ab";
  seedNotice(session, notice(cardId));
  dropOwnEvents(session);
  const query = makeQuery(async () => snapshotOf(session));
  const { captured } = makeCtx({ sessionQuery: query });

  const prefixed = await callDelete(captured, session, { id: "8f3bf8a1" });
  assert.equal(prefixed.status, "deleted");
  assert.equal(prefixed.id, cardId, "prefix completed through the async channel");
  const again = await callDelete(captured, session, { id: cardId });
  assert.equal(again.status, "already_deleted");
  const missing = await callDelete(captured, session, { id: "ffffffff-0000-4000-8000-000000000000" });
  assert.equal(missing.status, "not_found");
  assert.equal(missing.ok, false);
  assert.equal(query.calls.readSession.length, 3, "every call took the async fallback");
});

test("b4: content 地址在两条通道上都照常归一化，且 live 路径不回退通道", async () => {
  const legacyDelete = { type: DELETE_EVENT, data: { kind: "content", sessionId: "session-b4", content: "deploy mirror" } };
  const todo = { type: TODO_EVENT, data: { todos: [{ content: "Deploy: Mirror", status: "pending" }] } };

  // Live path: a stub with its own log answers, the channel is never asked.
  const liveStub = stubSession("session-b4", [todo, legacyDelete]);
  const liveQuery = makeQuery(async () => { throw new Error("must not be called"); });
  const liveCtx = makeCtx({ sessionQuery: liveQuery });
  const already = await callDelete(liveCtx.captured, liveStub, { content: "deploy mirror" });
  assert.equal(already.status, "already_deleted");
  assert.equal(already.ok, true);
  const absentLive = await callDelete(liveCtx.captured, liveStub, { content: "完全不存在" });
  assert.equal(absentLive.status, "not_found");
  assert.equal(liveQuery.calls.readSession.length, 0, "live read answered both calls");

  // Channel path: same evidence, delivered by the size-gated fallback.
  const channelStub = {
    header: { id: "session-b4", delegationDepth: 0 },
    seq: 2
  };
  const channelQuery = makeQuery(async () => ({
    session: { id: "session-b4" },
    inheritedEventCount: 0,
    events: [todo, legacyDelete]
  }));
  const channelCtx = makeCtx({ sessionQuery: channelQuery });
  const already2 = await callDelete(channelCtx.captured, channelStub, { content: "deploy mirror" });
  assert.equal(already2.status, "already_deleted");
  assert.equal(channelQuery.calls.readSession.length, 1, "fallback used when the live log is absent");
  const absent2 = await callDelete(channelCtx.captured, channelStub, { content: "完全不存在" });
  assert.equal(absent2.status, "not_found");
});


test("b5: 规模闸门真正拦住 readSession（事件数 / 字节数 / 头部估算）→ submitted，零读取", async (t) => {
  if (!HAS_HOST_SESSION) return t.skip(SKIP_NO_HOST_SESSION);
  const cases = [
    {
      label: "事件数超限",
      setup: (session) => pretendLogSize(session, 120000),
      gate: "gate=skip-readSession:events=120000>=50000"
    },
    {
      label: "字节数超限",
      setup: (session) => {
        pretendLogSize(session, 10);
        Object.defineProperty(session, "byteLength", { configurable: true, value: 32 * 1024 * 1024 });
      },
      gate: "gate=skip-readSession:bytes=33554432>=20971520"
    },
    {
      label: "无 seq 时用持久化头部估算",
      setup: (session) => {
        Object.defineProperty(session, "seq", { configurable: true, value: undefined });
        Object.defineProperty(session, "header", {
          configurable: true,
          value: { ...session.header, eventCount: 60000 }
        });
      },
      gate: "gate=skip-readSession:events=60000>=50000"
    }
  ];
  let index = 0;
  for (const item of cases) {
    index += 1;
    const session = realSession("session-b5-" + index);
    dropOwnEvents(session);
    item.setup(session);
    const query = makeQuery(async () => { throw new Error("must not read: " + item.label); });
    const { captured } = makeCtx({ sessionQuery: query });

    const result = await callDelete(captured, session, { id: "8f3bf8a1-0000-4000-8000-00000000000" + index });

    assert.equal(result.status, "submitted", item.label + ": unknown existence, never a blocking read");
    assert.equal(query.calls.readSession.length, 0, item.label + ": readSession never called");
    const line = readReports(captured)[0];
    assert.match(line, /path=skip/, item.label + ": " + line);
    assert.ok(line.includes(item.gate), item.label + ": " + line);
  }
});

test("b6: 阈值边界：≥50,000 事件 / ≥20MiB 必须跳过（readSession 零调用），差 1 才可读", async (t) => {
  if (!HAS_HOST_SESSION) return t.skip(SKIP_NO_HOST_SESSION);
  const MiB = 1024 * 1024;

  // --- exactly 50,000 events: refused before any read (>= bound).
  const atEvents = realSession("session-b6-at-events");
  pretendLogSize(atEvents, 50_000);
  dropOwnEvents(atEvents);
  const atEventsQuery = makeQuery(async () => { throw new Error("must not read at the event limit"); });
  const atEventsCtx = makeCtx({ sessionQuery: atEventsQuery });
  const atEventsResult = await callDelete(atEventsCtx.captured, atEvents, {
    id: "deadbeef-0000-4000-8000-000000000001"
  });
  assert.deepEqual(atEventsQuery.calls.readSession, [], "exactly 50,000 must not reach readSession");
  assert.equal(atEventsResult.status, "submitted", "unknown existence instead of a >100ms block");
  assert.match(readReports(atEventsCtx.captured)[0], /gate=skip-readSession:events=50000>=50000/);

  // --- exactly 20 MiB: refused too.
  const atBytes = realSession("session-b6-at-bytes");
  pretendLogSize(atBytes, 10);
  Object.defineProperty(atBytes, "byteLength", { configurable: true, value: 20 * MiB });
  dropOwnEvents(atBytes);
  const atBytesQuery = makeQuery(async () => { throw new Error("must not read at the byte limit"); });
  const atBytesCtx = makeCtx({ sessionQuery: atBytesQuery });
  const atBytesResult = await callDelete(atBytesCtx.captured, atBytes, {
    id: "deadbeef-0000-4000-8000-000000000002"
  });
  assert.deepEqual(atBytesQuery.calls.readSession, [], "exactly 20 MiB must not reach readSession");
  assert.equal(atBytesResult.status, "submitted");
  assert.match(readReports(atBytesCtx.captured)[0], /gate=skip-readSession:bytes=20971520>=20971520/);

  // --- one below each limit: still read (a stub answers an empty own range, so
  // the verdict is not_found and nothing is written).
  const underEvents = {
    header: { id: "session-b6-under-events", delegationDepth: 0 },
    seq: 49_999
  };
  const underEventsQuery = makeQuery(async () => ({
    session: { id: "session-b6-under-events" },
    inheritedEventCount: 0,
    events: []
  }));
  const underEventsCtx = makeCtx({ sessionQuery: underEventsQuery });
  const underEventsResult = await callDelete(underEventsCtx.captured, underEvents, {
    id: "deadbeef-0000-4000-8000-000000000003"
  });
  assert.deepEqual(underEventsQuery.calls.readSession, ["session-b6-under-events"], "49,999 is under the limit");
  assert.equal(underEventsResult.status, "not_found", "the readable empty own range proves absence");
  assert.match(readReports(underEventsCtx.captured)[0], /gate=open/, "gate open one below the limit");
  assert.match(readReports(underEventsCtx.captured)[0], /events=49999/, "the boundary estimate is logged");

  const underBytes = {
    header: { id: "session-b6-under-bytes", delegationDepth: 0 },
    seq: 10,
    byteLength: 20 * MiB - 1
  };
  const underBytesQuery = makeQuery(async () => ({
    session: { id: "session-b6-under-bytes" },
    inheritedEventCount: 0,
    events: []
  }));
  const underBytesCtx = makeCtx({ sessionQuery: underBytesQuery });
  const underBytesResult = await callDelete(underBytesCtx.captured, underBytes, {
    id: "deadbeef-0000-4000-8000-000000000004"
  });
  assert.deepEqual(underBytesQuery.calls.readSession, ["session-b6-under-bytes"], "20MiB - 1 is under the limit");
  assert.equal(underBytesResult.status, "not_found");
  assert.match(readReports(underBytesCtx.captured)[0], /bytes=20971519/, "the boundary estimate is logged");

  // --- well over each limit: still refused, and the reason carries the >= bound.
  const overEvents = realSession("session-b6-over-events");
  pretendLogSize(overEvents, 50_001);
  dropOwnEvents(overEvents);
  const overEventsQuery = makeQuery(async () => { throw new Error("must not read over-limit events"); });
  const overEventsCtx = makeCtx({ sessionQuery: overEventsQuery });
  const overEventsResult = await callDelete(overEventsCtx.captured, overEvents, {
    id: "8f3bf8a1-0000-4000-8000-000000000001"
  });
  assert.deepEqual(overEventsQuery.calls.readSession, [], "50,001 events: readSession is never called");
  assert.equal(overEventsResult.status, "submitted", "unknown existence instead of a blocking read");
  assert.match(readReports(overEventsCtx.captured)[0], /gate=skip-readSession:events=50001>=50000/);

  const overBytes = realSession("session-b6-over-bytes");
  Object.defineProperty(overBytes, "byteLength", { configurable: true, value: 20 * MiB + 1 });
  dropOwnEvents(overBytes);
  const overBytesQuery = makeQuery(async () => { throw new Error("must not read over-limit bytes"); });
  const overBytesCtx = makeCtx({ sessionQuery: overBytesQuery });
  const overBytesResult = await callDelete(overBytesCtx.captured, overBytes, {
    id: "8f3bf8a1-0000-4000-8000-000000000002"
  });
  assert.deepEqual(overBytesQuery.calls.readSession, [], "20 MiB + 1: readSession is never called");
  assert.equal(overBytesResult.status, "submitted");
  assert.match(readReports(overBytesCtx.captured)[0], /gate=skip-readSession:bytes=20971521>=20971520/);
});

// --- (c) budget / rejection: fall back, never throw, never leak -------------

test("c1: readSession 挂住超过 750ms → 回退 live 重试，deleted；迟到 rejection 不产生 unhandledRejection", async (t) => {
  if (!HAS_HOST_SESSION) return t.skip(SKIP_NO_HOST_SESSION);
  const session = realSession("session-c1");
  const cardId = "8f3bf8a1-7777-4aaa-8bbb-0123456789ab";
  seedNotice(session, notice(cardId));
  pretendLogSize(session, 120);
  // First live attempt fails (transient), the retry after the budget answers.
  const ownEvents = spyOwnEvents(session, { throwOnCall: [1] });
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const query = makeQuery(() => new Promise((_resolve, reject) => {
      setTimeout(() => reject(new Error("late readSession failure")), 900);
    }));
    const { captured } = makeCtx({ sessionQuery: query });

    const startedAt = Date.now();
    const result = await callDelete(captured, session, { id: cardId });
    const elapsed = Date.now() - startedAt;

    assert.equal(result.status, "deleted", "the live retry answered after the budget expired");
    assert.equal(ownEvents.count, 2, "one failed live attempt, then one retry");
    assert.deepEqual(query.calls.readSession, ["session-c1"]);
    // ~750ms budget with slack for a loaded runner, far below the old hang.
    assert.ok(elapsed >= 700, "waited for the 750ms budget, got " + elapsed + "ms");
    assert.ok(elapsed < 2000, "did not hang past the budget, got " + elapsed + "ms");
    const line = readReports(captured)[0];
    assert.match(line, /path=live/, line);
    assert.match(line, /reason=ownEvents-threw,retry:ownEvents/, line);
    assert.ok(
      captured.logs.some((entry) => /taskcard_delete readSession session-c1: failed \(timeout\) after \d+ms/.test(entry)),
      "the readSession timeout is named in the debug log: " + JSON.stringify(captured.logs)
    );

    // The losing promise rejects *after* the caller stopped waiting.
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(unhandled.length, 0, "late rejection swallowed: " + String(unhandled[0] ?? ""));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("c2: readSession 直接拒绝 → 回退 live 重试，already_deleted / not_found 均正确", async (t) => {
  if (!HAS_HOST_SESSION) return t.skip(SKIP_NO_HOST_SESSION);
  const cardId = "8f3bf8a1-8888-4aaa-8bbb-0123456789ab";

  const session = realSession("session-c2");
  seedNotice(session, notice(cardId));
  hostAppendRecord(session, DELETE_EVENT, { kind: "id", id: cardId });
  pretendLogSize(session, 200);
  const ownEvents = spyOwnEvents(session, { throwOnCall: [1] });
  const query = makeQuery(async () => { throw new Error("E_SESSION_NOT_FOUND simulated"); });
  const { captured } = makeCtx({ sessionQuery: query });

  const result = await callDelete(captured, session, { id: cardId });
  assert.deepEqual(query.calls.readSession, ["session-c2"], "the async channel was attempted");
  assert.equal(ownEvents.count, 2, "live retried after the rejection");
  assert.equal(result.status, "already_deleted");
  assert.equal(result.ok, true);
  const line = readReports(captured)[0];
  assert.match(line, /path=live/, line);
  assert.match(line, /reason=ownEvents-threw,retry:ownEvents/, line);

  // Same wiring, log with no such card: an empty (but readable) own range is
  // evidence of absence, not "unknown".
  const empty = realSession("session-c2-empty");
  pretendLogSize(empty, 200);
  spyOwnEvents(empty, { throwOnCall: [1] });
  const emptyQuery = makeQuery(async () => { throw new Error("down"); });
  const emptyCtx = makeCtx({ sessionQuery: emptyQuery });
  const missing = await callDelete(emptyCtx.captured, empty, { id: "deadbeef-0000-4000-8000-000000000001" });
  assert.equal(missing.status, "not_found", "readable empty log proves absence");
  assert.equal(missing.ok, false);
  const forced = await callDelete(emptyCtx.captured, empty, { id: "deadbeef-0000-4000-8000-000000000002", force: true });
  assert.equal(forced.status, "forced");
});

test("c3: live 与 readSession 都不可用 → submitted（未知），不抛，盲写照旧落库", async (t) => {
  if (!HAS_HOST_SESSION) return t.skip(SKIP_NO_HOST_SESSION);
  // Rejection, immediately.
  const rejected = realSession("session-c3-reject");
  const cardId = "8f3bf8a1-9999-4aaa-8bbb-0123456789ab";
  seedNotice(rejected, notice(cardId));
  pretendLogSize(rejected, 120);
  dropOwnEvents(rejected);
  const rejectQuery = makeQuery(async () => { throw new Error("no persistence"); });
  const rejectCtx = makeCtx({ sessionQuery: rejectQuery });
  const result = await callDelete(rejectCtx.captured, rejected, { id: cardId });
  assert.equal(result.status, "submitted", "unknown existence keeps the documented pre-0.4 outcome");
  assert.equal(result.ok, true);
  assert.equal(
    rejected.snapshotEvents().filter((event) => event.type === DELETE_EVENT).length,
    1,
    "submitted means written, existence unknown"
  );
  assert.match(readReports(rejectCtx.captured)[0], /path=null/, "rejected read reports the null path");
  assert.match(readReports(rejectCtx.captured)[0], /readSession-unavailable/, "and why");
  assert.ok(
    rejectCtx.captured.logs.some((entry) => entry.includes("failed (rejected: no persistence)")),
    "the rejection is named in the debug log: " + JSON.stringify(rejectCtx.captured.logs)
  );

  // Hanging read: the budget expires and the answer is still "unknown".
  const hanging = realSession("session-c3-hang");
  seedNotice(hanging, notice(cardId));
  pretendLogSize(hanging, 120);
  dropOwnEvents(hanging);
  const hangQuery = makeQuery(() => new Promise(() => {}));
  const hangCtx = makeCtx({ sessionQuery: hangQuery });
  const startedAt = Date.now();
  const hung = await callDelete(hangCtx.captured, hanging, { id: cardId });
  const elapsed = Date.now() - startedAt;
  assert.equal(hung.status, "submitted", "an unreadable log is never an empty one");
  assert.ok(elapsed >= 700, "waited for the 750ms budget, got " + elapsed + "ms");
  assert.ok(
    hangCtx.captured.logs.some((entry) => /failed \(timeout\) after \d+ms/.test(entry)),
    "the hang is named as a timeout: " + JSON.stringify(hangCtx.captured.logs)
  );

  // force cannot upgrade an unknown log either.
  const forced = await callDelete(hangCtx.captured, hanging, { id: "ffffffff-0000-4000-8000-000000000000", force: true });
  assert.equal(forced.status, "submitted");
});

// --- (d) fork safety ------------------------------------------------------

/**
 * Real seeded fork: the parent own events become the child inherited prefix.
 *
 * 0.2.x took the prefix straight into `Session.create`; 0.3.x builds the canonical
 * fork seed with `buildForkCreation` (parent events + `session/end-seed` marker,
 * exact inheritedEventCount) and carries it into `fromData` through ArraySessionData
 * — the same shape the store's own fork path produces.
 */
function realFork(childId, parent) {
  assert.ok(HAS_HOST_FORK, "host fork construction available");
  if (hostSessionClass !== null && typeof hostSessionClass.create === "function") {
    return hostSessionClass.create(
      childId,
      parent.ownEvents(),
      { ...parent.header, id: childId, isSeeded: true, parentSession: parent.header.id },
      parent.seq
    );
  }
  const creation = hostBuildForkCreation(parent, childId, {
    at: parent.seq - 1,
    meta: { parentSession: parent.header.id }
  });
  const forkData = new hostArraySessionData({
    header: creation.header,
    inheritedEventCount: creation.options.inheritedEventCount,
    events: creation.options.seed
  });
  return hostSessionClass.fromData(forkData, { mode: "create", projections: [] });
}

test("d1: fork 安全（readSession 通道）：继承前缀里的卡片不算本会话 announce → not_found", async (t) => {
  if (!HAS_HOST_FORK) return t.skip(SKIP_NO_HOST_FORK);
  const parent = realSession("session-parent-1");
  const inheritedId = "8f3bf8a1-aaaa-4aaa-8bbb-0123456789ab";
  seedNotice(parent, notice(inheritedId));
  const fork = realFork("session-fork-1", parent);
  assert.equal(fork.inheritedEventCount, 1, "fork really carries an inherited prefix");
  // Live read unavailable → the async channel answers the complete raw log
  // (inherited prefix included), exactly like the host: the plugin must cut it at
  // inheritedEventCount.
  dropOwnEvents(fork);
  const query = makeQuery(async () => snapshotOf(fork));
  const { captured } = makeCtx({ sessionQuery: query });

  const result = await callDelete(captured, fork, { id: inheritedId });
  assert.equal(result.status, "not_found", "an inherited card is not this session announcement");
  assert.equal(result.ok, false);
  assert.deepEqual(query.calls.readSession, ["session-fork-1"], "the verdict came from the async channel");
  assert.equal(
    fork.snapshotEvents().filter((event) => event.type === DELETE_EVENT).length,
    0,
    "nothing was written for an inherited card"
  );
});

test("d2: fork 安全（live 路径）：真实 ownEvents 同样不含继承前缀", async (t) => {
  if (!HAS_HOST_FORK) return t.skip(SKIP_NO_HOST_FORK);
  const parent = realSession("session-parent-2");
  const inheritedId = "8f3bf8a1-bbbb-4aaa-8bbb-0123456789ab";
  seedNotice(parent, notice(inheritedId));
  const fork = realFork("session-fork-2", parent);
  const ownEvents = spyOwnEvents(fork);
  const { captured } = makeCtx({ sessionQuery: makeQuery(async () => { throw new Error("down"); }) });

  const result = await callDelete(captured, fork, { id: inheritedId });
  assert.equal(ownEvents.count, 1, "the live read answered");
  assert.equal(result.status, "not_found", "fork-safety holds on the live path");
});

test("d3: fork 安全：本会话自己 announce 的卡片仍可删除（通道路径）→ deleted", async (t) => {
  if (!HAS_HOST_FORK) return t.skip(SKIP_NO_HOST_FORK);
  const parent = realSession("session-parent-3");
  seedNotice(parent, notice("8f3bf8a1-cccc-4aaa-8bbb-0123456789ab"));
  const fork = realFork("session-fork-3", parent);
  const ownId = "8f3bf8a1-dddd-4aaa-8bbb-0123456789ab";
  seedNotice(fork, notice(ownId));
  dropOwnEvents(fork);
  const query = makeQuery(async () => snapshotOf(fork));
  const { captured } = makeCtx({ sessionQuery: query });

  const result = await callDelete(captured, fork, { id: ownId });
  assert.equal(result.status, "deleted", "own announcements stay visible after the inherited cut");
  assert.equal(query.calls.readSession.length, 1);
});

test("d4: fork 安全：live 重试路径同样不吃继承前缀", async (t) => {
  if (!HAS_HOST_FORK) return t.skip(SKIP_NO_HOST_FORK);
  const parent = realSession("session-parent-4");
  const inheritedId = "8f3bf8a1-eeee-4aaa-8bbb-0123456789ab";
  seedNotice(parent, notice(inheritedId));
  const fork = realFork("session-fork-4", parent);
  pretendLogSize(fork, 200);
  const ownEvents = spyOwnEvents(fork, { throwOnCall: [1] });
  const query = makeQuery(async () => { throw new Error("channel down"); });
  const { captured } = makeCtx({ sessionQuery: query });

  const result = await callDelete(captured, fork, { id: inheritedId });
  assert.equal(ownEvents.count, 2, "first live attempt threw, the retry answered");
  assert.equal(result.status, "not_found", "the inherited prefix is still not this session own");
  assert.equal(
    fork.snapshotEvents().filter((event) => event.type === DELETE_EVENT).length,
    0
  );
});

test("d5: fork 安全（桩）：inheritedEventCount 之内的通知不参与判定", async () => {
  // Same rule, fake session: the complete log carries one inherited notice.
  const inheritedId = "8f3bf8a1-ffff-4aaa-8bbb-0123456789ab";
  const all = [noticeEvent(inheritedId, 0)];
  const session = {
    header: { id: "session-d5", delegationDepth: 0 },
    seq: 1,
    inheritedEventCount: 1
  };
  const query = makeQuery(async () => ({
    session: { id: "session-d5" },
    inheritedEventCount: 1,
    events: all
  }));
  const { captured } = makeCtx({ sessionQuery: query });

  const missing = await callDelete(captured, session, { id: inheritedId });
  assert.equal(missing.status, "not_found");
  assert.equal(missing.ok, false);
});

// --- (e) performance proof: a 300k-event live session must stay instant ----

test("e1: seq=300000 的 live 会话整条 delete 路径 < 100ms，readSession 零调用", async (t) => {
  if (!HAS_HOST_SESSION) return t.skip(SKIP_NO_HOST_SESSION);
  const session = realSession("session-e1");
  const cardId = "8f3bf8a1-1a1a-4aaa-8bbb-0123456789ab";
  seedNotice(session, notice(cardId));
  // A 300k-event log, faked at the getter the plugin reads. ownEvents() still
  // returns the real (tiny) own range, exactly like a live session would.
  pretendLogSize(session, 300000);
  let readSessionCalls = 0;
  const query = makeQuery(async () => {
    readSessionCalls += 1;
    throw new Error("readSession must never be reached for a 300k-event live session");
  });
  const { captured } = makeCtx({ sessionQuery: query });

  const startedAt = performance.now();
  const result = await callDelete(captured, session, { id: cardId });
  const elapsed = performance.now() - startedAt;

  assert.equal(result.status, "deleted");
  assert.equal(readSessionCalls, 0, "the blocking channel was never touched");
  assert.ok(elapsed < 100, "whole delete path stayed instant, took " + elapsed.toFixed(2) + "ms");
  // The measured value is part of the evidence.
  t.diagnostic("300k-event delete path: " + elapsed.toFixed(2) + "ms");
  assert.match(readReports(captured)[0], /path=live .*events=300000/, readReports(captured)[0]);
});

// --- zero behavior change outside the read --------------------------------

test("f1: 注册面与 notify 行为不变（2 工具 + 1 投影；notify 照常写记录）", async (t) => {
  if (!HAS_HOST_SESSION) return t.skip(SKIP_NO_HOST_SESSION);
  const session = realSession("session-f1");
  const { captured } = makeCtx({ sessionQuery: makeQuery(async () => snapshotOf(session)) });

  assert.deepEqual(captured.tools.map((tool) => tool.name), ["taskcard_notify", "taskcard_delete"]);
  assert.equal(captured.projections.length, 1);
  assert.equal(captured.projections[0].key, "taskcards");
  assert.deepEqual(deleteTool(captured).parameters.properties.id, { type: "string" }, "工具 schema 未变");

  const notify = captured.tools.find((tool) => tool.name === "taskcard_notify");
  const created = await notify.execute({ target: "some-session", content: "部署 v1" }, { agent: { session } });
  assert.equal(created.ok, true);
  assert.equal(typeof created.id, "string");
  const notices = session.snapshotEvents().filter((event) => event.type === NOTIFY_EVENT);
  assert.equal(notices.length, 1, "notify still writes exactly one record");
});

// --- host generation resolution (DSH 0.3.0 moved appendPluginRecord) ----------

test("g1: appendPluginRecord resolves on this host generation (0.3.x store or 0.2.x session)", async (t) => {
  if (hostAppendRecord === null) return t.skip(SKIP_NO_HOST_SESSION);
  assert.equal(typeof hostAppendRecord, "function");
  // The package the plugin probes first must be the one that actually carries it on
  // this generation: on 0.3.x that is the store, and the pre-0.3 session package no
  // longer exports it — which is exactly why the probe checks the shape and not just
  // the successful import.
  const fromStore = hostStore !== null && typeof hostStore.appendPluginRecord === "function";
  const fromSession = host !== null && typeof host.appendPluginRecord === "function";
  assert.ok(fromStore || fromSession, "one of the two host packages must carry appendPluginRecord");
  t.diagnostic("resolved from: " + (fromStore ? "@deepseek-ai/dsh-session-store" : "@deepseek-ai/dsh-session"));
  t.diagnostic("detached-Session factory tier: " + (hostSessionTier ?? "none"));
});

test("g2: a non-Session receiver fails closed instead of writing a bare append", async (t) => {
  if (hostAppendRecord === null) return t.skip(SKIP_NO_HOST_SESSION);
  const { apply } = await import("../lib/index.js");
  const captured = [];
  apply({
    tools: { register: (def) => { captured.push(def); return () => {}; } },
    sessionProjections: { register: () => () => {} },
  });
  const notify = captured.find((def) => def.name === "taskcard_notify");
  assert.ok(notify, "taskcard_notify must be registered");
  let appended = 0;
  const fakeSession = { header: { id: "session-g2", delegationDepth: 0 }, append: () => { appended += 1; } };
  await assert.rejects(
    () => notify.execute({ target: "t", content: "c" }, { agent: { session: fakeSession } }),
    (error) => {
      // Resolution is proven by g1; what must fail here is the receiver check, and
      // the failure must never degrade into "unresolved".
      assert.doesNotMatch(String(error.message), /未能解析到/, "resolution must succeed on this host");
      return /Receiver|instance of class Session|不是真实 Session/.test(String(error.message));
    },
  );
  assert.equal(appended, 0, "the plugin must never fall back to a bare session.append");
});
