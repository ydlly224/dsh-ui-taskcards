import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const STORAGE_KEY = "dsh.taskcards.v1";
const CLIENT_URL = new URL("../lib/client.js", import.meta.url);
const CLIENT_SOURCE = readFileSync(CLIENT_URL, "utf8");
const EXPORT_ANCHOR = "\t\texports.apply = apply;";

// Execute the real browser bundle. The only instrumentation is an additional
// in-memory export of existing bindings; no implementation is sliced or copied.
assert.equal(CLIENT_SOURCE.split(EXPORT_ANCHOR).length, 2, "test export anchor is unique");
const INSTRUMENTED_SOURCE = CLIENT_SOURCE.replace(EXPORT_ANCHOR, `\t\texports.__watermarkTest = {
\t\t\ttodoSeenKeyOf, todoSeenKeyOfCard, appendTodoSeen, seedLegacyTodos,
\t\t\tcoerceState, defaultState, mergeRemoteState, captureTodos, deleteCard,
\t\t\tstore, env, Engine,
\t\t};
\t\texports.apply = apply;`);

const plain = (value) => JSON.parse(JSON.stringify(value));

function makeStorage(raw) {
  const data = new Map();
  const writes = [];
  if (raw !== undefined) data.set(STORAGE_KEY, JSON.stringify(raw));
  return {
    data,
    writes,
    getItem(key) { return data.has(key) ? data.get(key) : null; },
    setItem(key, value) {
      const text = String(value);
      data.set(key, text);
      writes.push({ key, value: text });
    },
    removeItem(key) { data.delete(key); },
  };
}

function makeClient(raw) {
  const localStorage = makeStorage(raw);
  const reactRuntime = { current: null };
  let definition = null;
  let uuidCounter = 0;

  const react = {
    useState(initial) { return reactRuntime.current.useState(initial); },
    useEffect(effect) { return reactRuntime.current.useEffect(effect); },
    useMemo(fn) { return fn(); },
    useRef(initial) { return reactRuntime.current.useRef(initial); },
    useCallback(fn) { return fn; },
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot(); },
  };
  const window = {
    __ModuleLoader__: { load(value) { definition = value; } },
    addEventListener() {},
    removeEventListener() {},
  };
  const sandbox = {
    window,
    localStorage,
    document: {
      createElement() { return { setAttribute() {}, remove() {} }; },
      head: { appendChild() {} },
    },
    crypto: { randomUUID() { return "test-card-" + (++uuidCounter); } },
    console,
    // Engine tests exercise synchronous projection effects, never timers.
    setTimeout() { return 1; },
    clearTimeout() {},
    setInterval() { return 1; },
    clearInterval() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(INSTRUMENTED_SOURCE, sandbox, { filename: CLIENT_URL.pathname });
  assert.ok(definition, "window.__ModuleLoader__.load captured the real bundle");
  assert.equal(definition.id, "dsh-ui-taskcards");
  const exports = definition.factory((id) => {
    if (id === "react") return react;
    if (id === "react/jsx-runtime") {
      return {
        jsx: (type, props) => ({ type, props }),
        jsxs: (type, props) => ({ type, props }),
        Fragment: Symbol.for("Fragment"),
      };
    }
    throw new Error("unexpected require: " + id);
  });
  assert.equal(typeof exports.apply, "function");
  assert.ok(exports.__watermarkTest, "in-memory test exports installed");
  return { api: exports.__watermarkTest, storage: localStorage, reactRuntime };
}

/** Run Engine's data-projection effects, excluding timer/storage mount effects. */
function makeEngineRunner(harness) {
  const refs = [];
  const states = [];
  let hookIndex = 0;
  let effects = [];
  const runtime = {
    useRef(initial) {
      const index = hookIndex++;
      if (!refs[index]) refs[index] = { current: initial };
      return refs[index];
    },
    useState(initial) {
      const index = hookIndex++;
      if (!states[index]) states[index] = { value: typeof initial === "function" ? initial() : initial };
      const setValue = (next) => {
        states[index].value = typeof next === "function" ? next(states[index].value) : next;
      };
      return [states[index].value, setValue];
    },
    useEffect(effect) { effects.push(effect); },
  };

  return {
    render(byId, { ownSessionId = null } = {}) {
      hookIndex = 0;
      effects = [];
      harness.reactRuntime.current = runtime;
      try {
        const sessionState = { ids: Object.keys(byId), byId, current: null };
        harness.api.Engine({
          ownSessionId,
          useSessions: (selector) => selector(sessionState),
          useWorkspaces: (selector) => selector({ items: [] }),
          useSessionStatus: (selector) => selector(new Map()),
          usePanelInfo: (selector) => selector(undefined),
        });
      } finally {
        harness.reactRuntime.current = null;
      }
      assert.equal(effects.length, 10, "Engine effect layout unchanged");
      for (const effect of effects.slice(0, 8)) effect();
    },
  };
}

const todoCard = (overrides = {}) => ({
  id: "legacy-card",
  title: "Deploy: API",
  prompt: "Deploy: API",
  status: "pending",
  order: 1,
  source: "agent-todo",
  inSeqRun: false,
  immediate: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  sessionId: "s1",
  diffKey: "s1:deploy api",
  ...overrides,
});

test("真实 bundle 经 ModuleLoader 在 vm 加载，默认记录含新水位字段", () => {
  const h = makeClient();
  assert.equal(typeof h.api.Engine, "function");
  assert.equal(typeof h.api.captureTodos, "function");
  assert.deepEqual(plain(h.api.store.state.todoSeen), []);
  assert.equal(h.api.store.state.todoSeeded, true);
  // 新记录默认未 seed：无 localStorage 的全新源首轮只记 notice id 不建卡
  assert.equal(h.api.store.state.noticeSeedDone, false);
});

test("todoSeenKeyOf 三态：合法 key 原样、notify 排除、非法形状排除", () => {
  const h = makeClient();
  assert.equal(h.api.todoSeenKeyOf("s1:deploy api"), "s1:deploy api");
  assert.equal(h.api.todoSeenKeyOf("s1:中文 待办"), "s1:中文 待办");
  assert.equal(h.api.todoSeenKeyOf("notify:abc"), "");
  assert.equal(h.api.todoSeenKeyOf("not-a-diff-key"), "");
  assert.equal(h.api.todoSeenKeyOf(":missing-session"), "");
  assert.equal(h.api.todoSeenKeyOf("missing-content:"), "");
  assert.equal(h.api.todoSeenKeyOf(""), "");
  assert.equal(h.api.todoSeenKeyOf(null), "");
});

test("todoSeenKeyOfCard 优先采用合法 diffKey，不被卡片正文改变", () => {
  const h = makeClient();
  const card = {
    source: "agent-todo",
    sessionId: "s1",
    diffKey: "s1:canonical key",
    content: "Completely different text",
  };
  assert.equal(h.api.todoSeenKeyOfCard(card), "s1:canonical key");
  assert.equal(h.api.todoSeenKeyOfCard({ diffKey: "notify:n1", source: "agent-notify" }), "");
});

test("todoSeenKeyOfCard 对无 diffKey 的 agent-todo 按 content/title/prompt 重建", () => {
  const h = makeClient();
  assert.equal(
    h.api.todoSeenKeyOfCard({ source: "agent-todo", sessionId: "s1", content: "  Deploy:   API! " }),
    "s1:deploy api",
  );
  assert.equal(
    h.api.todoSeenKeyOfCard({ source: "agent-todo", sessionId: "s2", title: "Review, tests" }),
    "s2:review tests",
  );
  assert.equal(
    h.api.todoSeenKeyOfCard({ source: "agent-todo", sessionId: "s3", prompt: "Ship v2" }),
    "s3:ship v2",
  );
});

test("todoSeenKeyOfCard 对 panel-input、缺 session 或空正文返回空串", () => {
  const h = makeClient();
  assert.equal(h.api.todoSeenKeyOfCard({ source: "panel-input", sessionId: "s1", content: "same" }), "");
  assert.equal(h.api.todoSeenKeyOfCard({ source: "agent-todo", content: "same" }), "");
  assert.equal(h.api.todoSeenKeyOfCard({ source: "agent-todo", sessionId: "s1", content: "  !!! " }), "");
  assert.equal(h.api.todoSeenKeyOfCard(null), "");
});

test("appendTodoSeen 追加新 key，并对现有及同批输入去重", () => {
  const h = makeClient();
  const record = { todoSeen: ["s:a"] };
  assert.equal(h.api.appendTodoSeen(record, ["s:a", "s:b", "s:b", "s:c"]), true);
  assert.deepEqual(plain(record.todoSeen), ["s:a", "s:b", "s:c"]);
});

test("appendTodoSeen 无实际变化返回 false，且不改写原数组引用", () => {
  const h = makeClient();
  const original = ["s:a", "s:b"];
  const record = { todoSeen: original };
  assert.equal(h.api.appendTodoSeen(record, ["s:a", "s:a", "", null, 42]), false);
  assert.strictEqual(record.todoSeen, original);
  assert.equal(h.api.appendTodoSeen(record, []), false);
  assert.equal(h.api.appendTodoSeen(null, ["s:c"]), false);
});

test("appendTodoSeen 超过 5000 时淘汰最旧并保留最新水位", () => {
  const h = makeClient();
  const record = { todoSeen: Array.from({ length: 4999 }, (_, i) => "s:k" + i) };
  assert.equal(h.api.appendTodoSeen(record, ["s:k4999", "s:k5000", "s:k5001"]), true);
  assert.equal(record.todoSeen.length, 5000);
  assert.equal(record.todoSeen[0], "s:k2");
  assert.deepEqual(record.todoSeen.slice(-3), ["s:k4999", "s:k5000", "s:k5001"]);
  assert.equal(record.todoSeen.includes("s:k0"), false);
  assert.equal(record.todoSeen.includes("s:k1"), false);
});

test("seedLegacyTodos 首次迁移所有会话、规范化去重、不建卡并持久化标记", () => {
  const h = makeClient({ cards: [], archived: [], autoCapture: true });
  assert.equal(h.api.store.state.todoSeeded, false);
  const todos = new Map([
    ["s1", [
      { content: "Deploy: API", status: "pending" },
      { content: "deploy api", status: "completed" },
      { content: "Write tests", status: "pending" },
    ]],
    ["s2", { items: [{ content: "Review, tests", status: "pending" }] }],
  ]);
  assert.equal(h.api.seedLegacyTodos(todos), true);
  assert.deepEqual(plain(h.api.store.state.todoSeen), ["s1:deploy api", "s1:write tests", "s2:review tests"]);
  assert.equal(h.api.store.state.todoSeeded, true);
  assert.deepEqual(plain(h.api.store.state.cards), []);
  assert.deepEqual(plain(h.api.store.state.archived), []);
  const disk = JSON.parse(h.storage.data.get(STORAGE_KEY));
  assert.equal(disk.todoSeeded, true);
  assert.deepEqual(disk.todoSeen, ["s1:deploy api", "s1:write tests", "s2:review tests"]);
});

test("seedLegacyTodos 第二次返回 false，不吞掉或改写后续待办快照", () => {
  const h = makeClient({ cards: [], archived: [] });
  assert.equal(h.api.seedLegacyTodos(new Map([["s1", [{ content: "old" }]]])), true);
  const before = JSON.stringify(h.api.store.state);
  const writes = h.storage.writes.length;
  assert.equal(h.api.seedLegacyTodos(new Map([["s1", [{ content: "new" }]]])), false);
  assert.equal(JSON.stringify(h.api.store.state), before);
  assert.equal(h.storage.writes.length, writes);
});

test("seedLegacyTodos 无待办也落 todoSeeded=true，避免下一新待办被当历史吞掉", () => {
  const h = makeClient({ cards: [], archived: [] });
  assert.equal(h.api.seedLegacyTodos(new Map()), true);
  assert.equal(h.api.store.state.todoSeeded, true);
  assert.deepEqual(plain(h.api.store.state.todoSeen), []);
  assert.deepEqual(plain(h.api.store.state.cards), []);

  h.api.captureTodos("s-new", [{ content: "arrived after seed", status: "pending" }], { create: true });
  assert.equal(h.api.store.state.cards.length, 1);
  assert.equal(h.api.store.state.cards[0].title, "arrived after seed");
  assert.deepEqual(plain(h.api.store.state.todoSeen), ["s-new:arrived after seed"]);
});

test("coerceState 老记录无 todoSeen → 待迁移，deletionSeen 残留被忽略", () => {
  const h = makeClient();
  const state = h.api.coerceState({
    cards: [],
    archived: [],
    deletionSeen: ["s:deleted-long-ago"],
  });
  assert.equal(state.todoSeeded, false);
  assert.deepEqual(plain(state.todoSeen), []);
  assert.equal(Object.hasOwn(state, "deletionSeen"), false);
});

test("coerceState 已带 todoSeen → 已迁移，并过滤非字符串项", () => {
  const h = makeClient();
  const state = h.api.coerceState({ cards: [], archived: [], todoSeen: ["s:a", 7, null, "s:b"] });
  assert.equal(state.todoSeeded, true);
  assert.deepEqual(plain(state.todoSeen), ["s:a", "s:b"]);
});

test("coerceState 显式 todoSeeded=false 压过 todoSeen 存在", () => {
  const h = makeClient();
  const state = h.api.coerceState({ cards: [], archived: [], todoSeen: ["s:a"], todoSeeded: false });
  assert.equal(state.todoSeeded, false);
  assert.deepEqual(plain(state.todoSeen), ["s:a"]);
});

test("coerceState 通知 seed 同样兼容老记录、显式 false 与现有水位", () => {
  const h = makeClient();
  assert.equal(h.api.coerceState({ cards: [] }).noticeSeedDone, false);
  assert.equal(h.api.coerceState({ cards: [], noticeSeen: [] }).noticeSeedDone, true);
  assert.equal(h.api.coerceState({ cards: [], noticeSeen: ["n"], noticeSeedDone: false }).noticeSeedDone, false);
});

test("mergeRemoteState 合并 todoSeen 并集、迁移标记单调，卡片以远端为准不复活", () => {
  const h = makeClient();
  const local = h.api.defaultState();
  local.todoSeen = ["s:a", "shared"];
  local.todoSeeded = false;
  local.noticeSeedDone = false;
  local.cards = [todoCard({ id: "deleted-remotely" })];
  const remote = h.api.defaultState();
  remote.todoSeen = ["shared", "s:b"];
  remote.todoSeeded = true;
  remote.noticeSeedDone = true;
  remote.cards = [];

  const merged = h.api.mergeRemoteState(local, remote);
  assert.deepEqual(plain(merged.todoSeen), ["s:a", "shared", "s:b"]);
  assert.equal(merged.todoSeeded, true);
  assert.equal(merged.noticeSeedDone, true);
  assert.deepEqual(plain(merged.cards), []);
});

test("mergeRemoteState 任一侧未迁移不会丢标记，并集仍按 5000 上限保留最新", () => {
  const h = makeClient();
  const local = h.api.defaultState();
  const remote = h.api.defaultState();
  local.todoSeeded = true;
  remote.todoSeeded = false;
  local.todoSeen = Array.from({ length: 4999 }, (_, i) => "s:k" + i);
  remote.todoSeen = ["s:k0", "remote:a", "remote:b"];
  const merged = h.api.mergeRemoteState(local, remote);
  assert.equal(merged.todoSeeded, true);
  assert.equal(merged.todoSeen.length, 5000);
  assert.equal(merged.todoSeen[0], "s:k1");
  // remote s:k0 already exists locally, so dedup keeps its original position.
  assert.deepEqual(plain(merged.todoSeen.slice(-3)), ["s:k4998", "remote:a", "remote:b"]);
});

test("captureTodos 建卡与水位同 key；真删并清空内存基线后仍不重建", () => {
  const h = makeClient();
  const first = [{ content: "Deploy: API", status: "pending" }];
  h.api.captureTodos("s1", first, { create: true });
  assert.equal(h.api.store.state.cards.length, 1);
  assert.equal(h.api.store.state.cards[0].diffKey, "s1:deploy api");
  assert.deepEqual(plain(h.api.store.state.todoSeen), ["s1:deploy api"]);

  h.api.deleteCard(h.api.store.state.cards[0].id);
  assert.deepEqual(plain(h.api.store.state.cards), []);
  assert.deepEqual(plain(h.api.store.state.todoSeen), ["s1:deploy api"]);

  // Simulate a reload: no in-memory creation baseline, only persisted state.
  h.api.env.todosBySession.clear();
  h.api.captureTodos("s1", [{ content: "deploy api", status: "pending" }], { create: true });
  assert.deepEqual(plain(h.api.store.state.cards), []);
  assert.deepEqual(plain(h.api.store.state.todoSeen), ["s1:deploy api"]);
});

test("会话删除投影在真删前补回缺失的待办水位", () => {
  const h = makeClient();
  const state = h.api.defaultState();
  state.autoCapture = true;
  state.cards = [todoCard()];
  state.todoSeen = [];
  state.todoSeeded = true;
  h.api.store.replace(state);
  h.api.store.save();
  const runner = makeEngineRunner(h);
  runner.render({
    s1: {
      projectionValues: {
        taskcards: { deletions: [{ kind: "content", sessionId: "s1", content: "Deploy: API" }] },
      },
    },
  }, { ownSessionId: "s1" });

  assert.deepEqual(plain(h.api.store.state.cards), []);
  assert.deepEqual(plain(h.api.store.state.archived), []);
  assert.deepEqual(plain(h.api.store.state.todoSeen), ["s1:deploy api"]);
  const disk = JSON.parse(h.storage.data.get(STORAGE_KEY));
  assert.deepEqual(disk.todoSeen, ["s1:deploy api"]);
});

test("通知首轮只 seed 旧 id；后续快照只建新通知卡，不复活旧卡", () => {
  const h = makeClient({ cards: [], archived: [], autoCapture: false });
  assert.equal(h.api.store.state.noticeSeedDone, false);
  const runner = makeEngineRunner(h);
  const targetRow = { title: "Target" };
  const sourceWith = (notices) => ({
    title: "Source",
    projectionValues: { taskcards: { notices } },
  });
  const oldNotice = { id: "notice-old", target: "target", content: "old task" };
  runner.render({ source: sourceWith([oldNotice]), target: targetRow });

  assert.deepEqual(plain(h.api.store.state.cards), []);
  assert.deepEqual(plain(h.api.store.state.noticeSeen), ["notice-old"]);
  assert.equal(h.api.store.state.noticeSeedDone, true);

  const newNotice = { id: "notice-new", target: "target", content: "fresh task" };
  runner.render({ source: sourceWith([oldNotice, newNotice]), target: targetRow });
  assert.equal(h.api.store.state.cards.length, 1);
  assert.equal(h.api.store.state.cards[0].diffKey, "notify:notice-new");
  assert.equal(h.api.store.state.cards[0].title, "fresh task");
  assert.equal(h.api.store.state.cards[0].sessionId, "target");
  assert.deepEqual(plain(h.api.store.state.noticeSeen), ["notice-old", "notice-new"]);
});
