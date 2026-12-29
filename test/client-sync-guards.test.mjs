import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const STORAGE_KEY = "dsh.taskcards.v1";
const DISMISSED_KEY = "dsh.superagent.taskcards.dismissed.v1";
const CLIENT_URL = new URL("../lib/client.js", import.meta.url);
const CLIENT_SOURCE = readFileSync(CLIENT_URL, "utf8");
const EXPORT_ANCHOR = "\t\texports.apply = apply;";

// Execute the real browser bundle. The only instrumentation is an additional
// in-memory export of existing module-scope bindings; no implementation is sliced or copied.
assert.equal(CLIENT_SOURCE.split(EXPORT_ANCHOR).length, 2, "test export anchor is unique");
const INSTRUMENTED_SOURCE = CLIENT_SOURCE.replace(EXPORT_ANCHOR, `\t\texports.__syncGuardsTest = {
\t\t\tdefaultState, coerceState, mergeRemoteState, readStore, store, deleteCard,
\t\t\trestoreCard, addDeletedTombstones, removeDismissedMarks, readDismissedCardIds,
\t\t\treadDeletedTombstoneIds, filterDeletedCards, supersededRefsOf, isSupersededNotice,
\t\t\tseedLegacyNotices, collectNoticeEntries, env, Engine, DISMISSED_KEY,
\t\t};
\t\texports.apply = apply;`);

const plain = (value) => JSON.parse(JSON.stringify(value));

function makeStorage(raw, dismissed) {
  const data = new Map();
  const writes = [];
  if (raw !== undefined) data.set(STORAGE_KEY, JSON.stringify(raw));
  if (dismissed !== undefined) {
    data.set(DISMISSED_KEY, typeof dismissed === "string" ? dismissed : JSON.stringify(dismissed));
  }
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

function makeClient(raw, { dismissed } = {}) {
  const localStorage = makeStorage(raw, dismissed);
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
    // Engine tests exercise synchronous projection effects, never real timers.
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
  assert.ok(exports.__syncGuardsTest, "in-memory test exports installed");
  return { api: exports.__syncGuardsTest, storage: localStorage, reactRuntime, window };
}

/** Run Engine's data-projection effects (all recorded effects; layout-agnostic). */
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
      assert.ok(effects.length > 0, "Engine registered effects");
      for (const effect of effects) effect();
      return effects.length;
    },
  };
}

const card = (overrides = {}) => ({
  id: "card-1",
  title: "Card 1",
  prompt: "Card 1",
  status: "pending",
  order: 1,
  source: "panel-input",
  inSeqRun: false,
  immediate: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

const setDismissed = (h, value) => {
  h.storage.setItem(DISMISSED_KEY, typeof value === "string" ? value : JSON.stringify(value));
};

test("defaultState 的新记录默认 noticeSeedDone === false", () => {
  const h = makeClient();
  const fresh = h.api.defaultState();
  assert.strictEqual(fresh.noticeSeedDone, false);
  assert.equal(typeof fresh.noticeSeedDone, "boolean");
  // 全新 localStorage 载入的 store 同样未 seed
  assert.strictEqual(h.api.store.state.noticeSeedDone, false);
});

test("filterDeletedCards 从 deleted/done/archived/hiddenIds 隐藏 cards 并保留 archived", () => {
  const h = makeClient();
  setDismissed(h, {
    version: 1,
    done: { "done-card": 11, "done-only": 12 },
    deleted: { "deleted-card": 21, "deleted-only": 22 },
    unknown: { keep: true },
  });
  const archivedDup = card({ id: "archived-dup", title: "Archived original", status: "done" });
  const archivedInDeleted = card({ id: "deleted-only", title: "Archived in deleted bucket", status: "done" });
  const state = {
    ...h.api.defaultState(),
    cards: [
      card({ id: "deleted-card", title: "Deleted" }),
      card({ id: "done-card", title: "Done" }),
      card({ id: "archived-dup", title: "Stale live copy" }),
      card({ id: "normal-card", title: "Normal" }),
    ],
    archived: [archivedDup, archivedInDeleted],
  };

  const filtered = h.api.filterDeletedCards(state);
  assert.notStrictEqual(filtered, state);
  assert.deepEqual(plain(filtered.cards).map((c) => c.id), ["normal-card"]);
  // archived 原样保留（含与 deleted 桶同 id 的归档卡），且保持同一数组引用
  assert.strictEqual(filtered.archived, state.archived);
  assert.deepEqual(plain(filtered.archived).map((c) => c.id), ["archived-dup", "deleted-only"]);
  assert.equal(filtered.version, state.version);
  assert.strictEqual(filtered.noticeSeedDone, false);

  // hiddenIds 追加隐藏（忽略非字符串/空值）
  const withHidden = h.api.filterDeletedCards(state, ["normal-card", "", null, 42]);
  assert.deepEqual(plain(withHidden.cards), []);
  assert.strictEqual(withHidden.archived, state.archived);

  // 未命中任何隐藏 id 时返回原对象引用
  setDismissed(h, { version: 1, done: {}, deleted: {} });
  const clean = { ...h.api.defaultState(), cards: [card({ id: "normal-card" })], archived: [] };
  assert.strictEqual(h.api.filterDeletedCards(clean), clean);
  assert.strictEqual(h.api.filterDeletedCards(clean, ["not-present"]), clean);
});

test("filterDeletedCards 对坏 JSON / 非对象 dismissed 键当空集且不抛", () => {
  const h = makeClient();
  const state = { ...h.api.defaultState(), cards: [card({ id: "c1" })], archived: [] };
  for (const bad of ["{not-json", "[]", "null", "\"text\"", "42"]) {
    h.storage.setItem(DISMISSED_KEY, bad);
    assert.deepEqual([...h.api.readDismissedCardIds()], []);
    assert.doesNotThrow(() => h.api.filterDeletedCards(state));
    assert.strictEqual(h.api.filterDeletedCards(state), state);
  }
  // 结构损坏的桶同样按空集处理
  setDismissed(h, { version: 1, done: ["x"], deleted: "nope" });
  assert.deepEqual([...h.api.readDismissedCardIds()], []);
  assert.strictEqual(h.api.filterDeletedCards(state), state);
  // 缺失 dismissed 键
  h.storage.removeItem(DISMISSED_KEY);
  assert.equal(h.api.readDismissedCardIds().size, 0);
});

test("readStore 过滤同 id 已归档与 dismissed.done 的卡，archived 保留", () => {
  const archivedDup = card({ id: "archived-dup", title: "Archived original", status: "done" });
  const doneCard = card({ id: "done-card", title: "Dock done card", status: "done" });
  const raw = {
    cards: [
      card({ id: "archived-dup", title: "Stale live copy" }),
      card({ id: "done-card", title: "Stale done copy" }),
      card({ id: "live-card", title: "Live card" }),
    ],
    archived: [archivedDup, doneCard],
  };
  const h = makeClient(raw, {
    dismissed: { version: 1, done: { "done-card": 123 }, deleted: {} },
  });

  const loaded = h.api.readStore();
  assert.deepEqual(plain(loaded.cards).map((c) => c.id), ["live-card"]);
  assert.deepEqual(plain(loaded.archived).map((c) => c.id), ["archived-dup", "done-card"]);
  assert.deepEqual(plain(loaded.archived).map((c) => c.status), ["done", "done"]);
  // 模块载入时的 store.state 走同一 readStore 路径
  assert.deepEqual(plain(h.api.store.state.cards).map((c) => c.id), ["live-card"]);
  assert.deepEqual(plain(h.api.store.state.archived).map((c) => c.id), ["archived-dup", "done-card"]);
});

test("mergeRemoteState 过滤远端同 id 已归档/已 dismissed 的卡，archived 保留", () => {
  const h = makeClient();
  setDismissed(h, { version: 1, done: { "done-card": 1 }, deleted: { "deleted-card": 2 } });
  const archivedDone = card({ id: "archived-dup", title: "Archived", status: "done" });
  const local = {
    ...h.api.defaultState(),
    cards: [card({ id: "local-only", title: "Local only" }), card({ id: "live-card", title: "Local live" })],
    archived: [],
  };
  const remote = {
    ...h.api.defaultState(),
    cards: [
      card({ id: "archived-dup", title: "Remote stale archived dup" }),
      card({ id: "done-card", title: "Remote stale done" }),
      card({ id: "deleted-card", title: "Remote stale deleted" }),
      card({ id: "live-card", title: "Remote live" }),
    ],
    archived: [archivedDone],
  };

  const merged = h.api.mergeRemoteState(local, remote);
  assert.deepEqual(plain(merged.cards).map((c) => c.id), ["live-card"]);
  assert.equal(merged.cards[0].title, "Remote live");
  assert.deepEqual(plain(merged.archived).map((c) => c.id), ["archived-dup"]);
  assert.equal(merged.archived[0].status, "done");
  // 远端为准：本地独有卡不会并回来
  assert.equal(merged.cards.some((c) => c.id === "local-only"), false);

  // 没有 dismissed 键时，archived 同 id 的远端卡仍被剔除
  h.storage.removeItem(DISMISSED_KEY);
  const mergedNoDismissed = h.api.mergeRemoteState(local, remote);
  assert.deepEqual(
    plain(mergedNoDismissed.cards).map((c) => c.id).sort(),
    ["deleted-card", "done-card", "live-card"],
  );
  assert.deepEqual(plain(mergedNoDismissed.archived).map((c) => c.id), ["archived-dup"]);
});

test("addDeletedTombstones 仅追加缺失 id，保留已有时间戳与其它字段", () => {
  const h = makeClient();
  const before = {
    version: 1,
    done: { "done-a": 111, "done-b": 222 },
    deleted: { existing: 333 },
    extra: { nested: [1, 2] },
    note: "keep",
  };
  setDismissed(h, before);
  const writesBefore = h.storage.writes.length;
  h.api.addDeletedTombstones(["existing", "new-a", "new-b", "new-a", "", null, 42]);
  assert.equal(h.storage.writes.length, writesBefore + 1);

  const after = JSON.parse(h.storage.data.get(DISMISSED_KEY));
  assert.equal(after.version, 1);
  assert.deepEqual(after.done, before.done);
  assert.deepEqual(after.extra, before.extra);
  assert.equal(after.note, "keep");
  assert.equal(after.deleted.existing, 333);
  assert.deepEqual(Object.keys(after.deleted).sort(), ["existing", "new-a", "new-b"]);
  assert.ok(Number.isFinite(after.deleted["new-a"]));
  assert.ok(Number.isFinite(after.deleted["new-b"]));

  // 缺失 dismissed 键时初始化 version/done/deleted 结构
  const h2 = makeClient();
  h2.api.addDeletedTombstones("solo");
  const created = JSON.parse(h2.storage.data.get(DISMISSED_KEY));
  assert.equal(created.version, 1);
  assert.deepEqual(created.done, {});
  assert.deepEqual(Object.keys(created.deleted), ["solo"]);
  assert.ok(Number.isFinite(created.deleted.solo));
});

test("addDeletedTombstones 重复调用零写，坏 JSON 不覆盖且不抛", () => {
  const h = makeClient();
  setDismissed(h, { version: 1, done: { d: 1 }, deleted: { a: 2 } });
  h.api.addDeletedTombstones(["b"]);
  const snapshot = h.storage.data.get(DISMISSED_KEY);
  const writes = h.storage.writes.length;

  h.api.addDeletedTombstones(["a", "b"]);
  h.api.addDeletedTombstones([]);
  h.api.addDeletedTombstones(null);
  assert.equal(h.storage.writes.length, writes);
  assert.equal(h.storage.data.get(DISMISSED_KEY), snapshot);

  for (const bad of ["{oops", "[]", "null", "\"str\""]) {
    h.storage.setItem(DISMISSED_KEY, bad);
    const w = h.storage.writes.length;
    assert.doesNotThrow(() => h.api.addDeletedTombstones(["x"]));
    assert.equal(h.storage.data.get(DISMISSED_KEY), bad);
    assert.equal(h.storage.writes.length, w);
  }
});

test("readDeletedTombstoneIds 只读 deleted 桶，坏 JSON 当空集", () => {
  const h = makeClient();
  assert.equal(h.api.readDeletedTombstoneIds().size, 0);
  setDismissed(h, { version: 1, done: { "done-only": 1 }, deleted: { "deleted-only": 2 } });
  assert.deepEqual([...h.api.readDeletedTombstoneIds()], ["deleted-only"]);
  for (const bad of ["{bad", "[]", "null"]) {
    h.storage.setItem(DISMISSED_KEY, bad);
    assert.doesNotThrow(() => h.api.readDeletedTombstoneIds());
    assert.equal(h.api.readDeletedTombstoneIds().size, 0);
  }
});

test("deleteCard 对 notify 卡同时写入卡片 id 与 notice id 墓碑", () => {
  const h = makeClient();
  const noticeId = "63c35ccb-c8d3-4c84-8d9c-fa507d34d4e5";
  const notifyCard = card({
    id: "card-notify",
    title: "Notify card",
    source: "agent-notify",
    diffKey: "notify:" + noticeId,
  });
  const plainCard = card({ id: "card-plain", title: "Plain card" });
  h.api.store.replace({ ...h.api.defaultState(), cards: [notifyCard, plainCard], archived: [] });
  h.api.store.save();

  h.api.deleteCard("card-notify");
  const rec = JSON.parse(h.storage.data.get(DISMISSED_KEY));
  assert.equal(rec.version, 1);
  assert.ok(Object.hasOwn(rec.deleted, "card-notify"));
  assert.ok(Object.hasOwn(rec.deleted, noticeId));
  assert.equal(typeof rec.deleted["card-notify"], "number");
  assert.equal(typeof rec.deleted[noticeId], "number");
  assert.deepEqual(Object.keys(rec.deleted).sort(), ["card-notify", noticeId].sort());
  assert.deepEqual(plain(h.api.store.state.cards).map((c) => c.id), ["card-plain"]);
  const disk = JSON.parse(h.storage.data.get(STORAGE_KEY));
  assert.deepEqual(disk.cards.map((c) => c.id), ["card-plain"]);
});

test("deleteCard 对非 notify 卡只写卡片 id，并从 cards/archived 移除", () => {
  const h = makeClient();
  const noDiff = card({ id: "plain-no-diff", title: "No diffKey" });
  const normalDiff = card({ id: "plain-diff", title: "Normal diffKey", diffKey: "s1:some todo" });
  const archivedCard = card({ id: "archived-plain", title: "Archived plain", status: "done" });
  h.api.store.replace({ ...h.api.defaultState(), cards: [noDiff, normalDiff], archived: [archivedCard] });
  h.api.store.save();

  h.api.deleteCard("plain-no-diff");
  let rec = JSON.parse(h.storage.data.get(DISMISSED_KEY));
  assert.deepEqual(Object.keys(rec.deleted), ["plain-no-diff"]);

  h.api.deleteCard("plain-diff");
  rec = JSON.parse(h.storage.data.get(DISMISSED_KEY));
  assert.deepEqual(Object.keys(rec.deleted).sort(), ["plain-diff", "plain-no-diff"]);
  assert.equal(Object.hasOwn(rec.deleted, "s1:some todo"), false);

  h.api.deleteCard("archived-plain");
  rec = JSON.parse(h.storage.data.get(DISMISSED_KEY));
  assert.ok(Object.hasOwn(rec.deleted, "archived-plain"));
  assert.deepEqual(plain(h.api.store.state.cards), []);
  assert.deepEqual(plain(h.api.store.state.archived), []);
  const disk = JSON.parse(h.storage.data.get(STORAGE_KEY));
  assert.deepEqual(disk.cards, []);
  assert.deepEqual(disk.archived, []);
});

test("restoreCard 恢复 archived 卡并清除该 id 的 done/deleted 标记，其它条目保留", () => {
  const h = makeClient();
  const restoreId = "restore-me";
  const archivedCard = card({ id: restoreId, title: "Archived to restore", status: "done" });
  const otherArchived = card({ id: "stay-archived", title: "Stay archived", status: "done" });
  const liveCard = card({ id: "live-card", title: "Live" });
  h.api.store.replace({ ...h.api.defaultState(), cards: [liveCard], archived: [archivedCard, otherArchived] });
  h.api.store.save();
  setDismissed(h, {
    version: 1,
    done: { [restoreId]: 111, "stay-archived": 222, "other-done": 333 },
    deleted: { [restoreId]: 444, "other-deleted": 555 },
    extra: "keep",
  });

  h.api.restoreCard(restoreId);
  const restored = h.api.store.state.cards.find((c) => c.id === restoreId);
  assert.ok(restored, "restored card is back in cards");
  assert.equal(restored.status, "pending");
  assert.equal(h.api.store.state.archived.some((c) => c.id === restoreId), false);
  assert.deepEqual(plain(h.api.store.state.archived).map((c) => c.id), ["stay-archived"]);
  assert.ok(h.api.store.state.cards.some((c) => c.id === "live-card"));

  const rec = JSON.parse(h.storage.data.get(DISMISSED_KEY));
  assert.equal(Object.hasOwn(rec.done, restoreId), false);
  assert.equal(Object.hasOwn(rec.deleted, restoreId), false);
  assert.deepEqual(rec.done, { "stay-archived": 222, "other-done": 333 });
  assert.deepEqual(rec.deleted, { "other-deleted": 555 });
  assert.equal(rec.extra, "keep");
  assert.equal(rec.version, 1);

  // 恢复后 filterDeletedCards 不再隐藏它
  const filtered = h.api.filterDeletedCards(h.api.store.state);
  assert.ok(filtered.cards.some((c) => c.id === restoreId));
  const disk = JSON.parse(h.storage.data.get(STORAGE_KEY));
  assert.ok(disk.cards.some((c) => c.id === restoreId));
  assert.equal(disk.archived.some((c) => c.id === restoreId), false);
});

test("restoreCard 对不存在或未归档的 id 不改任何标记", () => {
  const h = makeClient();
  const liveCard = card({ id: "live-card", title: "Live" });
  h.api.store.replace({ ...h.api.defaultState(), cards: [liveCard], archived: [] });
  h.api.store.save();
  setDismissed(h, { version: 1, done: { ghost: 2, other: 1 }, deleted: { ghost: 3 } });
  const rawBefore = h.storage.data.get(DISMISSED_KEY);
  const dismissedWrites = () => h.storage.writes.filter((w) => w.key === DISMISSED_KEY).length;
  const writesBefore = dismissedWrites();

  h.api.restoreCard("ghost");
  h.api.restoreCard("live-card");
  assert.equal(h.storage.data.get(DISMISSED_KEY), rawBefore);
  assert.equal(dismissedWrites(), writesBefore);
  assert.deepEqual(plain(h.api.store.state.cards).map((c) => c.id), ["live-card"]);
  assert.deepEqual(plain(h.api.store.state.archived), []);
});

test("restoreCard 分别清理仅存在于 done 或 deleted 桶的标记", () => {
  for (const bucket of ["done", "deleted"]) {
    const h = makeClient();
    const id = "archived-" + bucket;
    h.api.store.replace({
      ...h.api.defaultState(),
      cards: [],
      archived: [card({ id, title: "Archived", status: "done" })],
    });
    h.api.store.save();
    setDismissed(h, {
      version: 1,
      done: bucket === "done" ? { [id]: 1, keep: 2 } : { keep: 2 },
      deleted: bucket === "deleted" ? { [id]: 3, other: 4 } : { other: 4 },
    });
    h.api.restoreCard(id);
    const rec = JSON.parse(h.storage.data.get(DISMISSED_KEY));
    assert.equal(Object.hasOwn(rec.done, id), false);
    assert.equal(Object.hasOwn(rec.deleted, id), false);
    assert.equal(rec.done.keep, 2);
    assert.equal(rec.deleted.other, 4);
    assert.ok(h.api.store.state.cards.some((c) => c.id === id));
    assert.equal(h.api.store.state.archived.some((c) => c.id === id), false);
  }
});

test("supersededRefsOf 抽取完整 uuid 与旧卡短 id", () => {
  const h = makeClient();
  const uuid = "63c35ccb-c8d3-4c84-8d9c-fa507d34d4e5";
  assert.deepEqual(
    plain(h.api.supersededRefsOf("本卡取代 " + uuid + "，口径以此卡为准")),
    [{ id: uuid, short: false }],
  );
  assert.deepEqual(
    plain(h.api.supersededRefsOf("取代旧卡 6094c365 的开工口径")),
    [{ id: "6094c365", short: true }],
  );
  // 同时含完整与短 id，且重复引用去重
  assert.deepEqual(
    plain(h.api.supersededRefsOf(
      "本卡取代 " + uuid + "；旧卡 6094c365 作废；再次取代 " + uuid,
    )),
    [{ id: uuid, short: false }, { id: "6094c365", short: true }],
  );
  // 短 id 前缀可命中 notify:6094c365-…
  assert.equal(h.api.isSupersededNotice(
    { content: "取代旧卡 6094c365 的开工口径" },
    [card({ id: "a", title: "a", status: "done", source: "agent-notify", diffKey: "notify:6094c365-1111-2222-3333-444444444444" })],
    new Set(),
  ), true);
});

test("supersededRefsOf 无取代字样/非 hex/间距过长均不匹配", () => {
  const h = makeClient();
  const uuid = "63c35ccb-c8d3-4c84-8d9c-fa507d34d4e5";
  assert.deepEqual(plain(h.api.supersededRefsOf("普通通知，没有关键词")), []);
  assert.deepEqual(plain(h.api.supersededRefsOf("旧卡 6094c365 的开工口径")), []);
  assert.deepEqual(plain(h.api.supersededRefsOf("本卡取代 " + uuid.toUpperCase() + "，口径以此卡为准")), []);
  assert.deepEqual(plain(h.api.supersededRefsOf("本卡取代 63c35ccb-c8d3-4c84-8d9c-fa507d34d4eg")), []);
  assert.deepEqual(plain(h.api.supersededRefsOf("本卡取代 63c35ccb-c8d3-4c84-8d9c-fa507d34d4e")), []);
  // 取代与 uuid 间距超过 16 个字符不匹配，16 个字符为边界仍匹配
  assert.deepEqual(plain(h.api.supersededRefsOf("本卡取代" + "x".repeat(17) + uuid)), []);
  assert.deepEqual(
    plain(h.api.supersededRefsOf("本卡取代" + "x".repeat(16) + uuid)),
    [{ id: uuid, short: false }],
  );
  // 短 id 非 hex / 长度不足 / 缺少空白
  assert.deepEqual(plain(h.api.supersededRefsOf("取代旧卡 6094c36z 的开工口径")), []);
  assert.deepEqual(plain(h.api.supersededRefsOf("取代旧卡 6094c36 的开工口径")), []);
  assert.deepEqual(plain(h.api.supersededRefsOf("取代旧卡6094c365 的开工口径")), []);
  assert.deepEqual(plain(h.api.supersededRefsOf(null)), []);
});

test("isSupersededNotice 命中 archived 的完整/短 id 与 deletedIds", () => {
  const h = makeClient();
  const fullId = "63c35ccb-c8d3-4c84-8d9c-fa507d34d4e5";
  const shortId = "6094c365";
  const fullNotice = { content: "本卡取代 " + fullId + "，口径以此卡为准" };
  const shortNotice = { content: "取代旧卡 " + shortId + " 的开工口径" };
  const archived = [
    card({ id: "arch-1", title: "Archived notice", status: "done", source: "agent-notify", diffKey: "notify:" + fullId }),
    card({ id: "arch-2", title: "Archived other", status: "done", source: "agent-notify", diffKey: "notify:" + shortId + "-1111-2222-3333-444444444444" }),
  ];

  assert.equal(h.api.isSupersededNotice(fullNotice, archived, new Set()), true);
  assert.equal(h.api.isSupersededNotice(shortNotice, archived, new Set()), true);
  assert.equal(h.api.isSupersededNotice(fullNotice, [archived[1]], new Set()), false);
  assert.equal(h.api.isSupersededNotice(shortNotice, [archived[0]], new Set()), false);
  assert.equal(h.api.isSupersededNotice(shortNotice, [card({ id: "exact", title: "exact", status: "done", source: "agent-notify", diffKey: "notify:" + shortId })], new Set()), true);

  // deletedIds 命中：完整 id 精确，短 id 前缀
  assert.equal(h.api.isSupersededNotice(fullNotice, [], new Set([fullId])), true);
  assert.equal(h.api.isSupersededNotice(shortNotice, [], new Set([shortId + "-aaaa-bbbb-cccc-dddddddddddd"])), true);
  // 完整 id 不能靠短前缀命中
  assert.equal(h.api.isSupersededNotice(fullNotice, [], new Set([shortId])), false);

  // 普通通知 / 无取代字样 → false，即便 archived/deleted 有卡
  assert.equal(h.api.isSupersededNotice({ content: "普通新通知" }, archived, new Set([fullId])), false);
  assert.equal(h.api.isSupersededNotice({ content: "旧卡 " + shortId + " 的开工口径" }, archived, new Set([fullId])), false);
  // 无命中 / 非 notify diffKey / 非法输入 → false
  assert.equal(h.api.isSupersededNotice({ content: "本卡取代 11111111-1111-1111-1111-111111111111" }, archived, new Set()), false);
  assert.equal(h.api.isSupersededNotice(fullNotice, [card({ id: "x", title: "x", status: "done", diffKey: fullId })], new Set()), false);
  assert.equal(h.api.isSupersededNotice(null, archived, new Set([fullId])), false);
  assert.equal(h.api.isSupersededNotice({ content: "本卡取代 " + fullId }, null, null), false);
});

test("store.save 调 schedulePush 一次，缺失或抛错不影响保存", () => {
  const h = makeClient();
  let calls = 0;
  h.window.__dshTaskcardsSyncRuntime = { sync: { schedulePush() { calls++; } } };
  h.api.store.replace({ ...h.api.defaultState(), cards: [card({ id: "saved-card" })] });
  assert.equal(h.api.store.save(), true);
  assert.equal(calls, 1);
  assert.equal(h.api.store.save(), true);
  assert.equal(calls, 2);
  const disk = JSON.parse(h.storage.data.get(STORAGE_KEY));
  assert.equal(disk.cards[0].id, "saved-card");
  assert.equal(disk.seqMode, false);

  // 无 runtime 对象
  delete h.window.__dshTaskcardsSyncRuntime;
  const writes = h.storage.writes.length;
  assert.equal(h.api.store.save(), true);
  assert.equal(h.storage.writes.length, writes + 1);

  // runtime 存在但无 sync / schedulePush 非函数
  h.window.__dshTaskcardsSyncRuntime = {};
  assert.equal(h.api.store.save(), true);
  h.window.__dshTaskcardsSyncRuntime = { sync: { schedulePush: "not a function" } };
  assert.equal(h.api.store.save(), true);

  // schedulePush 抛错：save 不抛且照常返回 true
  let attempts = 0;
  h.window.__dshTaskcardsSyncRuntime = { sync: { schedulePush() { attempts++; throw new Error("boom"); } } };
  const before = h.storage.writes.length;
  assert.doesNotThrow(() => h.api.store.save());
  assert.equal(h.api.store.save(), true);
  assert.equal(attempts, 2);
  assert.equal(h.storage.writes.length, before + 2);
});

test("Engine 通知 effect：archived 已有被取代卡时不建新卡，普通新通知照常建卡", () => {
  const oldNoticeId = "63c35ccb-c8d3-4c84-8d9c-fa507d34d4e5";
  const archivedNoticeCard = card({
    id: "archived-notify-card",
    title: "Old notice",
    prompt: "Old notice",
    status: "done",
    source: "agent-notify",
    diffKey: "notify:" + oldNoticeId,
  });
  const h = makeClient({
    cards: [],
    archived: [archivedNoticeCard],
    noticeSeen: [oldNoticeId],
    noticeSeedDone: true,
    autoCapture: false,
  });
  assert.equal(h.api.store.state.noticeSeedDone, true);
  const runner = makeEngineRunner(h);
  const targetRow = { title: "Target" };
  const sourceWith = (notices) => ({ title: "Source", projectionValues: { taskcards: { notices } } });

  const superseding = {
    id: "notice-superseding",
    target: "target",
    content: "本卡取代 " + oldNoticeId + "，口径以此卡为准",
  };
  runner.render({ source: sourceWith([superseding]), target: targetRow });
  assert.deepEqual(plain(h.api.store.state.cards), []);
  assert.deepEqual(plain(h.api.store.state.noticeSeen), [oldNoticeId, "notice-superseding"]);
  assert.deepEqual(plain(h.api.store.state.archived).map((c) => c.id), ["archived-notify-card"]);

  const fresh = { id: "notice-fresh", target: "target", content: "全新通知内容" };
  runner.render({ source: sourceWith([superseding, fresh]), target: targetRow });
  assert.equal(h.api.store.state.cards.length, 1);
  const created = h.api.store.state.cards[0];
  assert.equal(created.diffKey, "notify:notice-fresh");
  assert.equal(created.title, "全新通知内容");
  assert.equal(created.sessionId, "target");
  assert.equal(created.source, "agent-notify");
  assert.equal(h.api.store.state.cards.some((c) => c.diffKey === "notify:notice-superseding"), false);
  assert.deepEqual(plain(h.api.store.state.noticeSeen), [oldNoticeId, "notice-superseding", "notice-fresh"]);
  assert.deepEqual(plain(h.api.store.state.archived).map((c) => c.id), ["archived-notify-card"]);
});
