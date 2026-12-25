window.__ModuleLoader__.load({
	id: "dsh-ui-taskcards",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const react = require("react");
		const { jsx: __jsx, jsxs: __jsxs, Fragment } = require("react/jsx-runtime");
		// createElement-style wrappers: children land in props.
		// (the raw jsx/jsxs 3rd argument is the React KEY, not children)
		const h = (type, props, children) => __jsx(type, children === undefined ? props : Object.assign({}, props, { children }));
		const hs = (type, props, children) => __jsxs(type, children === undefined ? props : Object.assign({}, props, { children }));

		//#region constants
		const { useState, useEffect, useMemo, useRef, useCallback, useSyncExternalStore } = react;

		/** Locale namespace owned by this plugin. */
		const NS = "taskcards";
		/** Services this plugin's apply() touches (uiWorkspace accessed defensively). */
		const inject = ["slots", "locale", "sessions", "uiWorkspace"];

		const STORAGE_KEY = "dsh.taskcards.v1";
		/** 删除墓碑共享键：与 Dock 全屏/速览插件共用，格式 {version:1, done:{id:ts}, deleted:{id:ts}}。
		 *  本插件只向 deleted 桶追加缺失的完整卡片 id（只增不改）；其它字段原样保留。
		 *  读取/跨窗口合并时，把 deleted+done 桶 id 与本状态 archived 里的 id 一起作为 cards[] 的
		 *  隐藏集合（只过滤 cards 侧，archived 原样保留）。 */
		const DISMISSED_KEY = "dsh.superagent.taskcards.dismissed.v1";
		/** Right-sidebar tab type identity (registry id + kind). */
		const TAB_TYPE_ID = "dsh-ui-taskcards";
		const TAB_KIND = "taskcards";
		const CARDS_LIMIT = 500;
		const ARCHIVED_LIMIT = 1000;
		/** Bounded ring of session-notice ids already materialised as cards. Must hold
		 *  comfortably more than CARDS_LIMIT + ARCHIVED_LIMIT of history: a seen-id that
		 *  aged out of this window while the notice stayed in the host projection would
		 *  make the effect rebuild its card every pass (slice -> expire -> rebuild loop). */
		const NOTICE_SEEN_LIMIT = 5000;
		// 待办消费水位上限（与 noticeSeen 同量级）：记录「已消费过的待办身份」，单调追加、
		// 超限淘汰最旧。删除卡不会腾回水位——删了就是删了。
		const TODO_SEEN_LIMIT = 5000;
		const HISTORY_SHOW = 50;
		const HEARTBEAT_MS = 30_000;
		const HEARTBEAT_BURST = 3;
		const INTERACTION_RECOVERY_MS = 10_000;
		const PROMPT_TIMEOUT_MS = 60_000;
		/** Notice content ceiling, mirrored from the host taskcard_notify bound (20000).
		 *  Client-side projection slices to the same limit and marks the cut explicitly. */
		const MAX_NOTICE_CONTENT = 20000;
		const FUZZY_THRESHOLD = 0.8;
		/** Per-session todo baselines kept for diffing: every session syncs now, not just the
		 *  main-view one, so the cache must hold more than a handful. */
		const TODOS_CACHE_LIMIT = 64;

		const STATUSES = ["pending", "queued", "running", "done", "failed", "cancelled", "stale"];
		const TERMINAL = new Set(["done", "failed", "cancelled", "stale"]);
		const SOURCES = new Set(["agent-todo", "agent-notify", "composer-pinned", "panel-input", "import"]);
		//#endregion

		//#region utils
		function uuid() {
			try {
				if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
			} catch (_) { /* fall through */ }
			return "tc-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
		}

		function nowIso() {
			return new Date().toISOString();
		}

		function normText(s) {
			return String(s == null ? "" : s).toLowerCase().replace(/[\s\p{P}]+/gu, " ").trim();
		}

		/** 待办消费水位 key = 捕获卡 diffKey：`<sessionId>:<normText(content)>`。
		 *  notify 卡（"notify:<id>"）不属于待办采集，返回 ""。 */
		function todoSeenKeyOf(diffKey) {
			if (typeof diffKey !== "string" || !diffKey) return "";
			if (diffKey.startsWith("notify:")) return "";
			const sep = diffKey.indexOf(":");
			if (sep <= 0 || sep >= diffKey.length - 1) return "";
			return diffKey;
		}

		/** 原始卡片 → 待办消费 key（diffKey 优先；diffKey 丢失的采集卡按同一形状重建）。
		 *  panel-input 等没有待办身份 → ""（采集本来就不会重建它们）。 */
		function todoSeenKeyOfCard(card) {
			const c = asRecord(card);
			if (c == null) return "";
			const direct = todoSeenKeyOf(c.diffKey);
			if (direct) return direct;
			if (c.source !== "agent-todo") return "";
			if (typeof c.sessionId !== "string" || !c.sessionId) return "";
			const raw = typeof c.content === "string" && c.content
				? c.content
				: (typeof c.title === "string" && c.title ? c.title : (typeof c.prompt === "string" ? c.prompt : ""));
			const norm = normText(raw);
			return norm ? c.sessionId + ":" + norm : "";
		}

		/** 把待办消费 key 并入**记录**（去重、最新在后、上限 TODO_SEEN_LIMIT）；返回是否真的改了。
		 *  单调追加，不做删除——删除卡不会腾回水位（删了就是删了）。 */
		function appendTodoSeen(record, keys) {
			const r = asRecord(record);
			if (r == null) return false;
			const incoming = (Array.isArray(keys) ? keys : [keys]).filter((k) => typeof k === "string" && k !== "");
			if (incoming.length === 0) return false;
			const prev = Array.isArray(r.todoSeen) ? r.todoSeen.filter((x) => typeof x === "string") : [];
			const seen = new Set(prev);
			const next = prev.slice();
			for (const key of incoming) {
				if (seen.has(key)) continue;
				seen.add(key);
				next.push(key);
			}
			if (next.length === prev.length) return false;
			r.todoSeen = next.slice(-TODO_SEEN_LIMIT);
			return true;
		}

		/** 一次性全局迁移（从老版本升级上来的那一次）：把**当前所有会话**的待办 key 全部写入
		 *  消费水位 todoSeen，一张卡都不建，并落 `todoSeeded: true`。此后永远不再 seed——任何
		 *  会话（含新建会话）的新待办都走正常建卡路径。
		 *  触发条件只有一个：记录此前完全没有 todoSeen 字段（coerceState 归一成 todoSeeded=false）。
		 *  即使一条待办都没有也必须落标记——否则下一个新待办会被当成「首次」吞掉（功能倒退）。
		 *  返回 true = 本趟是迁移趟，调用方跳过本轮的建卡 / 状态同步。 */
		function seedLegacyTodos(todosBySession) {
			if (store.state.todoSeeded !== false) return false;
			const keys = [];
			if (todosBySession != null && typeof todosBySession.forEach === "function") {
				todosBySession.forEach((todos, sid) => {
					if (typeof sid !== "string" || !sid) return;
					const list = Array.isArray(todos) ? todos
						: todos && Array.isArray(todos.items) ? todos.items : [];
					for (const todo of list) {
						const norm = normText(todo && todo.content);
						if (norm) keys.push(sid + ":" + norm);
					}
				});
			}
			store.mutate((st) => {
				if (st.todoSeeded !== false) return st;
				const prev = Array.isArray(st.todoSeen) ? st.todoSeen.filter((x) => typeof x === "string") : [];
				const seen = new Set(prev);
				const merged = prev.slice();
				for (const key of keys) {
					if (seen.has(key)) continue;
					seen.add(key);
					merged.push(key);
				}
				return { ...st, todoSeen: merged.slice(-TODO_SEEN_LIMIT), todoSeeded: true };
			});
			return true;
		}

		function diceSimilar(a, b) {
			const x = normText(a);
			const y = normText(b);
			if (!x && !y) return 1;
			if (!x || !y) return 0;
			if (x === y) return 1;
			if (x.length < 2 || y.length < 2) return x === y ? 1 : 0;
			const grams = new Map();
			for (let i = 0; i < x.length - 1; i++) {
				const g = x.slice(i, i + 2);
				grams.set(g, (grams.get(g) || 0) + 1);
			}
			let hits = 0;
			for (let i = 0; i < y.length - 1; i++) {
				const g = y.slice(i, i + 2);
				const n = grams.get(g) || 0;
				if (n > 0) { grams.set(g, n - 1); hits++; }
			}
			return (2 * hits) / (x.length - 1 + y.length - 1);
		}

		function clamp(v, lo, hi) {
			return Math.min(hi, Math.max(lo, v));
		}

		function asRecord(v) {
			return v != null && typeof v === "object" && !Array.isArray(v) ? v : null;
		}

		function extractWorkspaces(state) {
			const rec = asRecord(state);
			const list = Array.isArray(state) ? state
				: rec != null && Array.isArray(rec.items) ? rec.items
					: rec != null && Array.isArray(rec.workspaces) ? rec.workspaces
						: rec != null && Array.isArray(rec.rows) ? rec.rows : [];
			const out = [];
			for (const row of list) {
				const r = asRecord(row);
				if (r == null || typeof r.workspaceId !== "string") continue;
				out.push({
					workspaceId: r.workspaceId,
					title: typeof r.title === "string" ? r.title : r.workspaceId,
					path: typeof r.path === "string" ? r.path : "",
					sessionIds: Array.isArray(r.sessionIds) ? r.sessionIds.filter((x) => typeof x === "string") : [],
				});
			}
			return out;
		}
		//#endregion

		//#region store
		function coerceCard(raw, i) {
			const r = asRecord(raw);
			if (r == null) return null;
			const title = typeof r.title === "string" ? r.title : "";
			if (!title.trim()) return null;
			const status = STATUSES.includes(r.status) ? r.status : "pending";
			const source = SOURCES.has(r.source) ? r.source : "import";
			const card = {
				id: typeof r.id === "string" && r.id ? r.id : uuid(),
				title,
				prompt: typeof r.prompt === "string" && r.prompt ? r.prompt : title,
				status,
				order: Number.isFinite(r.order) ? r.order : i + 1,
				source,
				inSeqRun: r.inSeqRun === undefined ? true : !!r.inSeqRun,
				immediate: !!r.immediate,
				createdAt: typeof r.createdAt === "string" ? r.createdAt : nowIso(),
				updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : nowIso(),
			};
			if (typeof r.sessionId === "string" && r.sessionId) card.sessionId = r.sessionId;
			if (typeof r.workspaceId === "string" && r.workspaceId) card.workspaceId = r.workspaceId;
			if (typeof r.diffKey === "string" && r.diffKey) card.diffKey = r.diffKey;
			// 建卡来源会话（谁建立的任务卡）：旧卡无此字段时保持缺省，渲染层按来源兜底
			if (typeof r.createdBy === "string" && r.createdBy) card.createdBy = r.createdBy;
			if (r.schedule != null && asRecord(r.schedule) != null && typeof r.schedule.at === "string") {
				card.schedule = { kind: "once", at: r.schedule.at };
			} else if (r.schedule === null) {
				card.schedule = null;
			}
			if (asRecord(r.lastDispatch) != null && typeof r.lastDispatch.requestId === "string") {
				const outcome = r.lastDispatch.outcome === "accepted" || r.lastDispatch.outcome === "error" || r.lastDispatch.outcome === "pending" ? r.lastDispatch.outcome : "pending";
				card.lastDispatch = { requestId: r.lastDispatch.requestId, at: typeof r.lastDispatch.at === "string" ? r.lastDispatch.at : nowIso(), outcome };
			}
			return card;
		}

		// Set when coercing stored state actually dropped or back-filled something (pruned
		// stale todo cards, folded noticeSeen, migrated todoSeen from existing cards): only
		// then does the mount persist the cleaned state, so an untouched store still performs
		// no write.
		let coercionDirty = false;

		function defaultState() {
			return {
				version: 1,
				cards: [],
				archived: [],
				seqMode: false,
				seqIsolatedSessions: false,
				// 会话 todos 自动转卡片默认关闭：多标签/历史遗留曾把别的会话 todo 自动建成卡，
				// 需要时由用户在面板头部手动开启；开启后仍只为本标签页会话建卡（ownSessionId）。
				autoCapture: false,
				badCards: 0,
				ui: { historyOpen: false, openAfterDispatch: false },
				noticeSeen: [],
				// 通知首轮 seed 完成标记：全新记录（无 localStorage/被清空的新 origin）也判为未 seed，
				// 首轮走 seedLegacyNotices 只把当前投影的通知 id 记入 noticeSeen、一张卡都不建（随后置
				// true；之后新到的通知才正常建卡），杜绝空源把投影里的全部历史通知批量建卡。
				// 旧记录在 coerceState 里同样按「缺 noticeSeen」判为未 seed。
				noticeSeedDone: false,
				// 待办消费水位（持久化）：已消费过的待办身份 = 捕获卡 diffKey<sessionId>:<normText>。
				// 捕获建卡前查它，命中即跳过——删除后不会被同一待办重算重建。
				todoSeen: [],
				// 一次性全局 seed 标记（记录顶层）：false = 从老版本升级上来、还没做过一次性迁移；
				// true = 已经迁移过（新记录也直接是 true：没有历史删除需要保护）。一旦为 true 永不再
				// seed——任何会话（含新建会话）的新待办都正常建卡。
				todoSeeded: true,
			};
		}

		function coerceState(raw) {
			const r = asRecord(raw);
			if (r == null) return defaultState();
			const st = defaultState();
			// 顺序执行开关不持久化：每次载入默认关闭，避免上次开启后长期自动派发
			st.seqMode = false;
			st.seqIsolatedSessions = !!r.seqIsolatedSessions;
			// 自动采集持久化，但仅严格的 true 才开启（旧存档缺字段 / 任意假值一律关闭）
			st.autoCapture = r.autoCapture === true;
			st.badCards = Number.isFinite(r.badCards) ? r.badCards : 0;
			// session-notice ids already materialised as cards (bounded; survives reload)
			st.noticeSeen = Array.isArray(r.noticeSeen) ? r.noticeSeen.filter((x) => typeof x === "string").slice(-NOTICE_SEEN_LIMIT) : [];
			// 通知 seed 标记（一次性、全局）：显式值优先（本版本每次写回都带它）；没有显式值时按
			// 「记录此前是否有 noticeSeen 字段」推断——从来没有 = 老记录，首轮只记 id 不建卡；
			// 已带 noticeSeen 的记录（v0.4.1 起）视为已完成，行为不变。
			st.noticeSeedDone = r.noticeSeedDone === true ? true
				: r.noticeSeedDone === false ? false
					: Array.isArray(r.noticeSeen);
			// 待办消费水位（bounded; survives reload）。旧记录没有该字段 → 空表，随后由下面
			// 「记录里已有的卡」迁移补齐；旧版本遗留的删除墓碑字段一律忽略（不读、不写、不迁移）。
			st.todoSeen = Array.isArray(r.todoSeen) ? r.todoSeen.filter((x) => typeof x === "string").slice(-TODO_SEEN_LIMIT) : [];
			// 一次性全局 seed 标记：显式值优先（本版本每次写回都带它）；没有显式值时按「记录此前
			// 是否带 todoSeen 字段」推断——老版本记录从来没有该字段 → 待迁移（false）；带 todoSeen
			// 的记录（v0.7.x 及其它端写入）视为已完成，行为不变。显式 false 压过 todoSeen 存在
			// （中间写手补水位时钉住 false，不能让它冒充「已迁移」）。
			// 会话级 seed 之类的旧字段不进归一结果：读取即丢弃，下次写回自然消失。
			st.todoSeeded = r.todoSeeded === true ? true
				: r.todoSeeded === false ? false
					: Array.isArray(r.todoSeen);
			const ui = asRecord(r.ui);
			if (ui != null) {
				st.ui.historyOpen = !!ui.historyOpen;
				st.ui.openAfterDispatch = !!ui.openAfterDispatch;
			}
			const rawCards = Array.isArray(r.cards) ? r.cards : [];
			const rawArchived = Array.isArray(r.archived) ? r.archived : [];
			const good = [];
			let bad = 0;
			rawCards.forEach((c, i) => { const x = coerceCard(c, i); if (x) good.push(x); else bad++; });
			const goodArch = [];
			rawArchived.forEach((c, i) => { const x = coerceCard(c, i); if (x) goodArch.push(x); else bad++; });
			st.cards = good.slice(0, CARDS_LIMIT);
			st.archived = goodArch.slice(-ARCHIVED_LIMIT);
			// 迁移 + 写前补齐：记录里已存在的卡（含归档）证明其待办已被消费——把 diffKey 折入
			// todoSeen，避免升级/刷新后首次捕获把历史卡按同一条待办重建成第二张。只补不删。
			{
				const seenSet = new Set(Array.isArray(st.todoSeen) ? st.todoSeen : []);
				const merged = Array.isArray(st.todoSeen) ? st.todoSeen.slice() : [];
				let added = 0;
				for (const coll of [st.cards, st.archived]) {
					for (const c of coll) {
						const key = todoSeenKeyOfCard(c);
						if (!key) continue;
						if (seenSet.has(key)) continue;
						seenSet.add(key);
						merged.push(key);
						added++;
					}
				}
				if (added > 0) {
					st.todoSeen = merged.slice(-TODO_SEEN_LIMIT);
					coercionDirty = true;
				}
			}
			// Upgrade hardening: every notify card already present (live or archived) proves
			// its notice id was materialised in an older store, even if its noticeSeen entry
			// aged out of the old 50-id window. Fold such ids back in so an upgrade needs no
			// manual DevTools cleanup and the projection effect cannot rebuild old cards.
			// Existing order is preserved; newly discovered ids append in live-then-archived
			// card order. When nothing is missing the array keeps its exact reference.
			{
				const seenSet = new Set(Array.isArray(st.noticeSeen) ? st.noticeSeen : []);
				const merged = Array.isArray(st.noticeSeen) ? st.noticeSeen.slice() : [];
				let added = 0;
				for (const coll of [st.cards, st.archived]) {
					for (const c of coll) {
						const dk = c && c.diffKey;
						if (typeof dk !== "string" || !dk.startsWith("notify:")) continue;
						const id = dk.slice("notify:".length);
						if (!id || seenSet.has(id)) continue;
						seenSet.add(id);
						merged.push(id);
						added++;
					}
				}
				if (added > 0) {
					st.noticeSeen = merged.slice(-NOTICE_SEEN_LIMIT);
					coercionDirty = true;
				}
			}
			// 删除是真实的：卡片从 cards[]/archived[] 移除即不再存在；共享 dismissed 键的 deleted/done
			// 桶 id 与 archived 已有的完整卡片 id 一起只在 readStore/readDiskState/跨窗口合并处过滤
			// cards[]——只剔 cards 侧副本（archived 是终态权威），不动 archived，也不在 coerceState 里重放。
			// With automatic todo collection off (the default), todo-derived cards are noise:
			// stale tabs may still write them back, so never keep them in the live list on load
			// or on a cross-window state replacement. Archived history is left untouched.
			if (st.autoCapture !== true && st.cards.some((c) => c.source === "agent-todo")) {
				st.cards = st.cards.filter((c) => c.source !== "agent-todo");
				coercionDirty = true;
			}
			// quarantine corrupt entries as visible cancelled shells (design §5)
			for (let k = 0; k < bad && k < 50; k++) {
				st.archived.push({
					id: uuid(),
					title: "(corrupt card #" + (k + 1) + ")",
					prompt: "(corrupt card)",
					status: "cancelled",
					order: 0,
					source: "import",
					inSeqRun: false,
					immediate: false,
					createdAt: nowIso(),
					updatedAt: nowIso(),
				});
			}
			st.badCards += bad;
			return st;
		}

		function readStore() {
			try {
				const raw = localStorage.getItem(STORAGE_KEY);
				if (!raw) return defaultState();
				return filterDeletedCards(coerceState(JSON.parse(raw)));
			} catch (_) {
				return defaultState();
			}
		}

		/** 写前重读：磁盘当前记录的 coerce 结果；不可用 / 空键 / 坏 JSON → null。 */
		function readDiskState() {
			try {
				const raw = localStorage.getItem(STORAGE_KEY);
				if (!raw) return null;
				return filterDeletedCards(coerceState(JSON.parse(raw)));
			} catch (_) {
				return null;
			}
		}

		/** 读取共享 dismissed 键里 deleted + done 两个桶的完整卡片 id 集合；缺失/坏值一律当空集。
		 *  done 桶：Dock 速览「完成」只写标记、未归档时，该 id 也不该在面板 cards 显示。 */
		function readDismissedCardIds() {
			const ids = new Set();
			try {
				const raw = localStorage.getItem(DISMISSED_KEY);
				if (raw == null) return ids;
				const rec = asRecord(JSON.parse(raw));
				if (rec == null) return ids;
				for (const bucketName of ["deleted", "done"]) {
					const bucket = asRecord(rec[bucketName]);
					if (bucket == null) continue;
					for (const id of Object.keys(bucket)) {
						if (typeof id === "string" && id) ids.add(id);
					}
				}
			} catch (_) { /* 共享 dismissed 键不可用：无隐藏 id 可过滤 */ }
			return ids;
		}

		/** 仅读取共享 dismissed 键 deleted 桶的 id 集合（替换通知去重判定用）；缺失/坏值当空集。 */
		function readDeletedTombstoneIds() {
			const ids = new Set();
			try {
				const raw = localStorage.getItem(DISMISSED_KEY);
				if (raw == null) return ids;
				const rec = asRecord(JSON.parse(raw));
				const deleted = rec != null ? asRecord(rec.deleted) : null;
				if (deleted == null) return ids;
				for (const id of Object.keys(deleted)) {
					if (typeof id === "string" && id) ids.add(id);
				}
			} catch (_) { /* 共享 dismissed 键不可用：无墓碑 id 可匹配 */ }
			return ids;
		}

		/** 删除墓碑写入（只增不改）：读-改-写共享键，仅向 deleted 桶追加缺失的 id。
		 *  共享键里其它字段（done 桶 / version / 未知字段）原样保留；任何异常吞掉，
		 *  墓碑写失败不得影响删卡本身。共享键损坏到无法安全读-改-写时不覆盖。 */
		function addDeletedTombstones(ids) {
			try {
				const list = (Array.isArray(ids) ? ids : [ids]).filter((id) => typeof id === "string" && id);
				if (list.length === 0) return;
				const raw = localStorage.getItem(DISMISSED_KEY);
				let rec = null;
				if (raw != null) {
					rec = asRecord(JSON.parse(raw));
					if (rec == null) return;
				}
				const prevDeleted = rec != null ? asRecord(rec.deleted) : null;
				const deleted = prevDeleted != null ? { ...prevDeleted } : {};
				let changed = false;
				for (const id of list) {
					if (Object.prototype.hasOwnProperty.call(deleted, id)) continue;
					deleted[id] = Date.now();
					changed = true;
				}
				if (!changed) return;
				const next = rec != null ? { ...rec, deleted } : { version: 1, done: {}, deleted };
				if (rec != null && next.version == null) next.version = 1;
				localStorage.setItem(DISMISSED_KEY, JSON.stringify(next));
			} catch (_) { /* 共享墓碑写失败吞错 */ }
		}

		/** 用户显式恢复（archived→cards）成功后，移除该 id 在共享 dismissed 键 done/deleted 桶里的
		 *  隐藏标记（只删该 id；key 里其它字段/其它桶/其它条目原样保留）。写失败或共享键损坏
		 *  一律吞错，不得影响恢复本身。 */
		function removeDismissedMarks(id) {
			try {
				if (typeof id !== "string" || !id) return;
				const raw = localStorage.getItem(DISMISSED_KEY);
				if (raw == null) return;
				const rec = asRecord(JSON.parse(raw));
				if (rec == null) return;
				const done = asRecord(rec.done);
				const deleted = asRecord(rec.deleted);
				const hasDone = done != null && Object.prototype.hasOwnProperty.call(done, id);
				const hasDeleted = deleted != null && Object.prototype.hasOwnProperty.call(deleted, id);
				if (!hasDone && !hasDeleted) return;
				const next = { ...rec };
				if (hasDone) {
					const nextDone = { ...done };
					delete nextDone[id];
					next.done = nextDone;
				}
				if (hasDeleted) {
					const nextDeleted = { ...deleted };
					delete nextDeleted[id];
					next.deleted = nextDeleted;
				}
				if (next.version == null) next.version = 1;
				localStorage.setItem(DISMISSED_KEY, JSON.stringify(next));
			} catch (_) { /* 共享 dismissed 键写失败吞错 */ }
		}

		/** 过滤 cards[] 的隐藏 id 集合 = dismissed.deleted + dismissed.done（完整 id），再并入
		 *  本状态 archived 里已有的完整卡片 id（archived 是终态权威：同一 id 若在 archived，cards
		 *  里的 pending 副本必须剔除，防止完成/归档后 pull 旧 record 让同 id 两头复活）。
		 *  只动 cards 侧；archived 本身原样保留，也绝不过滤 archived 里的 done 卡。
		 *  restoreCard 成功恢复时会清掉该 id 在 done/deleted 桶的隐藏标记（见 removeDismissedMarks），
		 *  且 archived 已无该 id；未命中任何隐藏 id 时返回原对象（保持引用与序列化结果不变）。 */
		function filterDeletedCards(state, hiddenIds) {
			const rec = asRecord(state);
			if (rec == null) return state;
			const ids = readDismissedCardIds();
			if (hiddenIds != null) {
				for (const id of hiddenIds) {
					if (typeof id === "string" && id) ids.add(id);
				}
			}
			const archived = Array.isArray(rec.archived) ? rec.archived : [];
			for (const c of archived) {
				if (c != null && typeof c.id === "string" && c.id) ids.add(c.id);
			}
			if (ids.size === 0) return state;
			const cards = Array.isArray(rec.cards) ? rec.cards : [];
			const kept = cards.filter((c) => !(c != null && typeof c.id === "string" && ids.has(c.id)));
			if (kept.length === cards.length) return state;
			return { ...state, cards: kept };
		}

		const store = {
			state: readStore(),
			listeners: new Set(),
			// 兼容旧字段：同步写盘后不再排程保存（保留字段只为读侧不抛错）。
			saveTimer: null,
			emit() {
				for (const fn of this.listeners) {
					try { fn(); } catch (_) { /* listener errors must not break the store */ }
				}
			},
			/** 读改写事务（修复「另一端用内存快照整份覆盖」）：先把磁盘当前值重新读成基线
			 *  （保留本窗口内存态开关：seqMode 不持久化、seqIsolatedSessions 跟随本地窗口），
			 *  再在基线上应用 fn，最后同步写回。任何一次写都基于刚落盘的记录。 */
			mutate(fn) {
				const current = this.state;
				const fresh = readDiskState();
				let base = current;
				if (fresh != null) {
					fresh.seqMode = current.seqMode === true;
					fresh.seqIsolatedSessions = current.seqIsolatedSessions === true;
					base = fresh;
				}
				const next = fn(base);
				if (next === base) return;
				this.state = next;
				this.save();
				this.emit();
			},
			/** 接收另一端写入的完整记录：只替换内存态、不回写（storage 事件不得触发乒乓写）。 */
			replace(next) {
				if (next == null || next === this.state) return;
				this.state = next;
				this.emit();
			},
			save() {
			try {
				// 存储层不保留 seqMode：写入时强制 false（开关仅在本次页面载入内有效）
				localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...this.state, seqMode: false }));
			} catch (_) {
				return false;
			}
			// 本地写入成功后通知可选同步层（Dock 的 taskcards sync 插件）安排推送：
			// 对端缺失/抛错一律忽略，不影响保存结果。
			try {
				const rt = typeof window !== "undefined" ? window.__dshTaskcardsSyncRuntime : null;
				const sync = rt && typeof rt === "object" ? rt.sync : null;
				if (sync && typeof sync.schedulePush === "function") sync.schedulePush();
			} catch (_) { /* 可选对端：缺失/抛错一律忽略 */ }
			return true;
			},
			subscribe(fn) {
				this.listeners.add(fn);
				return () => this.listeners.delete(fn);
			},
			getSnapshot() {
				return this.state;
			},
		};

		function sweepTerminal() {
			store.mutate((st) => {
				const terminal = st.cards.filter((c) => TERMINAL.has(c.status));
				if (terminal.length === 0) return st;
				const live = st.cards.filter((c) => !TERMINAL.has(c.status));
				const archived = [...st.archived, ...terminal].slice(-ARCHIVED_LIMIT);
				return { ...st, cards: live, archived };
			});
		}

		function useStore() {
			return useSyncExternalStore(
				useCallback((fn) => store.subscribe(fn), []),
				useCallback(() => store.getSnapshot(), []),
			);
		}
		//#endregion

		//#region card-ops
		function nextOrder(cards) {
			return cards.reduce((m, c) => Math.max(m, c.order), 0) + 1;
		}

		function addCard(partial) {
			let created = null;
			store.mutate((st) => {
				if (st.cards.length >= CARDS_LIMIT) return st;
				const base = {
					id: uuid(),
					title: partial.title,
					prompt: partial.prompt || partial.title,
					status: "pending",
					order: nextOrder(st.cards),
					source: partial.source || "panel-input",
					inSeqRun: partial.inSeqRun === undefined ? true : !!partial.inSeqRun,
					immediate: !!partial.immediate,
					createdAt: nowIso(),
					updatedAt: nowIso(),
				};
				if (partial.sessionId) base.sessionId = partial.sessionId;
				if (partial.workspaceId) base.workspaceId = partial.workspaceId;
				if (partial.diffKey) base.diffKey = partial.diffKey;
				// 建卡来源会话 id：仅接受非空字符串，缺省时省略（旧数据/取不到均兼容）
				if (typeof partial.createdBy === "string" && partial.createdBy) base.createdBy = partial.createdBy;
				if (partial.schedule) base.schedule = partial.schedule;
				created = base;
				// 新卡落册即证明它的待办身份已被消费：把 diffKey 追加进持久化水位（同一事务落盘），
				// 之后即使这张卡被删除，捕获也不会按同一条待办重建它。
				const next = { ...st, cards: [...st.cards, base] };
				const todoKey = todoSeenKeyOfCard(base);
				if (todoKey) {
					const prevSeen = Array.isArray(st.todoSeen) ? st.todoSeen : [];
					if (prevSeen.indexOf(todoKey) === -1) {
						next.todoSeen = [...prevSeen, todoKey].slice(-TODO_SEEN_LIMIT);
					}
				}
				return next;
			});
			sweepTerminal();
			return created;
		}

		function updateCard(id, patch) {
			store.mutate((st) => ({
				...st,
				cards: st.cards.map((c) => (c.id === id ? { ...c, ...patch, updatedAt: nowIso() } : c)),
			}));
			sweepTerminal();
		}

		function findCard(id) {
			return store.state.cards.find((c) => c.id === id) || store.state.archived.find((c) => c.id === id) || null;
		}

		function reorderCards(cardId, targetIndex) {
			store.mutate((st) => {
				const sorted = [...st.cards].sort((a, b) => a.order - b.order);
				const from = sorted.findIndex((c) => c.id === cardId);
				if (from < 0) return st;
				const to = clamp(targetIndex, 0, sorted.length - 1);
				if (from === to) return st;
				const moved = sorted.splice(from, 1)[0];
				sorted.splice(to, 0, moved);
				const cards = sorted.map((c, i) => (c.order !== i + 1 ? { ...c, order: i + 1, updatedAt: nowIso() } : c));
				return { ...st, cards };
			});
		}

		function nudgeOrder(cardId, delta) {
			const sorted = [...store.state.cards].sort((a, b) => a.order - b.order);
			const idx = sorted.findIndex((c) => c.id === cardId);
			if (idx < 0) return;
			reorderCards(cardId, idx + delta);
		}

		function restoreCard(id) {
			let didRestore = false;
			store.mutate((st) => {
				const card = st.archived.find((c) => c.id === id);
				if (!card || st.cards.length >= CARDS_LIMIT) return st;
				didRestore = true;
				const revived = { ...card, status: "pending", order: nextOrder(st.cards), updatedAt: nowIso() };
				delete revived.lastDispatch;
				return { ...st, cards: [...st.cards, revived], archived: st.archived.filter((c) => c.id !== id) };
			});
			// 恢复成功（显式用户意图）才清理该 id 的 done/deleted 隐藏标记；否则重载/合并会再次隐形。
			if (didRestore) removeDismissedMarks(id);
		}

		function purgeCard(id) {
			store.mutate((st) => ({ ...st, archived: st.archived.filter((c) => c.id !== id) }));
		}

		function deleteCard(id) {
			// 面板删卡同时落共享删除墓碑（只追加、失败吞掉），避免同步层 pull 旧记录时复活。
			// notify 卡除卡片 id 外，还把 diffKey 的 notice id 写进 deleted 桶：删掉的替换通知
			// 以后再次出现时，isSupersededNotice 能按 ref 命中 deleted 并跳过建卡。
			const card = findCard(id);
			const tombstones = [id];
			if (card && typeof card.diffKey === "string" && card.diffKey.startsWith("notify:")) {
				const noticeId = card.diffKey.slice("notify:".length);
				if (noticeId) tombstones.push(noticeId);
			}
			addDeletedTombstones(tombstones);
			store.mutate((st) => ({ ...st, cards: st.cards.filter((c) => c.id !== id), archived: st.archived.filter((c) => c.id !== id) }));
		}

		/** Delete a live card: drop it from both lists first (an earlier wake could
		 *  otherwise let an idle machine claim the card mid-deletion), then release any
		 *  sequencer machine mid-dispatch on it so the queue advances. Deleting never
		 *  interrupts an already-dispatched session. */
		function deleteCardFlow(cardId) {
			const c = findCard(cardId);
			// remove from the store FIRST: a wake issued before the deletion could let an
			// idle machine claim the very card being deleted (QC round-2 hardening)
			deleteCard(cardId);
			try { sequencer.removeCardRef(cardId); } catch (_) { /* best effort */ }
			pushToast("ok", c && (c.status === "queued" || c.status === "running") ? "toastDeletedLive" : "toastDeleted");
		}
		//#endregion

		//#region env
		const env = {
			ctx: null,
			sessionIds: new Set(),
			sessionTitles: new Map(),
			currentSessionId: null,
			/** sessionId -> cwd, captured from the sessions store; resolves workspaces for
			 *  sessions the workspace store does not list (sub-sessions, brand-new sessions). */
			sessionCwd: new Map(),
			workspaces: [],
			statusBySession: new Map(),
			queueLenBySession: new Map(),
			todosBySession: new Map(),
			/** sessionId -> todo signature already synced status-only (no-creation passes). */
			todosSyncedBySession: new Map(),
			batchSessions: new Map(),
			toasts: [],
			toastListeners: new Set(),
		};

		function pushToast(kind, textKey, detail) {
			const item = { id: uuid(), kind, textKey, detail: detail == null ? "" : String(detail) };
			env.toasts = [...env.toasts.slice(-4), item];
			for (const fn of env.toastListeners) {
				try { fn(); } catch (_) { /* ignore */ }
			}
			setTimeout(() => {
				env.toasts = env.toasts.filter((x) => x.id !== item.id);
				for (const fn of env.toastListeners) {
					try { fn(); } catch (_) { /* ignore */ }
				}
			}, 4200);
		}

		/** Resolve the uiWorkspace service: injected on this ctx, rootCtx fallback. */
		function uiWs() {
			if (env.ctx && env.ctx.uiWorkspace) return env.ctx.uiWorkspace;
			try {
				const rc = env.ctx && env.ctx.sessions && env.ctx.sessions.rootCtx;
				return rc && typeof rc.get === "function" ? rc.get("uiWorkspace") : null;
			} catch (_) {
				return null;
			}
		}

		/** Pick the session the main view currently shows. DSH 0.2.x root-scope
		 *  session stores carry no `current` key, so fall back to the row retained by
		 *  the main view ({"mainView":1} refcount marker). */
		function mainViewSessionOf(state) {
			if (state == null) return undefined;
			if (typeof state.current === "string" && state.current) return state.current;
			const byId = state.byId;
			if (byId == null || typeof byId !== "object") return undefined;
			for (const rowRaw of Object.values(byId)) {
				const row = rowRaw && typeof rowRaw === "object" ? rowRaw : null;
				if (row == null) continue;
				const rb = row.retainedBy && typeof row.retainedBy === "object" ? row.retainedBy : null;
				if (rb != null && Number(rb.mainView) > 0) return row.id;
			}
			return undefined;
		}

		/** Snapshot -> Map<sessionId, todos> for every session whose row carries a todos
		 *  projection. Cached per snapshot identity: handing back a fresh Map on every
		 *  selector call would make the Engine effect re-fire on every re-render. */
		const todosSnapCache = { snap: null, map: null };
		function todosBySessionOf(state) {
			if (state == null) return null;
			if (todosSnapCache.snap === state) return todosSnapCache.map;
			const map = new Map();
			const byId = asRecord(state.byId);
			if (byId != null) {
				for (const [sid, rowRaw] of Object.entries(byId)) {
					if (typeof sid !== "string" || !sid) continue;
					const row = asRecord(rowRaw);
					if (row == null) continue;
					const pv = asRecord(row.projectionValues);
					if (pv == null || pv.todos == null) continue;
					map.set(sid, pv.todos);
				}
			}
			todosSnapCache.snap = state;
			todosSnapCache.map = map;
			return map;
		}

		/** Resolve the workspace owning a session: the workspace store's sessionIds come
		 *  first; sessions it does not list (sub-sessions, brand-new sessions) fall back
		 *  to the session cwd matched against the workspace paths (longest match wins). */
		function workspaceOf(sessionId) {
			if (!sessionId) return null;
			for (const w of env.workspaces) {
				if (w.sessionIds.includes(sessionId)) return w.workspaceId;
			}
			const cwd = env.sessionCwd instanceof Map ? env.sessionCwd.get(sessionId) : undefined;
			if (typeof cwd !== "string" || !cwd) return null;
			let bestId = null;
			let bestLen = -1;
			for (const w of env.workspaces) {
				const raw = typeof w.path === "string" ? w.path : "";
				const root = raw.length > 1 && raw.endsWith("/") ? raw.replace(/\/+$/, "") : raw;
				if (!root) continue;
				if (cwd !== root && !cwd.startsWith(root + "/")) continue;
				if (root.length > bestLen) {
					bestId = w.workspaceId;
					bestLen = root.length;
				}
			}
			return bestId;
		}

		/** Coerce a runtime value into plain text (notice payloads are untrusted JSON). */
		function textOf(value) {
			return typeof value === "string" ? value : value == null ? "" : String(value);
		}

		/** Match one reference inside a given session-id scope, one layer at a time. Titles
		 *  normalise to textOf(title).trim().toLowerCase(). Every layer must leave exactly
		 *  ONE candidate: two or more hits make that layer ambiguous and the next, looser
		 *  layer is tried instead. Layers: T1 title equals want, T2 title starts with want,
		 *  T3 title contains want, T5 id starts with want, T6 id contains want. There is
		 *  deliberately NO "want contains title" layer: a short session title (the session
		 *  merely named after its workspace, e.g. "Centauri") would swallow a composite
		 *  "Centauri-主线" target and bind the card to that unrelated short-titled session.
		 *  Returns null when no layer pins down a single session. */
		function matchSessionRef(want, scopeIds) {
			if (!want || scopeIds == null || typeof scopeIds.has !== "function") return null;
			const lower = want.toLowerCase();
			// [id, normalised title] for the whole scope ("" when the row carries no title);
			// only live sessions count — callers' scopes are already subsets of env.sessionIds
			const scope = [];
			for (const sid of scopeIds) {
				if (!env.sessionIds.has(sid)) continue;
				scope.push([sid, textOf(env.sessionTitles.get(sid)).trim().toLowerCase()]);
			}
			const layers = [
				(e) => e[1] !== "" && e[1] === lower,          // T1 exact title
				(e) => e[1] !== "" && e[1].startsWith(lower),  // T2 title prefix
				(e) => e[1] !== "" && e[1].includes(lower),    // T3 title contains want
				(e) => e[0].startsWith(want),                  // T5 id prefix
				(e) => e[0].includes(want),                    // T6 id contains
			];
			for (const matches of layers) {
				let found = null;
				let hits = 0;
				for (const entry of scope) {
					if (!matches(entry)) continue;
					hits++;
					if (hits > 1) break;   // two or more candidates: ambiguous, degrade
					found = entry[0];
				}
				if (hits === 1) return found;
			}
			return null;
		}

		/** Session ids of one workspace that this window knows about (intersection with
		 *  env.sessionIds). Returns null when the workspace is unknown or holds no live
		 *  session, so callers fall straight through to the global scope. */
		function workspaceSessionSet(workspaceId) {
			if (!workspaceId) return null;
			const w = env.workspaces.find((x) => x.workspaceId === workspaceId);
			if (w == null) return null;
			const out = new Set();
			for (const sid of w.sessionIds) {
				if (env.sessionIds.has(sid)) out.add(sid);
			}
			return out.size > 0 ? out : null;
		}

		/** Separators a notice target may use between a workspace title and a session
		 *  reference ("工作区-会话"): hyphen, underscore, middle dot and whitespace. */
		const REF_SEPARATOR_RE = /[-_\u00b7\s]/;

		/** Strip the separators padding one half of a composite reference: "- Centauri-"
		 *  becomes "Centauri", which is what lets "Centauri - 主线" split cleanly. */
		function trimRefSeparators(text) {
			let a = 0;
			let b = text.length;
			while (a < b && REF_SEPARATOR_RE.test(text.charAt(a))) a++;
			while (b > a && REF_SEPARATOR_RE.test(text.charAt(b - 1))) b--;
			return text.slice(a, b);
		}

		/** Match a workspace by title text, one layer at a time: W1 exact title, W2 title
		 *  prefix, W3 title contains. Like matchSessionRef every layer must leave exactly
		 *  ONE workspace: two or more hits make that layer ambiguous and the next, looser
		 *  layer is tried instead. Returns the workspaceId, or null when no layer pins down
		 *  a single workspace. */
		function matchWorkspaceRef(want) {
			const lower = want.toLowerCase();
			if (!lower) return null;
			const rows = [];
			for (const w of env.workspaces) {
				const title = textOf(w.title).trim().toLowerCase();
				if (title !== "") rows.push([w.workspaceId, title]);
			}
			const layers = [
				(t) => t === lower,          // W1 exact title
				(t) => t.startsWith(lower),  // W2 title prefix
				(t) => t.includes(lower),    // W3 title contains want
			];
			for (const matches of layers) {
				let found = null;
				let hits = 0;
				for (const row of rows) {
					if (!matches(row[1])) continue;
					hits++;
					if (hits > 1) break;   // two or more candidates: ambiguous, degrade
					found = row[0];
				}
				if (hits === 1) return found;
			}
			return null;
		}

		/** Parse a composite "<workspace><separator><session>" reference into its two halves.
		 *  Notices from the host tool carry both halves when the target names a workspace
		 *  ("Centauri-主线"). A split point may only sit ON a separator (the cut excludes that
		 *  character and the halves are trimmed afterwards), never between two ordinary
		 *  characters: an arbitrary cut would let a one-character prefix match through the loose
		 *  W3 contains layer — "s" + "ession-7bb5" would invent a workspace hint for a plain
		 *  session id. Separator-aligned splits are tried longest prefix first, so a workspace
		 *  title that itself contains a separator ("权小赚DSH- Native") is never chopped in
		 *  the middle; padding separators are stripped and pure-separator splits skipped. A
		 *  prefix only counts as a workspace when it pins down exactly ONE existing workspace
		 *  title, which is what keeps a bare session id ("session-7bb5") on the regular path.
		 *  A reference that is itself a workspace name is NOT composite either: it names a
		 *  workspace, not a session, so a dangling separator ("Centauri-") never turns the
		 *  prefix into a session ref.
		 *  Returns null when the reference is not composite, and { workspaceId, suffix } —
		 *  the matched workspace plus the trimmed session half — otherwise. A caller that
		 *  only needs the workspace (the notice card hint) uses the id even when the session
		 *  half resolves to nothing. */
		function compositeWorkspaceOf(want) {
			const ref = textOf(want).trim().replace(/^#/, "").slice(0, 200);
			if (!ref || !REF_SEPARATOR_RE.test(ref)) return null;
			// composite needs a PROPER prefix: a reference that is itself a workspace name
			// (padding separators aside, also when it is only part of a longer workspace title)
			// names no session, so it stays on the regular path exactly like a separator-free
			// workspace title would — a safe null beats a card bound to a guessed session
			const bare = trimRefSeparators(ref);
			if (bare && matchWorkspaceRef(bare) != null) return null;
			for (let cut = ref.length - 1; cut > 0; cut--) {
				// only a separator may be cut away: any other index would slice a word in half
				// and let a stub prefix ("s" of "session-7bb5") hit the loose W3 contains layer
				if (!REF_SEPARATOR_RE.test(ref.charAt(cut))) continue;
				const wsPart = trimRefSeparators(ref.slice(0, cut));
				const suffix = trimRefSeparators(ref.slice(cut));
				if (!wsPart || !suffix) continue;   // separator-only split: keep shrinking
				const workspaceId = matchWorkspaceRef(wsPart);
				if (workspaceId == null) continue;
				return { workspaceId, suffix };
			}
			return null;
		}

		/** Resolve a composite "<workspace><separator><session>" reference (split rules live
		 *  in compositeWorkspaceOf).
		 *  Returns undefined when the reference is not composite (the caller keeps going
		 *  with the regular path), null when a workspace matched but its session did not,
		 *  and the session id otherwise. Once a workspace has matched, the session lookup
		 *  stays inside it: never fall back across workspaces, never retry the workspace
		 *  prefix as a session name — the caller materialises an unbound card instead of
		 *  guessing. */
		function resolveCompositeRef(want) {
			const hit = compositeWorkspaceOf(want);
			if (hit == null) return undefined;
			const scope = workspaceSessionSet(hit.workspaceId);
			return scope == null ? null : matchSessionRef(hit.suffix, scope);
		}

		/** Resolve a session reference from a notice. Composite "<workspace>-<session>"
		 *  targets are parsed first; then titles may repeat across workspaces, so the source
		 *  notice's own workspace wins; only on a miss does the global session list get
		 *  consulted. */
		function resolveSessionRef(ref, preferWorkspaceId) {
			const want = textOf(ref).trim().replace(/^#/, "").slice(0, 200);
			if (!want) return null;
			const composite = resolveCompositeRef(want);
			if (composite !== undefined) return composite;
			if (preferWorkspaceId) {
				const scope = workspaceSessionSet(preferWorkspaceId);
				if (scope != null) {
					const local = matchSessionRef(want, scope);
					if (local != null) return local;
				}
			}
			return matchSessionRef(want, env.sessionIds);
		}
		function workspaceTitle(workspaceId) {
			const w = env.workspaces.find((x) => x.workspaceId === workspaceId);
			return w ? { title: w.title, path: w.path } : null;
		}

		function sessionTitle(sessionId) {
			return env.sessionTitles.get(sessionId) || null;
		}

		function probeQueueLen(sessionId) {
			const n = env.queueLenBySession.get(sessionId);
			return typeof n === "number" ? n : undefined;
		}
		//#endregion

		//#region capture
		/** Bound a sessionId-keyed todo cache (oldest entry first out). */
		function trimTodoCache(cache) {
			while (cache.size > TODOS_CACHE_LIMIT) {
				const oldest = cache.keys().next().value;
				cache.delete(oldest);
			}
		}

		/** Todo status -> card status: a todo being worked on is `running` for its card. */
		function todoCardStatus(todo) {
			const s = todo && todo.status;
			return s === "completed" ? "done" : s === "in_progress" ? "running" : "pending";
		}

		/** Status-only card update used by the todo sync. Returns null when the card must be
		 *  left alone: terminal cards are archived history and are never rewritten, and a
		 *  dispatched card (queued/running) is never walked back down to pending. */
		function syncCardStatus(card, nextStatus, now) {
			if (!nextStatus) return null;
			if (TERMINAL.has(card.status)) return null;
			if (card.status === nextStatus) return null;
			if (nextStatus === "pending" && (card.status === "queued" || card.status === "running")) return null;
			return { ...card, status: nextStatus, updatedAt: now };
		}

		/** Sync one session's todos into cards.
		 *  options.create === false: status-only sync (never creates cards) — used for the
		 *  sessions the drawer is not showing. Such a pass leaves the creation baseline
		 *  untouched, so a later create pass still materialises that session's cards. */
		function captureTodos(sessionId, todos, options) {
			const opts = options || {};
			const mayCreate = opts.create !== false;
			const prevList = env.todosBySession.get(sessionId) || [];
			const todosArray = Array.isArray(todos) ? todos
				: todos && Array.isArray(todos.items) ? todos.items : [];
			const nextList = todosArray;
			const sigOf = (list) => list.map((t) => normText(t && t.content) + "\u0002" + ((t && t.status) || "")).join("\u0001");
			const sigNext = sigOf(nextList);
			// The creation baseline doubles as the "already processed" mark; a status-only pass
			// must not move it, so it keeps its own signature cache to stay idempotent.
			let markApplied;
			if (mayCreate) {
				if (prevList === nextList) return;
				if (sigOf(prevList) === sigNext) {
					env.todosBySession.set(sessionId, nextList);
					trimTodoCache(env.todosBySession);
					return;
				}
				markApplied = () => {
					env.todosBySession.set(sessionId, nextList);
					trimTodoCache(env.todosBySession);
				};
			} else {
				if (env.todosSyncedBySession.get(sessionId) === sigNext) return;
				markApplied = () => {
					env.todosSyncedBySession.set(sessionId, sigNext);
					trimTodoCache(env.todosSyncedBySession);
				};
			}

			const prevNorms = prevList.map((t) => normText(t && t.content));
			const nextNorms = nextList.map((t) => normText(t && t.content));

			const ws = workspaceOf(sessionId) || undefined;
			const keyOf = (norm) => sessionId + ":" + norm;

			const matchedPrev = new Set();
			const matchedNext = new Set();
			const statusUpdates = [];
			const additions = [];
			const removals = [];

			const lcs = Array.from({ length: prevNorms.length + 1 }, () => new Array(nextNorms.length + 1).fill(0));
			for (let i = prevNorms.length - 1; i >= 0; i--) {
				for (let j = nextNorms.length - 1; j >= 0; j--) {
					lcs[i][j] = prevNorms[i] && prevNorms[i] === nextNorms[j]
						? lcs[i + 1][j + 1] + 1
						: Math.max(lcs[i + 1][j], lcs[i][j + 1]);
				}
			}
			let i = 0;
			let j = 0;
			while (i < prevNorms.length && j < nextNorms.length) {
				if (prevNorms[i] && prevNorms[i] === nextNorms[j]) {
					matchedPrev.add(i);
					matchedNext.add(j);
					statusUpdates.push({ index: j, todo: nextList[j] });
					i++;
					j++;
				} else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
					i++;
				} else {
					j++;
				}
			}
			for (let x = 0; x < prevNorms.length; x++) if (!matchedPrev.has(x)) removals.push({ index: x, todo: prevList[x], norm: prevNorms[x] });
			for (let x = 0; x < nextNorms.length; x++) if (!matchedNext.has(x)) additions.push({ index: x, todo: nextList[x], norm: nextNorms[x] });

			const mergedAdditions = [];
			for (const add of additions) {
				let best = null;
				let bestScore = 0;
				for (const rem of removals) {
					if (rem.consumed) continue;
					const score = diceSimilar(rem.norm, add.norm);
					if (score > bestScore) { bestScore = score; best = rem; }
				}
				if (best != null && bestScore >= FUZZY_THRESHOLD) {
					best.consumed = true;
					add.rewordedFrom = best;
				}
				mergedAdditions.push(add);
			}

			store.mutate((st) => {
				let cards = st.cards;
				let changed = false;
				/** Apply a mapping; only a real change rewrites the store, so a sync pass that
				 *  changes nothing neither re-renders nor re-saves. */
				const touch = (fn) => {
					const next = fn(cards);
					if (next === cards) return;
					if (next.length === cards.length && next.every((c, i) => c === cards[i])) return;
					cards = next;
					changed = true;
				};
				// 持久化消费水位：已经消费过的待办身份（= 捕获卡 diffKey）永远不再建卡。
				// 建卡前查它（命中即跳过，不管卡还在不在）；本轮真正处理过的身份追加回水位。
				const prevSeen = Array.isArray(st.todoSeen) ? st.todoSeen.filter((x) => typeof x === "string") : [];
				const seenSet = new Set(prevSeen);
				const consumed = [];
				const consume = (key) => {
					if (!key || seenSet.has(key)) return;
					seenSet.add(key);
					consumed.push(key);
				};
				for (const m of statusUpdates) {
					const key = keyOf(normText(m.todo && m.todo.content));
					const nextStatus = todoCardStatus(m.todo);
					const now = nowIso();
					touch((cs) => cs.map((c) => {
						if (c.diffKey !== key) return c;
						return syncCardStatus(c, nextStatus, now) || c;
					}));
				}

				// Archived records participate in de-duplication: a completed todo swept into
				// st.archived must never be re-materialised as a live card after a page reload
				// leaves the env.todosBySession creation baseline empty.
				let archived = st.archived;
				let archivedChanged = false;
				for (const add of mergedAdditions) {
					const key = keyOf(add.norm);
					const content = add.todo && typeof add.todo.content === "string" ? add.todo.content : String(add.norm);
					if (!content.trim()) continue;
					if (add.rewordedFrom != null) {
						const oldKey = keyOf(add.rewordedFrom.norm);
						// archived predecessor: history is never renamed or revived
						consume(key);
						if (archived.some((c) => c.diffKey === oldKey)) continue;
						touch((cs) => cs.map((c) => (c.diffKey === oldKey ? { ...c, diffKey: key, title: content, prompt: content, updatedAt: nowIso() } : c)));
					} else if (archived.some((c) => c.diffKey === key)) {
						// same todo already archived (e.g. completed before the baseline was rebuilt):
						// neither re-create nor revive it
						consume(key);
						continue;
					} else if (cards.some((c) => c.diffKey === key)) {
						// the card already exists (e.g. env baseline empty after a page reload):
						// never create a duplicate, converge its status with the same rules instead
						consume(key);
						const nextStatus = todoCardStatus(add.todo);
						const now = nowIso();
						touch((cs) => cs.map((c) => {
							if (c.diffKey !== key) return c;
							return syncCardStatus(c, nextStatus, now) || c;
						}));
					} else {
						if (!mayCreate) continue;
						// 持久化水位命中：这条待办早已被消费过（卡可能已被用户删除）——绝不重算重建。
						// 这是「删了就是删了」的唯一正确性来源；内存基线 env.todosBySession 清空、
						// 64 会话缓存被挤出、页面刷新都不影响判定。
						if (seenSet.has(key)) continue;
						if (cards.length >= CARDS_LIMIT) continue;
						const now = nowIso();
						const card = {
							id: uuid(),
							title: content,
							prompt: content,
							status: todoCardStatus(add.todo),
							order: nextOrder(cards),
							source: "agent-todo",
							// 自动捕获的待办卡默认只进清单，不自动加入顺序执行队列（用户可在修改面板显式加入）
							inSeqRun: false,
							immediate: false,
							createdAt: now,
							updatedAt: now,
							diffKey: key,
						};
						if (sessionId) card.sessionId = sessionId;
						// 待办捕获卡（含 born-terminal 直接归档）由其所属会话建立
						if (sessionId) card.createdBy = sessionId;
						if (ws) card.workspaceId = ws;
						consume(key);
						if (TERMINAL.has(card.status)) {
							// born terminal (e.g. todo already completed on first capture): go
							// straight into archived history, same move sweepTerminal performs
							archived = [...archived, card].slice(-ARCHIVED_LIMIT);
							archivedChanged = true;
						} else {
							touch((cs) => [...cs, card]);
						}
					}
				}

				for (const rem of removals) {
					if (rem.consumed) continue;
					const key = keyOf(rem.norm);
					touch((cs) => cs.map((c) => (c.diffKey === key && !TERMINAL.has(c.status) ? { ...c, status: "stale", updatedAt: nowIso() } : c)));
				}

				// 本轮消费的身份追加回持久化水位；没有变化时不重写（关系引用保持）。
				if (!changed && !archivedChanged && consumed.length === 0) return st;
				const out = { ...st, cards };
				if (archivedChanged) out.archived = archived;
				if (consumed.length > 0) out.todoSeen = [...prevSeen, ...consumed].slice(-TODO_SEEN_LIMIT);
				return out;
			});
			markApplied();
			sweepTerminal();
		}
		//#endregion

		//#region dispatch
		function resolveTarget(card, opts) {
			const options = opts || {};
			if (card.sessionId && env.sessionIds.has(card.sessionId)) {
				const actualWs = workspaceOf(card.sessionId);
				const want = actualWs || undefined;
				if (card.workspaceId !== want) {
					updateCard(card.id, want ? { workspaceId: want } : { workspaceId: undefined });
					if (card.workspaceId && options.source !== "scheduler") pushToast("info", "toastWsHealed");
				}
				return { ok: true, sessionId: card.sessionId, reason: "session" };
			}
			if (!card.sessionId && card.workspaceId && env.workspaces.some((w) => w.workspaceId === card.workspaceId)) {
				const ws = card.workspaceId;
				// batch reuse is a sequencer-batch-only privilege (design §4.5); write back per card
				if (options.source === "sequencer" && !store.state.seqIsolatedSessions && env.batchSessions.has(ws)) {
					const sid = env.batchSessions.get(ws);
					updateCard(card.id, { sessionId: sid });
					return { ok: true, sessionId: sid, reason: "batch-reuse" };
				}
				return { ok: false, sessionId: null, reason: "create", workspaceId: ws };
			}
			if (card.sessionId && options.source !== "scheduler") pushToast("info", "toastSessionGone");
			return { ok: false, sessionId: null, reason: card.sessionId ? "session-dead" : card.workspaceId ? "workspace-dead" : "no-target" };
		}

		async function createSessionIn(workspaceId) {
			const sessions = env.ctx && env.ctx.sessions;
			if (!sessions || typeof sessions.create !== "function") return null;
			try {
				const value = await sessions.create({ workspaceId });
				// the service returns the session id string directly; tolerate wrapper shapes
				const sid = typeof value === "string" ? value
					: value && typeof value.sessionId === "string" ? value.sessionId
						: value && value.session && typeof value.session.id === "string" ? value.session.id
							: null;
				if (sid) {
					env.sessionIds.add(sid);
					if (!store.state.seqIsolatedSessions) env.batchSessions.set(workspaceId, sid);
				}
				return sid;
			} catch (e) {
				return null;
			}
		}

		async function dispatchRun(cardId, opts) {
			const options = opts || {};
			// v0.6.4 fix (dual-window double dispatch): automatic sources (scheduler / sequencer)
			// dispatch ONLY in the window that holds the lease. The write-ahead guard below is not
			// a cross-window CAS: two windows evaluating the same due card each see "no pending" in
			// their own snapshot and each write a pending marker with a DIFFERENT requestId, so the
			// server-side idempotency cannot dedupe them and the card is injected twice. Manual
			// 【执行】 is explicit user intent from any window, so it force-takes the lease
			// (best effort) and dispatches — a click is never blocked.
			const source = options.source || "manual";
			if (source !== "manual") {
				if (!env.isLeader() && !leader.acquire(false)) return { skipped: true, reason: "follower" };
			} else if (!env.isLeader()) {
				try { leader.acquire(true); } catch (_) { /* best-effort takeover */ }
			}
			const card = findCard(cardId);
			if (!card) return { skipped: true, reason: "gone" };
			if (TERMINAL.has(card.status)) return { skipped: true, reason: "terminal" };
			if (card.lastDispatch && card.lastDispatch.outcome === "pending") {
				// stale write-ahead recovery: page closed between write-ahead and settle
				const age = Date.now() - Date.parse(card.lastDispatch.at || 0);
				if (Number.isFinite(age) && age <= 2 * PROMPT_TIMEOUT_MS) {
					return { skipped: true, reason: "in-flight" };
				}
			}

			let target = resolveTarget(card, options);
			if (!target.ok && target.reason === "create") {
				const sid = await createSessionIn(target.workspaceId);
				if (sid) {
					updateCard(cardId, { sessionId: sid });
					target = { ok: true, sessionId: sid, reason: "created" };
				}
			}
			if (!target.ok) {
				if (options.source === "scheduler") {
					updateCard(cardId, { schedule: null, status: "failed" });
					pushToast("error", "toastScheduleDead");
				} else {
					pushToast("error", target.reason === "workspace-dead" ? "toastWorkspaceGone" : "toastNoWorkspace");
				}
				return { blocked: true, reason: target.reason };
			}
			const sessionId = target.sessionId;

			// write-ahead (§4.7 step 2) — reuse the original requestId on retries/catch-up
			// so the server can deduplicate (design §4.7, acceptance #9)
			const reuseId = card.lastDispatch && card.lastDispatch.outcome !== "accepted" && typeof card.lastDispatch.requestId === "string"
				? card.lastDispatch.requestId
				: null;
			updateCard(cardId, {
				lastDispatch: { requestId: reuseId || uuid(), at: nowIso(), outcome: "pending" },
			});
			const fresh = findCard(cardId);
			const requestId = fresh && fresh.lastDispatch ? fresh.lastDispatch.requestId : uuid();

			// Real dispatch face: the sessions service exposes session objects with
			// prompt(content, mode, signal, requestId) through its manager (verified live)
			const sessions = env.ctx && env.ctx.sessions;
			const mgr = sessions && sessions.manager;
			if (!mgr || typeof mgr.get !== "function") {
				updateCard(cardId, { lastDispatch: { requestId, at: nowIso(), outcome: "error" } });
				pushToast("error", "toastNoService");
				return { error: true, reason: "service" };
			}
			let sessionObj = null;
			try {
				sessionObj = mgr.get(sessionId);
			} catch (_) {
				sessionObj = null;
			}
			if (!sessionObj || typeof sessionObj.prompt !== "function") {
				updateCard(cardId, { lastDispatch: { requestId, at: nowIso(), outcome: "error" } });
				pushToast("error", "toastNoService");
				return { error: true, reason: "session-object" };
			}

			try {
				const content = [{ type: "text", text: card.prompt || card.title }];
				const admitted = await Promise.race([
					sessionObj.prompt(content, "queue", undefined, requestId),
					new Promise((_, reject) => {
						setTimeout(() => { reject(new Error("prompt admission timeout")); }, PROMPT_TIMEOUT_MS);
					}),
				]);
				if (admitted && admitted.ok === false) {
					const err = admitted.error || {};
					throw new Error(err.code ? (err.code + ": " + (err.message || "")) : "prompt rejected");
				}
				const patch = { status: "queued", lastDispatch: { requestId, at: nowIso(), outcome: "accepted" } };
				if (card.schedule) patch.schedule = null;
				updateCard(cardId, patch);
				try { watcher.tick(); } catch (_) { /* best effort */ }
				if (store.state.ui.openAfterDispatch) {
					const uiw = uiWs();
					if (uiw && typeof uiw.openSession === "function") {
						try { uiw.openSession(sessionId); } catch (_) { /* best effort */ }
					}
				}
				return { ok: true, sessionId, requestId };
			} catch (e) {
				updateCard(cardId, { status: "pending", lastDispatch: { requestId, at: nowIso(), outcome: "error" } });
				pushToast("error", "toastDispatchFailed", e && e.message ? e.message : "");
				return { error: true, reason: "prompt" };
			}
		}
		//#endregion

		//#region scheduler
		const scheduler = {
			timer: null,
			ticking: false,
			start() {
				if (this.timer != null) return;
				this.timer = setInterval(() => { this.tick(); }, HEARTBEAT_MS);
				this.tick();
			},
			stop() {
				if (this.timer != null) {
					clearInterval(this.timer);
					this.timer = null;
				}
			},
			async tick() {
				if (this.ticking) return;
				this.ticking = true;
				try {
					watcher.tick();
					await this.scan();
				} finally {
					this.ticking = false;
				}
			},
			async scan() {
				const now = Date.now();
				const due = store.state.cards.filter((c) => {
					if (c.status !== "pending") return false;
					if (!c.schedule || c.schedule.kind !== "once") return false;
					if (c.lastDispatch && c.lastDispatch.outcome === "pending") return false;
					const at = Date.parse(c.schedule.at);
					return Number.isFinite(at) && at <= now;
				}).sort((a, b) => Date.parse(a.schedule.at) - Date.parse(b.schedule.at));

				let fired = 0;
				for (const card of due) {
					if (fired >= HEARTBEAT_BURST) break;
					fired++;
					if (store.state.seqMode && card.inSeqRun) {
						// hand over to the sequencer via its pump (design §4.4): claim by queued
						// status, then the pump resolves target + dispatches exactly once
						updateCard(card.id, { status: "queued" });
						sequencer.handover.push(card.id);
						sequencer.wake();
					} else {
						await dispatchRun(card.id, { source: "scheduler" });
					}
				}
			},
		};
		//#endregion

		//#region sequencer
		function newMachine(sessionId) {
			return {
				sessionId,
				state: "idle",
				cardId: null,
				interactionTimer: null,
				idleTimer: null,
				graceUntil: 0,
				lastRunning: false,
				idleSince: 0,
				failStreak: 0,
				skipped: new Set(),
			};
		}

		const sequencer = {
			machines: new Map(),
			running: false,
			handover: [],
			pumping: false,
			setEnabled(on) {
				if (on) {
					// v0.6.4: the window that turns sequential mode ON takes the writer lease so
					// queued->running->done persistence and dispatch stay in one window.
					try { leader.acquire(true); } catch (_) { /* lease is best-effort */ }
				}
				this.running = on;
				store.mutate((st) => ({ ...st, seqMode: on }));
				if (!on) {
					for (const m of this.machines.values()) this.stopMachine(m);
					env.batchSessions.clear();
					this.handover = [];
				} else {
					this.wake();
					// wake may predate the lease-takeover callback during bootstrap; tick the
					// watcher too so in-flight cards are re-evaluated under the new writer.
					try { watcher.tick(); } catch (_) { /* best effort */ }
				}
			},
			stopMachine(m) {
				if (m.interactionTimer != null) {
					clearTimeout(m.interactionTimer);
					m.interactionTimer = null;
				}
				if (m.idleTimer != null) {
					clearTimeout(m.idleTimer);
					m.idleTimer = null;
				}
				m.state = "stopped";
				m.cardId = null;
				m.graceUntil = 0;
				m.skipped = new Set();
			},
			/** A card was deleted: release any machine mid-flight on it and resume the queue. */
			removeCardRef(cardId) {
				for (const m of this.machines.values()) {
					if (m.cardId === cardId) this.stopMachine(m);
				}
				if (this.running) this.wake();
			},
			/** Cross-window storage replacement: stop all in-flight machines without writing the store. */
			/** 跨窗口存储替换：立即停止所有在途状态机，但不写回 store（避免触发存储事件回环）。 */
			halt() {
				this.running = false;
				for (const m of this.machines.values()) this.stopMachine(m);
				this.machines.clear();
				env.batchSessions.clear();
				this.handover = [];
				this.pumping = false;
			},
			cardsFor(m) {
				const cards = store.state.cards;
				return cards.filter((c) => {
					if (c.status !== "pending" || !c.inSeqRun) return false;
					if (m.skipped && m.skipped.has(c.id)) return false;
					if (c.sessionId) return c.sessionId === m.sessionId;
					if (c.workspaceId && env.batchSessions.get(c.workspaceId) === m.sessionId) return true;
					return false;
				}).sort((a, b) => a.order - b.order);
			},
			async advance(m) {
				if (!this.running) return;
				const queue = this.cardsFor(m);
				if (queue.length === 0) {
					m.state = "idle";
					m.cardId = null;
					m.skipped = new Set();
					// batch ends for this machine: drop batch mappings pointing at this session
					// (the map is keyed by workspaceId — delete by value, not by key)
					let anyLeft = false;
					for (const c of store.state.cards) {
						if (c.status === "pending" && c.inSeqRun && !c.sessionId && c.workspaceId && env.batchSessions.get(c.workspaceId) === m.sessionId) anyLeft = true;
					}
					if (!anyLeft) {
						for (const [wsKey, sidVal] of Array.from(env.batchSessions.entries())) {
							if (sidVal === m.sessionId) env.batchSessions.delete(wsKey);
						}
					}
					return;
				}
				const card = queue[0];
				m.cardId = card.id;
				m.state = "dispatching";
				const r = await dispatchRun(card.id, { source: "sequencer" });
				if (!this.running) return;
				if (r && (r.skipped || r.blocked || r.error)) {
					if (m.skipped) m.skipped.add(card.id);
					if (r.blocked) {
						m.failStreak = (m.failStreak || 0) + 1;
						if (m.failStreak >= 3) {
							this.stopMachine(m);
							pushToast("error", "toastSeqStopped");
							return;
						}
					}
					m.state = "idle";
					m.cardId = null;
					const rest = this.cardsFor(m);
					if (rest.length > 0) {
						await this.advance(m);
					} else {
						m.skipped = new Set();
					}
					return;
				}
				if (r && r.ok) {
					m.failStreak = 0;
					m.state = "waiting-running";
				}
			},
			/** Scheduler handover pump (design §4.4): dispatch queued handover cards. */
			async pump() {
				if (this.pumping) return;
				this.pumping = true;
				try {
					while (this.handover.length > 0) {
						const id = this.handover.shift();
						const card = findCard(id);
						if (!card || card.status !== "queued") continue;
						const r = await dispatchRun(id, { source: "sequencer" });
						if (r && r.blocked) {
							// mirror the scheduler expiry closure so the card cannot stick in queued
							updateCard(id, { schedule: null, status: "failed" });
							pushToast("error", "toastScheduleDead");
						}
					}
				} finally {
					this.pumping = false;
				}
			},
			wake() {
				if (!store.state.seqMode) return;
				this.running = true;
				if (this.handover.length > 0) this.pump();
				const wanted = new Set();
				for (const c of store.state.cards) {
					if (c.status !== "pending" || !c.inSeqRun) continue;
					if (c.sessionId && env.sessionIds.has(c.sessionId)) wanted.add(c.sessionId);
				}
				// refresh recovery (design §4.6 last row): adopt in-flight cards, no re-dispatch
				for (const c of store.state.cards) {
					if ((c.status === "queued" || c.status === "running") && c.sessionId
						&& c.lastDispatch && c.lastDispatch.outcome === "accepted") {
						wanted.add(c.sessionId);
					}
				}
				for (const sid of wanted) {
					if (!this.machines.has(sid)) this.machines.set(sid, newMachine(sid));
					const m = this.machines.get(sid);
					if (m.state === "idle" || m.state === "stopped") {
						const adopted = store.state.cards.find((c) => (c.status === "queued" || c.status === "running")
							&& c.sessionId === sid && c.lastDispatch && c.lastDispatch.outcome === "accepted");
						if (adopted) {
							m.state = "waiting-running";
							m.cardId = adopted.id;
							m.skipped = new Set();
						} else {
							m.skipped = new Set();
							this.advance(m);
						}
					}
				}
				for (const [sid, m] of this.machines) {
					if (!wanted.has(sid)) this.stopMachine(m);
				}
			},
			onStatus(sessionId, status) {
				const m = this.machines.get(sessionId);
				if (!m || !this.running) return;
				try {
					this.step(m, status);
				} catch (_) {
					// one machine's error must not starve the others in feedAll
				}
			},
			step(m, status) {
				const sessionId = m.sessionId;
				const running = !!(status && status.running);
				const interaction = status && status.pendingInteraction ? status.pendingInteraction : null;
				const runningEdge = running && !m.lastRunning;
				m.lastRunning = running;

				if (interaction && (m.state === "waiting-running" || m.state === "dispatching")) {
					this.clearTimers(m);
					m.state = "waiting-interaction";
					return;
				}

				if (m.state === "waiting-interaction" && !interaction) {
					m.state = "waiting-running";
					m.graceUntil = Date.now() + INTERACTION_RECOVERY_MS;
					const armedCardId = m.cardId;
					m.interactionTimer = setTimeout(() => {
						m.interactionTimer = null;
						m.graceUntil = 0;
						if (m.state !== "waiting-running" || m.cardId !== armedCardId) return;
						this.finishCard(m);
					}, INTERACTION_RECOVERY_MS);
					return;
				}

				if (m.state === "waiting-running") {
					if (runningEdge) {
						this.clearTimers(m);
						m.graceUntil = 0;
						if (m.cardId) {
							const cur = findCard(m.cardId);
							if (cur && cur.status === "queued") updateCard(m.cardId, { status: "running" });
						}
						return;
					}
					if (!running) {
						const inGrace = m.graceUntil > 0 && Date.now() < m.graceUntil;
						if (inGrace) return;
						const qlen = probeQueueLen(sessionId);
						if (qlen === undefined) {
							if (!m.idleSince) {
								m.idleSince = Date.now();
								const armedCardId = m.cardId;
								m.idleTimer = setTimeout(() => {
									m.idleTimer = null;
									if (m.state !== "waiting-running" || m.cardId !== armedCardId) return;
									if (probeQueueLen(sessionId) !== undefined) return;
									m.idleSince = 0;
									this.finishCard(m);
								}, 3050);
							}
						} else {
							m.idleSince = 0;
							if (m.idleTimer != null) { clearTimeout(m.idleTimer); m.idleTimer = null; }
							if (qlen === 0) this.finishCard(m);
						}
					} else {
						m.idleSince = 0;
					}
				}
			},
			clearTimers(m) {
				if (m.interactionTimer != null) { clearTimeout(m.interactionTimer); m.interactionTimer = null; }
				if (m.idleTimer != null) { clearTimeout(m.idleTimer); m.idleTimer = null; }
			},
			async finishCard(m) {
				this.clearTimers(m);
				m.graceUntil = 0;
				if (m.cardId) {
					const card = findCard(m.cardId);
					if (card && card.status !== "done") updateCard(m.cardId, { status: "done" });
				}
				m.cardId = null;
				m.state = "idle";
				await this.advance(m);
			},
			feedAll(statusBySession) {
				for (const [sid, status] of statusBySession) this.onStatus(sid, status);
			},
		};
		//#endregion


		//#region turn-watch (manual dispatch completion)
		const WATCH_MIN_AGE_MS = 2000;
		const WATCH_FAST_TURN_MS = 15000;
		const WATCH_IDLE_GRACE_MS = 3000;
		const WATCH_GONE_MS = 45000;
		//#region dual-window
		// Two browser windows share one localStorage but each runs its own watcher and
		// sequencer. Without coordination, window B's stale snapshot overwrites window A's
		// fresh `running` (no blink, status regression) and both may race a premature
		// `done`. A lightweight localStorage lease makes exactly one window the writer;
		// followers still derive the displayed status from the live session snapshot.
		// v0.6.4 fix: automatic dispatch (scheduler / sequencer) is lease-gated again —
		// write-ahead is not a cross-window CAS, so two windows could both inject the same
		// due card (see dispatchRun). Manual 【执行】 still dispatches from any window and
		// takes the lease over. The lease also coordinates state persistence
		// (queued->running->done) and done decisions.
		// TTL is 60s (heartbeat stays 2s): a backgrounded tab timer is throttled to
		// >=1min by browsers, so the old 5s TTL expired under throttling and handed the
		// lease over mid-run. Normal close still hands over instantly via pagehide release;
		// only a crashed tab delays takeover by up to 60s.
		const LEADER_KEY = STORAGE_KEY + ".leader";
		const LEADER_TTL_MS = 60_000;
		const LEADER_BEAT_MS = 2000;
		const leader = {
			id: (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : String(Math.random())),
			isLeader: false,
			timer: null,
			acquire(force) {
				try {
					const raw = localStorage.getItem(LEADER_KEY);
					let cur = null;
					if (raw) { try { cur = JSON.parse(raw); } catch (_) { cur = null; } }
					const now = Date.now();
					const stale = cur == null || typeof cur !== "object" || typeof cur.at !== "number" || now - cur.at > LEADER_TTL_MS;
					if (stale || force === true || cur.id === this.id) {
						const wasLeader = this.isLeader === true;
						localStorage.setItem(LEADER_KEY, JSON.stringify({ id: this.id, at: now }));
						this.isLeader = true;
						// v0.6.4: on promotion (follower -> leader, including a force takeover)
						// resume progress immediately, so queued/handover cards and watcher
						// candidates move without waiting for the next 2s heartbeat. Defensive
						// refs only: this runs from the 2s heartbeat where sequencer/watcher are
						// already initialized; never throw on an unexpected call order.
						if (!wasLeader) {
							try {
								if (typeof sequencer !== "undefined" && sequencer && typeof sequencer.wake === "function") sequencer.wake();
								if (typeof watcher !== "undefined" && watcher && typeof watcher.tick === "function") watcher.tick();
							} catch (_) { /* bootstrap ordering: next heartbeat resumes */ }
						}
						return true;
					}
					this.isLeader = false;
					return false;
				} catch (_) {
					this.isLeader = false;
					return false;
				}
			},
			start() {
				if (this.timer != null) return;
				this.acquire(false);
				this.timer = setInterval(() => { this.acquire(false); }, LEADER_BEAT_MS);
				try {
					window.addEventListener("pagehide", () => this.release());
				} catch (_) { /* ignore */ }
			},
			stop() {
				if (this.timer != null) { clearInterval(this.timer); this.timer = null; }
				this.release();
			},
			release() {
				try {
					const raw = localStorage.getItem(LEADER_KEY);
					const cur = raw ? JSON.parse(raw) : null;
					if (cur && cur.id === this.id) localStorage.removeItem(LEADER_KEY);
				} catch (_) { /* ignore */ }
				this.isLeader = false;
			},
		};
		env.isLeader = () => leader.isLeader === true;

		/** Display-only status: a dispatching card whose target session is running blinks
		 *  in EVERY window, even when this window has not persisted `running` yet. */
		function effectiveStatusOf(card, statusBySession) {
			const base = card && card.status;
			if (base !== "queued" && base !== "running") return base;
			let st = null;
			if (statusBySession && typeof statusBySession.get === "function" && card.sessionId) {
				st = statusBySession.get(card.sessionId);
			}
			return st && st.running ? "running" : base;
		}

		/** 跨窗口 storage 事件合并：远端写入的是完整记录（每个写路径都先读盘再改），
		 *  cards/archived 以远端为准——按 id 求并集会复活另一端已删除的卡。
		 *  只有窗口内存态开关（seqMode / seqIsolatedSessions）按本地值保留。 */
		function mergeRemoteState(local, remote) {
			if (local == null) return remote;
			if (remote == null) return local;
			const merged = { ...local };
			// 单一状态：远端写入的是一份完整记录（每个写路径都先读盘再改），因此 cards/archived
			// 以远端为准。按 id 求并集会把另一端已删除的卡并回来（「删了又复活」的根因）。
			merged.cards = Array.isArray(remote.cards) ? remote.cards : [];
			merged.archived = (Array.isArray(remote.archived) ? remote.archived : []).slice(-ARCHIVED_LIMIT);
			const union = (a, b, cap) => {
				const out = [];
				const set = new Set();
				for (const x of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
					if (typeof x !== "string" || set.has(x)) continue;
					set.add(x);
					out.push(x);
				}
				return cap ? out.slice(-cap) : out;
			};
			merged.noticeSeen = union(local.noticeSeen, remote.noticeSeen, NOTICE_SEEN_LIMIT);
			// 通知 seed 标记是单调的：任一窗口完成过 seed，另一窗口不得再按旧记录 seed 一遍。
			merged.noticeSeedDone = local.noticeSeedDone === true || remote.noticeSeedDone === true;
			// 消费水位是单调集合：求并集不会复活任何已删除的卡，只会少建重复卡。
			merged.todoSeen = union(local.todoSeen, remote.todoSeen, TODO_SEEN_LIMIT);
			// 一次性全局 seed 标记同样单调：任一窗口完成过迁移，另一窗口不得再按旧记录 seed 一遍。
			merged.todoSeeded = local.todoSeeded === true || remote.todoSeeded === true;
			// 顺序执行两个开关（seqMode / seqIsolatedSessions）以本地窗口为准，跨窗口同步不得覆盖：
			// seqMode 是窗口内存态，持久化层恒写 false（save 强制 seqMode:false，载入也默认关），
			// 若被远端覆盖，另一个窗口的任意一次写状态都会把本窗口开启的顺序执行静默关掉；
			// seqIsolatedSessions 同理按本地值保留，避免跟随远端存储快照来回翻转。
			merged.seqMode = local.seqMode === true;
			merged.seqIsolatedSessions = local.seqIsolatedSessions === true;
			merged.autoCapture = remote.autoCapture === true;
			merged.ui = remote.ui && typeof remote.ui === "object" ? remote.ui : local.ui;
			merged.badCards = Number.isFinite(remote.badCards) ? remote.badCards : local.badCards;
			merged.version = local.version;
			// 合并结果按 dismissed.deleted/done + 本状态 archived 的完整卡片 id 过滤 cards[]（只动 cards，归档保留）。
			return filterDeletedCards(merged);
		}
		//#endregion

		const watcher = {
			// cardId -> { sawRunning, idleSince, idleTimer }
			state: new Map(),
			candidates() {
				const out = [];
				for (const c of store.state.cards) {
					if (c.status !== "queued" && c.status !== "running") continue;
					if (!c.sessionId || !c.lastDispatch || c.lastDispatch.outcome !== "accepted") continue;
					let owned = false;
					for (const m of sequencer.machines.values()) {
						if (m.cardId === c.id) { owned = true; break; }
					}
					if (!owned) out.push(c);
				}
				return out;
			},
			feed(statusBySession) {
				this.evaluate(statusBySession || env.statusBySession || new Map());
			},
			tick() {
				this.evaluate(env.statusBySession || new Map());
			},
			evaluate(statusBySession) {
				const alive = this.candidates();
				const aliveIds = new Set(alive.map((c) => c.id));
				for (const id of Array.from(this.state.keys())) {
					if (aliveIds.has(id)) continue;
					const s = this.state.get(id);
					if (s && s.idleTimer != null) clearTimeout(s.idleTimer);
					this.state.delete(id);
				}
				for (const card of alive) {
					const st = statusBySession.get(card.sessionId);
					const running = !!(st && st.running);
					const age = Date.now() - Date.parse(card.lastDispatch.at || 0);
					if (!(age >= WATCH_MIN_AGE_MS)) continue;
					let s = this.state.get(card.id);
					if (!s) { s = { sawRunning: false, idleSince: 0, idleTimer: null }; this.state.set(card.id, s); }
					if (running) {
						s.sawRunning = true;
						s.idleSince = 0;
						if (s.idleTimer != null) { clearTimeout(s.idleTimer); s.idleTimer = null; }
						// Only the lease holder persists transitions; followers derive the blink.
						if (card.status === "queued" && env.isLeader()) updateCard(card.id, { status: "running" });
						continue;
					}
					if (!env.sessionIds.has(card.sessionId)) {
						// session vanished: give it a grace window, then fail the card
						if (age >= WATCH_GONE_MS) this.finish(card.id);
						continue;
					}
					const qlen = probeQueueLen(card.sessionId);
					if (qlen !== undefined && qlen > 0) {
						if (s.idleTimer != null) { clearTimeout(s.idleTimer); s.idleTimer = null; }
						s.idleSince = 0;
						continue;
					}
					if (qlen === undefined) {
						if (!s.idleSince) {
							s.idleSince = Date.now();
							const armedId = card.id;
							s.idleTimer = setTimeout(() => {
								s.idleTimer = null;
								s.idleSince = 0;
								if (watcher.state.get(armedId) !== s) return;
								const cur = findCard(armedId);
								if (!cur) return;
								const age2 = Date.now() - Date.parse((cur.lastDispatch && cur.lastDispatch.at) || 0);
								if (!s.sawRunning && !(age2 >= WATCH_FAST_TURN_MS)) return;
								watcher.finish(armedId);
							}, WATCH_IDLE_GRACE_MS);
						}
						continue;
					}
					// never observed running: require a full fast-turn window before finishing
					if (!s.sawRunning && age < WATCH_FAST_TURN_MS) continue;
					this.state.delete(card.id);
					this.finish(card.id);
				}
			},
			finish(cardId) {
				const card = findCard(cardId);
				if (!card || (card.status !== "queued" && card.status !== "running")) return;
				if (!env.isLeader()) return;
				updateCard(cardId, { status: "done" });
			},
		};
		//#endregion

		//#region ui-shared
		function classList() {
			return Array.prototype.slice.call(arguments).filter(Boolean).join(" ");
		}

		function fmtWhen(iso) {
			try {
				const d = new Date(iso);
				if (Number.isNaN(d.getTime())) return "";
				return d.toLocaleString();
			} catch (_) {
				return "";
			}
		}

		/** Interpolate {name} placeholders in a dictionary entry (host t() may or may
		 *  not bind params; we interpolate locally so badges render either way). */
		function interpolate(template, params) {
			if (params === undefined || params === null) return template;
			return template.replace(/\{([A-Za-z0-9_]+)\}/g, (whole, key) => (
				Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : whole
			));
		}

		//#endregion

		//#region engine
		/** Live Engine mounts; the heartbeat keeps running while at least one panel is mounted. */
		let engineMounts = 0;
		/** Stable no-op selector hook stand-in (keeps hook call order unconditional). */
		const NO_HOOK = (sel) => (typeof sel === "function" ? sel(undefined) : undefined);

		/** 收集所有会话投影里的通知条目（sourceSid 用于解析目标工作区）。 */
		function collectNoticeEntries(rec) {
			const out = [];
			for (const [sourceSid, rowRaw] of Object.entries(rec)) {
				const row = asRecord(rowRaw);
				if (row == null) continue;
				const pv = asRecord(row.projectionValues);
				const bag = pv != null ? asRecord(pv.taskcards) : null;
				const notices = bag != null && Array.isArray(bag.notices) ? bag.notices : null;
				if (notices == null) continue;
				for (const noticeRaw of notices) {
					const notice = asRecord(noticeRaw);
					if (notice == null || typeof notice.id !== "string") continue;
					out.push({ notice, sourceSid });
				}
		}
		return out;
		}

		/** 抽取替换通知正文里被取代的旧 id：
		 *  · 完整 uuid：'取代 … <uuid>'（取代后 0–16 个非换行字符之内）；
		 *  · 8 位短 id：'旧卡 <8hex>'；
		 *  仅正文含「取代」时生效；返回 [{ id, short }]（无序去重），无则空数组。 */
		function supersededRefsOf(content) {
			const text = textOf(content);
			const refs = [];
			if (!text || text.indexOf("取代") === -1) return refs;
			const seen = new Set();
			const add = (id, short) => {
				if (typeof id !== "string" || !id || seen.has(id)) return;
				seen.add(id);
				refs.push({ id, short: short === true });
			};
			const fullRe = /取代[^\n]{0,16}?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/g;
			let m;
			while ((m = fullRe.exec(text)) !== null) add(m[1], false);
			const shortRe = /旧卡\s+([0-9a-f]{8})/g;
			while ((m = shortRe.exec(text)) !== null) add(m[1], true);
			return refs;
		}

		/** 候选 id（archived 的 notify diffKey 后缀 / dismissed.deleted 键）是否命中 ref：
		 *  完整 uuid 精确匹配；8 位短 id 允许前缀匹配。 */
		function supersededRefMatches(candidate, ref) {
			if (typeof candidate !== "string" || !candidate) return false;
			if (candidate === ref.id) return true;
			return ref.short === true && candidate.startsWith(ref.id);
		}

		/** 重复替换通知跳过判定：仅正文含「取代」的通知生效；抽出的任一 ref 若已在
		 *  archived 的 notify diffKey（短 id 前缀匹配）或 dismissed.deleted 桶中 → 应跳过
		 *  建卡（notice id 仍照常登记 noticeSeen）。无取代字样/无 ref/无命中 → false。 */
		function isSupersededNotice(notice, archived, deletedIds) {
			const refs = supersededRefsOf(notice && notice.content);
			if (refs.length === 0) return false;
			for (const ref of refs) {
				for (const c of Array.isArray(archived) ? archived : []) {
					const dk = c && c.diffKey;
					if (typeof dk !== "string" || !dk.startsWith("notify:")) continue;
					if (supersededRefMatches(dk.slice("notify:".length), ref)) return true;
				}
				for (const key of deletedIds || []) {
					if (supersededRefMatches(key, ref)) return true;
				}
			}
			return false;
		}

		/** 通知卡首轮 seed：旧记录（noticeSeen 从未落盘，即 v0.4.1 之前的存档）首轮只把
		 *  当前投影里的通知 id 记为已消费，一张卡都不建，随后落 noticeSeedDone 标记。
		 *  这样旧版本里已删除的通知卡不会在升级后一次性复活；标记落盘后新通知照常建卡。
		 *  返回 true = 本趟是 seed 趟，调用方不再进入建卡循环。 */
		function seedLegacyNotices(rec) {
			if (rec == null || store.state.noticeSeedDone === true) return false;
			const entries = collectNoticeEntries(rec);
			store.mutate((st) => {
				if (st.noticeSeedDone === true) return st;
				const prev = Array.isArray(st.noticeSeen) ? st.noticeSeen.filter((x) => typeof x === "string") : [];
				const seen = new Set(prev);
				const merged = prev.slice();
				for (const { notice } of entries) {
					if (!notice.id || seen.has(notice.id)) continue;
					seen.add(notice.id);
					merged.push(notice.id);
				}
				return { ...st, noticeSeen: merged.slice(-NOTICE_SEEN_LIMIT), noticeSeedDone: true };
			});
			return true;
		}

		function Engine(props) {
			const useSessions = props.useSessions || NO_HOOK;
			const useWorkspaces = props.useWorkspaces || NO_HOOK;
			const useSessionStatus = props.useSessionStatus || NO_HOOK;
			const usePanelInfo = props.usePanelInfo || NO_HOOK;
			// The sidebar tab is session-scoped: only this tab's own session may materialise
			// new cards from its todos. env.currentSessionId is host-wide (the first retained
			// main view), so a panel open in one browser tab would otherwise capture another
			// tab's session todos — ownSessionId pins the create pass to the tab's session.
			const ownSid = typeof props.ownSessionId === "string" && props.ownSessionId ? props.ownSessionId : null;

			const ids = useSessions((s) => (s ? s.ids : undefined));
			const byId = useSessions((s) => (s ? s.byId : undefined));
			const current = useSessions((s) => (s ? s.current : undefined));
			// Every session's todos, not just the main view's: a card may belong to a panel
			// session or to another session entirely, and its status must follow that
			// session's todos. The Map is identity-cached per snapshot and captureTodos
			// de-dupes by signature, so the extra passes create no duplicate cards.
			const todosBySession = useSessions(todosBySessionOf);
			// switching the session in the main view re-runs the sync, so the newly current
			// session materialises its own cards right away
			const mainViewSid = useSessions(mainViewSessionOf) || null;
			const wsSnap = useWorkspaces((s) => s);
			const statusSnap = useSessionStatus((s) => s);

			const ctxRef = useRef(null);
			if (ctxRef.current == null && props.ctx) ctxRef.current = props.ctx;
			env.ctx = ctxRef.current;

			useEffect(() => {
				const arr = Array.isArray(ids) ? ids : [];
				env.sessionIds = new Set(arr.filter((x) => typeof x === "string"));
			}, [ids]);
			useEffect(() => {
				const rec = asRecord(byId);
				if (rec == null) return;
				const titles = new Map();
				const queueLens = new Map();
				const cwds = new Map();
				let mainViewSession = null;
				for (const [sid, rowRaw] of Object.entries(rec)) {
					const row = asRecord(rowRaw);
					if (row == null) continue;
					const title = typeof row.title === "string" ? row.title : typeof row.displayTitle === "string" ? row.displayTitle : "";
					if (title) titles.set(sid, title);
					const inputState = asRecord(row.inputState);
					const inbox = asRecord(row.inbox);
					const queueRaw = Array.isArray(inputState && inputState.queue) ? inputState.queue
						: Array.isArray(inbox && inbox.queue) ? inbox.queue
							: Array.isArray(row.queue) ? row.queue : null;
					if (queueRaw != null) queueLens.set(sid, queueRaw.length);
					// session cwd resolves workspaces for sessions the workspace store does
					// not list (sub-sessions, brand-new sessions)
					const pv = asRecord(row.projectionValues);
					const cwd = typeof row.cwd === "string" && row.cwd ? row.cwd
						: pv != null && typeof pv.workingDirectory === "string" ? pv.workingDirectory : "";
					if (cwd) cwds.set(sid, cwd);
					// root-scope store has no state.current: the session retained by the
					// main view IS the current session ({"mainView":1} refcount marker)
					const retainedBy = asRecord(row.retainedBy);
					if (mainViewSession == null && retainedBy && Number(retainedBy.mainView) > 0) mainViewSession = sid;
				}
				env.sessionTitles = titles;
				env.queueLenBySession = queueLens;
				env.sessionCwd = cwds;
				if (mainViewSession != null) env.currentSessionId = mainViewSession;
			}, [byId]);
			useEffect(() => {
				// 0.2.x snapshots have no `current`: never clobber the byId-derived value
				if (typeof current === "string" && current) env.currentSessionId = current;
			}, [current]);
			useEffect(() => {
				env.workspaces = extractWorkspaces(wsSnap);
			}, [wsSnap]);
			// Session-notice projection (host tool taskcard_notify): materialise one card per
			// notice with the target session preset; ids are recorded so reloads never duplicate.
			useEffect(() => {
				const rec = asRecord(byId);
				if (rec == null) return;
				// 旧记录首轮：只记 id、不建卡（「删了就是删了」）；标记落盘后本分支不再进入。
				if (seedLegacyNotices(rec)) return;
				const seen = new Set(Array.isArray(store.state.noticeSeen) ? store.state.noticeSeen : []);
				const pending = [];
				for (const { notice, sourceSid } of collectNoticeEntries(rec)) {
					if (seen.has(notice.id)) continue;
					seen.add(notice.id);
					pending.push({ notice, sourceSid });
				}
				if (pending.length === 0) return;
				store.mutate((st) => ({ ...st, noticeSeen: [...(Array.isArray(st.noticeSeen) ? st.noticeSeen : []), ...pending.map((p) => p.notice.id)].slice(-NOTICE_SEEN_LIMIT) }));
				const deletedTombstones = readDeletedTombstoneIds();
				for (const { notice, sourceSid } of pending) {
					// Replay hardening (belt-and-braces over the seen-id window): a notice id
					// that already exists as a live or archived notify card must never produce
					// a second uuid card. The id above was already recorded into noticeSeen.
					const diffKey = "notify:" + notice.id;
					if (store.state.cards.some((c) => c.diffKey === diffKey)
						|| store.state.archived.some((c) => c.diffKey === diffKey)) continue;
					// 重复替换通知跳过：正文声明的旧 id 已在 archived（notify diffKey）或 dismissed.deleted
					// 桶里 → 不建新卡；notice id 已在上方登记 noticeSeen，不会反复尝试。无「取代」字样/无 ref 零影响。
					if (isSupersededNotice(notice, store.state.archived, deletedTombstones)) continue;
					const rawContent = textOf(notice.content);
					const content = rawContent.length > MAX_NOTICE_CONTENT ? rawContent.slice(0, MAX_NOTICE_CONTENT) + "\n\n…（内容过长已截断：原文 " + rawContent.length + " 字，上限 " + MAX_NOTICE_CONTENT + " 字）" : rawContent;
					const target = textOf(notice.target).slice(0, 200);
					// same workspace first: session titles may repeat across workspaces
					const resolved = resolveSessionRef(target, workspaceOf(sourceSid));
					if (resolved != null) {
						const created = addCard({
							title: content,
							prompt: content,
							source: "agent-notify",
							sessionId: resolved,
							workspaceId: workspaceOf(resolved) || undefined,
							// 建卡来源 = 投影来源会话（发起通知的会话），而非目标会话
							createdBy: sourceSid,
							inSeqRun: false,
							diffKey,
						});
						if (created) pushToast("ok", "toastNoticeCard");
						else pushToast("error", "limitCards");
					} else {
						// 复合 target 里工作区已唯一命中、会话没解析出来：未绑定卡带上该工作区，
						// 用户可在「修改」里直接选这个工作区的会话，或走「执行时新建会话」。
						// sessionId 仍然留空 —— 宁可让用户选，也不猜一个会话绑上去。
						const wsHint = compositeWorkspaceOf(target);
						const cardDraft = {
							title: "→ " + target + "：" + content,
							prompt: content,
							source: "agent-notify",
							createdBy: sourceSid,
							inSeqRun: false,
							diffKey,
						};
						if (wsHint != null) cardDraft.workspaceId = wsHint.workspaceId;
						const created = addCard(cardDraft);
						if (created) pushToast("error", "toastNoticeTarget", target);
						else pushToast("error", "limitCards");
					}
				}
			}, [byId, wsSnap]);
			// Session-deletion projection (host tool taskcard_delete): every entry removes the
			// addressed card from BOTH the live list and archived history. Deletion is real —
			// matched card ids are also persisted into the shared dismissed tombstone file, so
			// a later synced-record pull cannot resurrect them; replaying the same log is
			// idempotent (an entry matching nothing is simply a no-op). Before removing a matched card we fold its
			// todo identity into the persisted consumption watermark, so autoCapture can never
			// rebuild the same todo afterwards. id entries address notice cards (diffKey
			// "notify:<id>"); content entries address captured todo cards (diffKey
			// "<sessionId>:<normText(content)>"). id entries also accept the legacy short form:
			// an id of length >= 4 that is only a prefix (older host versions and hand-written
			// agents emitted 8-char id prefixes) matches every notify card whose diffKey starts
			// with "notify:" + id, deleting them all.
			useEffect(() => {
				const rec = asRecord(byId);
				if (rec == null) return;
				const pending = [];
				for (const rowRaw of Object.values(rec)) {
					const row = asRecord(rowRaw);
					if (row == null) continue;
					const pv = asRecord(row.projectionValues);
					const bag = pv != null ? asRecord(pv.taskcards) : null;
					// tolerate all three projection shapes: null (pre-projection),
					// { notices } (stateVersion 1) and { notices, deletions } (version 2)
					const deletions = bag != null && Array.isArray(bag.deletions) ? bag.deletions : null;
					if (deletions == null) continue;
					for (const dRaw of deletions) {
						const d = asRecord(dRaw);
						if (d == null) continue;
						if (d.kind === "id") {
							if (typeof d.id !== "string" || d.id === "") continue;
							const dedupeKey = "id:" + d.id;
							if (pending.some((p) => p.dedupeKey === dedupeKey)) continue;
							// exact diffKey, plus legacy short-id prefix matching when the id is at
							// least 4 chars (older host versions / hand-written agents emitted an
							// 8-char uuid prefix); a prefix can hit several cards, all are removed
							pending.push({ targetKey: "notify:" + d.id, dedupeKey, prefix: d.id.length >= 4 ? "notify:" + d.id : "" });
						} else if (d.kind === "content") {
							if (typeof d.sessionId !== "string" || d.sessionId === "") continue;
							const norm = normText(d.content);
							if (!norm) continue;
							const dedupeKey = "content:" + d.sessionId + ":" + norm;
							if (pending.some((p) => p.dedupeKey === dedupeKey)) continue;
							pending.push({ targetKey: d.sessionId + ":" + norm, dedupeKey });
						}
					}
				}
				if (pending.length === 0) return;
				// Resolve hits BEFORE mutating: only a removal that matched a card toasts;
				// an entry whose card is already gone is silent (nothing left to delete).
				let hitCount = 0;
				for (const p of pending) {
					// exact diffKey for both kinds; an id entry carrying a legacy short id
					// (length >= 4) additionally prefix-matches every notify card sharing it
					const matched = (c) => typeof c.diffKey === "string" && (c.diffKey === p.targetKey
						|| (p.prefix !== "" && c.diffKey.startsWith(p.prefix)));
					if (store.state.cards.some(matched) || store.state.archived.some(matched)) {
						p.hit = true;
						hitCount++;
					}
				}
				// 被删卡的完整 id 落共享墓碑：按 store.mutate 将使用的同一基线（readDiskState
				// 优先，否则内存态）先收集 removedBy 命中卡；写入放在 mutate 返回之后（回调
				// 外面），不改原水位/删除逻辑，也不在 mutate 里写别的 localStorage key。
				// 注意不能在 mutate 前写墓碑：readDiskState 会按墓碑预过滤 cards，先写会让
				// 命中卡从 mutate 基线消失、内存态反而删不掉。
				const freshDeletionBase = readDiskState();
				const deletionBase = freshDeletionBase != null ? freshDeletionBase : store.state;
				const removedIds = [];
				{
					const seenRemoved = new Set();
					const removedByBase = (c) => typeof c.diffKey === "string" && pending.some((p) => c.diffKey === p.targetKey
						|| (p.prefix !== "" && c.diffKey.startsWith(p.prefix)));
					for (const c of [...(deletionBase.cards || []), ...(deletionBase.archived || [])]) {
						if (c == null || !removedByBase(c)) continue;
						if (typeof c.id !== "string" || !c.id || seenRemoved.has(c.id)) continue;
						seenRemoved.add(c.id);
						removedIds.push(c.id);
					}
				}
				// One mutate for the whole batch; untouched cards keep their object references.
				store.mutate((st) => {
					// same exact-or-prefix predicate: a prefix deletion removes ALL hit cards
					// from both the live list and archived history in this single mutation
					const removedBy = (c) => typeof c.diffKey === "string" && pending.some((p) => c.diffKey === p.targetKey
						|| (p.prefix !== "" && c.diffKey.startsWith(p.prefix)));
					// 删除前把命中卡的待办身份折入持久化水位（与「已存在卡」迁移同一口径）。
					const keys = [];
					for (const c of [...st.cards, ...st.archived]) {
						if (!removedBy(c)) continue;
						const key = todoSeenKeyOfCard(c);
						if (key) keys.push(key);
					}
					const seenChanged = appendTodoSeen(st, keys);
					const cards = st.cards.filter((c) => !removedBy(c));
					const archived = st.archived.filter((c) => !removedBy(c));
					if (!seenChanged && cards.length === st.cards.length && archived.length === st.archived.length) return st;
					return { ...st, cards, archived };
				});
				if (removedIds.length > 0) addDeletedTombstones(removedIds);
				// one toast per deletion entry that matched a card; misses stay silent (see above)
				for (let i = 0; i < hitCount; i++) pushToast("ok", "toastTaskDeleted");
			}, [byId, wsSnap]);
			useEffect(() => {
				const map = todosBySession;
				// 自动采集默认关闭：关闭时所有会话都只做状态同步，绝不创建新卡；
				// 开启后建卡 pass 仍只属于本标签页会话，缺失 ownSessionId 时才回退到宿主主视图
				// （例如测试里的脱离渲染）。
				const capture = store.state.autoCapture === true;
				const createSid = capture ? (ownSid || env.currentSessionId) : null;
				if (map == null || typeof map.forEach !== "function") return;
				// 一次性全局迁移（老版本升级上来的那一次）：记录此前完全没有 todoSeen 字段时，
				// 把**当前所有会话**的待办 key 全部写进水位、一张卡都不建，并落 todoSeeded:true。
				// 迁移趟直接返回：这些待办已被水位覆盖，本来也不会建卡；此后永远不再 seed，
				// 任何会话（含新建会话）的新待办都随下一次快照进入正常建卡 pass。
				if (seedLegacyTodos(map)) return;
				map.forEach((todos, sid) => captureTodos(sid, todos, { create: sid === createSid }));
				// own session whose row has no todos projection at all: an emptied list
				// must still age its cards out (pre-0.1.3 kept this single-session pass).
				// 仅在自动采集开启时保留这个 create:true 老化 pass；关闭时不允许任何建卡。
				if (createSid != null && !map.has(createSid)) captureTodos(createSid, [], { create: true });
			}, [todosBySession, mainViewSid, current, ownSid, store.state.autoCapture]);
			useEffect(() => {
				const map = new Map();
				const snap = statusSnap;
				if (snap instanceof Map) {
					for (const [k, v] of snap) map.set(k, v);
				} else if (asRecord(snap) != null) {
					for (const [k, v] of Object.entries(snap)) {
						if (typeof k === "string") map.set(k, v);
					}
				}
				env.statusBySession = map;
				sequencer.feedAll(map);
				watcher.feed(map);
			}, [statusSnap]);
			useEffect(() => {
				engineMounts += 1;
				scheduler.start();
				sequencer.wake();
				leader.start();
				// Persist the coerced state once on mount, but only when coercion actually
				// changed something (upgrade clean-ups: pruned todo cards, reconciled deletions,
				// folded noticeSeen). An untouched store still performs no write at all.
				if (coercionDirty) {
					coercionDirty = false;
					try { store.save(); } catch (_) { /* persistence is best-effort */ }
				}
				return () => {
					engineMounts = Math.max(0, engineMounts - 1);
					if (engineMounts === 0) { scheduler.stop(); leader.stop(); }
				};
			}, []);
			useEffect(() => {
				const onStorage = (e) => {
					if (e.key === STORAGE_KEY && e.newValue) {
						try {
							const remote = filterDeletedCards(coerceState(JSON.parse(e.newValue)));
							const prev = store.state;
							const before = filterDeletedCards(prev);
							const merged = filterDeletedCards(mergeRemoteState(before, remote));
							if (JSON.stringify(merged) === JSON.stringify(prev)) return;
							// Only stop in-flight machines when the merge actually changed an in-flight
							// card; a plain status write from the other window must not halt dispatch.
							const keyOf = (c) => c.id + ":" + c.status;
							const inflightBefore = new Set((prev.cards || []).filter((c) => c.status === "queued" || c.status === "running").map(keyOf));
							const inflightAfter = new Set((merged.cards || []).filter((c) => c.status === "queued" || c.status === "running").map(keyOf));
							let inflightChanged = inflightBefore.size !== inflightAfter.size;
							if (!inflightChanged) {
								for (const k of inflightBefore) { if (!inflightAfter.has(k)) { inflightChanged = true; break; } }
							}
							// 只替换内存态、不回写：接收端写回会触发下一轮 storage 事件（乒乓）。
							store.replace(merged);
							if (inflightChanged) sequencer.halt();
						} catch (_) { /* ignore */ }
					}
				};
				window.addEventListener("storage", onStorage);
				return () => window.removeEventListener("storage", onStorage);
			}, []);

			return null;
		}
		//#endregion

		//#region pin-button
		function PinButton(props) {
			const t = typeof props.t === "function" ? props.t : (k) => k;
			const sessionId = typeof props.sessionId === "string" ? props.sessionId : undefined;
			const useSessions = props.useSessions;
			const current = useSessions ? useSessions(mainViewSessionOf) : undefined;
			const sid = sessionId || (typeof current === "string" ? current : undefined) || env.currentSessionId || undefined;
			const [busy, setBusy] = useState(false);

			const onClick = useCallback((e) => {
				e.preventDefault();
				e.stopPropagation();
				if (busy) return;
				let text = "";
				try {
					const root = e.currentTarget && e.currentTarget.closest
						? e.currentTarget.closest('[data-composer-seat],[class*="composer"],form')
						: null;
					const el = root
						? root.querySelector('[contenteditable="true"],textarea')
						: null;
					text = el ? String(el.value != null ? el.value : el.innerText || "") : "";
				} catch (_) {
					text = "";
				}
				text = text.replace(/\u200b/g, "").trim();
				if (!text) {
					pushToast("error", "toastDraftEmpty");
					return;
				}
				setBusy(true);
				try {
					const ws = sid ? workspaceOf(sid) || undefined : undefined;
					const card = addCard({ title: text, prompt: text, source: "composer-pinned", sessionId: sid, workspaceId: ws, createdBy: env.currentSessionId });
					if (card) pushToast("ok", "toastCardAdded");
					else pushToast("error", "limitCards");
				} finally {
					setBusy(false);
				}
			}, [busy, sid]);

			return h("button", {
				type: "button",
				className: "tkc-pin-btn",
				title: t("pinTitle"),
				onClick,
				disabled: busy,
			}, t("pinLabel"));
		}
		//#endregion

		//#region param-panel
		function toLocalInput(iso) {
			try {
				const d = new Date(iso);
				if (Number.isNaN(d.getTime())) return "";
				const pad = (n) => String(n).padStart(2, "0");
				return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes());
			} catch (_) {
				return "";
			}
		}

		function fromLocalInput(v) {
			try {
				const d = new Date(v);
				if (Number.isNaN(d.getTime())) return null;
				return d.toISOString();
			} catch (_) {
				return null;
			}
		}

		function quickTime(ms) {
			return toLocalInput(new Date(Date.now() + ms).toISOString());
		}

		function tomorrowNine() {
			const d = new Date();
			d.setDate(d.getDate() + 1);
			d.setHours(9, 0, 0, 0);
			return toLocalInput(d.toISOString());
		}

		function ParamPanel(props) {
			const { card, t, onClose } = props;
			const editable = card.status === "pending";
			const [wsId, setWsId] = useState(card.workspaceId || "");
			const [sesId, setSesId] = useState(card.sessionId || "");
			const [when, setWhen] = useState(card.schedule && card.schedule.at ? toLocalInput(card.schedule.at) : "");
			const [inSeq, setInSeq] = useState(card.inSeqRun !== false);

			const wsSessions = useMemo(() => {
				if (!wsId) return [];
				const w = env.workspaces.find((x) => x.workspaceId === wsId);
				return w ? w.sessionIds : [];
			}, [wsId]);

			const save = () => {
				const patch = {};
				if (editable) {
					if (wsId) patch.workspaceId = wsId; else patch.workspaceId = undefined;
					if (sesId) patch.sessionId = sesId; else patch.sessionId = undefined;
					patch.inSeqRun = !!inSeq;
				}
				if (when) {
					if (!wsId && !sesId) {
						pushToast("error", "toastNoWorkspace");
						return;
					}
					if (sesId && !env.sessionIds.has(sesId)) {
						pushToast("error", "toastSessionGone");
						return;
					}
					const iso = fromLocalInput(when);
					if (!iso) {
						pushToast("error", "toastBadTime");
						return;
					}
					patch.schedule = { kind: "once", at: iso };
				} else {
					patch.schedule = null;
				}
				updateCard(card.id, patch);
				onClose(true);
			};

			return hs("div", { className: "tkc-param", role: "dialog", "aria-label": t("paramTitle") }, [
				h("div", { className: "tkc-param-head" }, h("span", {}, t("paramTitle"))),
				hs("label", { className: "tkc-param-row" }, [
					h("span", { className: "tkc-param-label" }, t("paramWorkspace")),
					hs("select", {
						value: wsId,
						disabled: !editable,
						onChange: (e) => { setWsId(e.target.value); setSesId(""); },
					}, [
						h("option", { value: "" }, t("paramNone")),
						...env.workspaces.map((w) => h("option", { key: w.workspaceId, value: w.workspaceId, title: w.path }, w.title)),
					]),
				]),
				hs("label", { className: "tkc-param-row" }, [
					h("span", { className: "tkc-param-label" }, t("paramSession")),
					hs("select", {
						value: sesId,
						disabled: !editable,
						onChange: (e) => setSesId(e.target.value),
					}, [
						h("option", { value: "" }, t("paramSessionNew")),
						...wsSessions.filter((sid) => env.sessionIds.has(sid)).map((sid) => h("option", { key: sid, value: sid }, sessionTitle(sid) || sid.slice(0, 8))),
					]),
				]),
				hs("label", { className: "tkc-param-row" }, [
					h("span", { className: "tkc-param-label" }, t("paramSchedule")),
					h("input", {
						type: "datetime-local",
						value: when,
						onChange: (e) => setWhen(e.target.value),
					}),
				]),
				h("div", { className: "tkc-param-quick" }, [
					h("button", { type: "button", key: "q30", onClick: () => setWhen(quickTime(30 * 60 * 1000)) }, t("paramQuick30m")),
					h("button", { type: "button", key: "q1h", onClick: () => setWhen(quickTime(60 * 60 * 1000)) }, t("paramQuick1h")),
					h("button", { type: "button", key: "t9", onClick: () => setWhen(tomorrowNine()) }, t("paramTomorrow9")),
					h("button", { type: "button", key: "clr", onClick: () => setWhen("") }, t("paramScheduleClear")),
				]),
				hs("label", { className: "tkc-param-row" }, [
					h("span", { className: "tkc-param-label" }, t("paramInSeq")),
					h("input", { type: "checkbox", checked: inSeq, disabled: !editable, onChange: (e) => setInSeq(e.target.checked) }),
				]),
				editable ? null : h("div", { className: "tkc-param-locked" }, t("paramTargetLocked")),
				h("div", { className: "tkc-param-actions" }, [
					h("button", { type: "button", key: "ok", className: "tkc-btn-primary", onClick: save }, t("btnSave")),
					h("button", { type: "button", key: "no", onClick: () => onClose(false) }, t("btnCancel")),
				]),
			]);
		}
		//#endregion

		//#region card-row
		const STATUS_CLASS = {
			pending: "tkc-dot-pending",
			queued: "tkc-dot-queued",
			running: "tkc-dot-running",
			done: "tkc-dot-done",
			failed: "tkc-dot-failed",
			cancelled: "tkc-dot-cancelled",
			stale: "tkc-dot-stale",
		};

		function CardRow(props) {
			const { card, index, t, onModify, onDelete } = props;
			const [editing, setEditing] = useState(false);
			const [title, setTitle] = useState(card.title);
			const [prompt, setPrompt] = useState(card.prompt);
			const [dragOver, setDragOver] = useState(false);
			const [busy, setBusy] = useState(false);
			// Blink from the live session snapshot, not only from the persisted status.
			const shownStatus = effectiveStatusOf(card, env.statusBySession) || card.status;

			const ws = card.workspaceId ? workspaceTitle(card.workspaceId) : null;
			const wsGone = card.workspaceId && !ws;
			const ses = card.sessionId ? sessionTitle(card.sessionId) : null;
			// 建卡来源：createdBy 是持久化的建卡会话；旧 agent-todo 卡无该字段时用其
			// 所属 sessionId 兜底；其它来源（通知卡等）缺字段则不显示，避免「未知」噪音。
			let creatorSid = typeof card.createdBy === "string" && card.createdBy
				? card.createdBy
				: (card.source === "agent-todo" && card.sessionId ? card.sessionId : null);
			const creatorTitle = creatorSid ? (sessionTitle(creatorSid) || creatorSid.slice(0, 8)) : null;
			const creatorTip = creatorSid
				? interpolate(t("creatorBadgeTitle"), { id: creatorSid, time: fmtWhen(card.createdAt) })
				: null;

			const openSession = () => {
				if (!card.sessionId) return;
				const uiw = uiWs();
				if (!uiw || typeof uiw.openSession !== "function") {
					pushToast("error", "toastNoService");
					return;
				}
				try { uiw.openSession(card.sessionId); } catch (_) {
					try { uiw.openSession({ sessionId: card.sessionId }); } catch (e) {
						pushToast("error", "toastNoService");
					}
				}
			};

			const run = async () => {
				if (busy) return;
				setBusy(true);
				try {
					await dispatchRun(card.id, { source: "manual" });
				} finally {
					setBusy(false);
				}
			};

			if (editing) {
				return hs("div", { className: "tkc-card tkc-card-editing" }, [
					h("input", {
						key: "t",
						className: "tkc-edit-title",
						value: title,
						onChange: (e) => setTitle(e.target.value),
						placeholder: t("editTitle"),
					}),
					h("textarea", {
						key: "p",
						className: "tkc-edit-prompt",
						value: prompt,
						onChange: (e) => setPrompt(e.target.value),
						placeholder: t("editPrompt"),
						rows: 3,
					}),
					h("div", { className: "tkc-card-actions" }, [
						h("button", {
							type: "button",
							key: "s",
							className: "tkc-btn-primary",
							onClick: () => {
								if (!title.trim()) return;
								updateCard(card.id, { title: title.trim(), prompt: prompt.trim() || title.trim() });
								setEditing(false);
							},
						}, t("btnSave")),
						h("button", {
							type: "button",
							key: "c",
							onClick: () => { setTitle(card.title); setPrompt(card.prompt); setEditing(false); },
						}, t("btnCancel")),
					]),
				]);
			}

			return hs("div", {
				className: classList("tkc-card", dragOver && "tkc-card-dragover"),
				draggable: true,
				onDragStart: (e) => { e.dataTransfer.setData("text/tkc-id", card.id); },
				onDragOver: (e) => { e.preventDefault(); setDragOver(true); },
				onDragLeave: () => setDragOver(false),
				onDrop: (e) => {
					e.preventDefault();
					setDragOver(false);
					const id = e.dataTransfer.getData("text/tkc-id");
					if (id && id !== card.id) reorderCards(id, index);
				},
			}, [
				hs("div", { key: "main", className: "tkc-card-main" }, [
					h("span", { className: classList("tkc-dot", STATUS_CLASS[shownStatus] || "tkc-dot-pending"), title: t("status." + shownStatus) }),
					h("span", { className: "tkc-card-title", title: card.prompt }, card.title),
					card.schedule ? h("span", { className: "tkc-when", title: card.schedule.at }, "⏰ " + fmtWhen(card.schedule.at)) : null,
				]),
				hs("div", { key: "badges", className: "tkc-card-badges" }, [
					wsGone
						? h("span", { key: "wg", className: "tkc-badge tkc-badge-warn", title: t("wsGoneHint") }, "⚠ " + t("wsGone"))
						: ws
							? h("span", { key: "ws", className: "tkc-badge", title: ws.path || ws.title }, ws.title)
							: h("span", { key: "wm", className: "tkc-badge tkc-badge-warn" }, "⚠ " + t("wsMissing")),
					card.sessionId
						? h("button", { type: "button", key: "ses", className: "tkc-badge tkc-badge-btn", title: ses || card.sessionId, onClick: openSession }, ses ? ses.slice(0, 18) : card.sessionId.slice(0, 10))
						: h("span", { key: "sn", className: "tkc-badge tkc-badge-new" }, t("sessionNew")),
					creatorSid
						? h("span", {
							key: "cb",
							className: "tkc-badge tkc-badge-creator",
							title: creatorTip,
						}, interpolate(t("creatorBadge"), { title: creatorTitle }))
						: null,
					h("span", { key: "src", className: "tkc-src" }, t("src." + card.source)),
				]),
				hs("div", { key: "act", className: "tkc-card-actions" }, [
					h("button", { type: "button", key: "e", onClick: () => setEditing(true) }, t("btnEdit")),
					h("button", { type: "button", key: "m", onClick: () => onModify(card) }, t("btnModify")),
					h("button", { type: "button", key: "r", className: "tkc-btn-primary", disabled: busy || card.status === "queued" || card.status === "running", onClick: run }, t("btnRun")),
					h("span", { key: "o", className: "tkc-order-ctl" }, [
						h("button", { type: "button", key: "u", title: t("btnUp"), onClick: () => nudgeOrder(card.id, -1) }, "↑"),
						h("button", { type: "button", key: "d", title: t("btnDown"), onClick: () => nudgeOrder(card.id, 1) }, "↓"),
					]),
					h("button", { type: "button", key: "x", className: "tkc-card-del", title: t("btnDelete"), onClick: () => onDelete && onDelete(card.id) }, "✕"),
				]),
			]);
		}
		//#endregion

		//#region sidebar-tab
		/** Right-sidebar tab body: the task-card workbench embedded in the official panel. */
		function TaskCardsPanel(props) {
			const t = typeof props.t === "function" ? props.t : (k) => k;
			const state = useStore();
			const useSessions = props.useSessions;
			const useWorkspaces = props.useWorkspaces;
			const useSessionStatus = props.useSessionStatus;
			// The tab is session-scoped: cards created here default to that session.
			const tabSessionId = typeof props.sessionId === "string" ? props.sessionId : null;
			const targetSession = () => tabSessionId || env.currentSessionId || undefined;
			const [draft, setDraft] = useState("");
			const composingRef = useRef(false);
			const [modifyCard, setModifyCard] = useState(null);
			const [toastTick, setToastTick] = useState(0);

			useEffect(() => {
				const fn = () => setToastTick((x) => x + 1);
				env.toastListeners.add(fn);
				return () => env.toastListeners.delete(fn);
			}, []);

			const addFromDraft = () => {
				const text = draft.trim();
				if (!text) return;
				const sid = targetSession();
				const ws = sid ? workspaceOf(sid) || undefined : undefined;
				let immediate = false;
				let body = text;
				if (body.startsWith("!")) {
					immediate = true;
					body = body.slice(1).trim();
				}
				if (!body) return;
				const card = addCard({ title: body, prompt: body, source: "panel-input", sessionId: sid, workspaceId: ws, createdBy: env.currentSessionId, immediate });
				if (!card) {
					pushToast("error", "limitCards");
					return;
				}
				pushToast("ok", "toastCardAdded");
				setDraft("");
				if (immediate) dispatchRun(card.id, { source: "manual" });
			};

			const onDraftKey = (e) => {
				if (e.key === "Enter" && !e.shiftKey && !composingRef.current) {
					e.preventDefault();
					addFromDraft();
				}
			};

			const onDraftPaste = (e) => {
				try {
					const text = e.clipboardData && e.clipboardData.getData ? e.clipboardData.getData("text/plain") : "";
					if (text && text.split(/\r?\n/).filter((l) => l.trim()).length > 1) {
						e.preventDefault();
						const sid = targetSession();
						const ws = sid ? workspaceOf(sid) || undefined : undefined;
						let n = 0;
						for (const line of text.split(/\r?\n/)) {
							const body = line.trim().replace(/^!/, "");
							if (!body) continue;
							if (addCard({ title: body, prompt: body, source: "panel-input", sessionId: sid, workspaceId: ws, createdBy: env.currentSessionId })) n++;
						}
						if (n > 0) pushToast("ok", "toastCardAdded");
					}
				} catch (_) { /* keep default */ }
			};

			const pendingCount = state.cards.filter((c) => c.status === "pending").length;
			const sortedCards = useMemo(() => [...state.cards].sort((a, b) => a.order - b.order), [state.cards]);
			const history = useMemo(() => state.archived.slice(-HISTORY_SHOW).reverse(), [state.archived]);
			const activeMachines = useMemo(() => {
				let n = 0;
				for (const m of sequencer.machines.values()) if (m.state !== "idle" && m.state !== "stopped") n++;
				return n;
			}, [toastTick, state.seqMode, state.cards]);

			return h("div", { className: "tkc-panel" }, [
				h(Engine, { key: "engine", useSessions: useSessions, useWorkspaces: useWorkspaces, useSessionStatus: useSessionStatus, usePanelInfo: props.usePanelInfo, ctx: props.ctx, ownSessionId: tabSessionId }),
				hs("div", { key: "head", className: "tkc-head" }, [
					h("span", { key: "title", className: "tkc-head-title" }, t("drawerTitle")),
					hs("button", {
						key: "seq",
						type: "button",
						className: classList("tkc-seq-btn", state.seqMode && "tkc-seq-on"),
						title: t("seqHint"),
						onClick: () => sequencer.setEnabled(!state.seqMode),
					}, [
						h("span", { key: "g", className: "tkc-seq-glyph" }, "⛓"),
						h("span", { key: "l" }, state.seqMode ? t("seqOn") : t("seqOff")),
						state.seqMode && activeMachines > 0 ? h("span", { key: "c", className: "tkc-seq-count" }, String(activeMachines)) : null,
					]),
					hs("button", {
						key: "capture",
						type: "button",
						className: classList("tkc-seq-btn", state.autoCapture === true && "tkc-seq-on"),
						title: t("autoCaptureHint"),
						onClick: () => store.mutate((st) => ({ ...st, autoCapture: st.autoCapture !== true })),
					}, [
						h("span", { key: "l" }, state.autoCapture === true ? t("autoCaptureOn") : t("autoCaptureOff")),
					]),
					h("span", { key: "count", className: "tkc-head-count" }, String(pendingCount)),
				]),
				hs("div", { key: "input", className: "tkc-input-row" }, [
					h("input", {
						key: "field",
						className: "tkc-input",
						value: draft,
						placeholder: t("inputPlaceholder"),
						onChange: (e) => setDraft(e.target.value),
						onKeyDown: onDraftKey,
						onPaste: onDraftPaste,
						onCompositionStart: () => { composingRef.current = true; },
						onCompositionEnd: () => { composingRef.current = false; },
					}),
					h("button", { key: "add", type: "button", className: "tkc-btn-primary", onClick: addFromDraft }, t("addCard")),
				]),
				h("div", { key: "list", className: "tkc-list" }, sortedCards.length === 0
					? h("div", { className: "tkc-empty" }, t("empty"))
					: sortedCards.map((c, i) => h(CardRow, {
						key: c.id,
						card: c,
						index: i,
						t: t,
						onModify: (card) => setModifyCard(card),
						onDelete: deleteCardFlow,
					}))),
				hs("div", { key: "history", className: "tkc-history" }, [
					h("button", {
						key: "toggle",
						type: "button",
						className: "tkc-history-toggle",
						onClick: () => store.mutate((st) => ({ ...st, ui: { ...st.ui, historyOpen: !st.ui.historyOpen } })),
					}, (state.ui.historyOpen ? "▾ " : "▸ ") + t("historyTitle") + " (" + state.archived.length + ")"),
					state.ui.historyOpen ? h("div", { key: "list", className: "tkc-history-list" }, history.length === 0
						? h("div", { className: "tkc-empty" }, t("historyEmpty"))
						: history.map((c) => hs("div", { className: "tkc-hist-row", key: c.id }, [
							h("span", { key: "d", className: classList("tkc-dot", STATUS_CLASS[effectiveStatusOf(c, env.statusBySession) || c.status] || "tkc-dot-pending") }),
							h("span", { key: "t", className: "tkc-hist-title", title: c.title }, c.title),
							h("button", { type: "button", key: "r", onClick: () => restoreCard(c.id) }, t("btnRestore")),
							h("button", { type: "button", key: "p", onClick: () => purgeCard(c.id) }, t("btnPurge")),
						]))) : null,
				]),
				modifyCard ? h("div", { key: "modal", className: "tkc-modal-mask", onClick: () => setModifyCard(null) },
					h("div", { onClick: (e) => e.stopPropagation() }, h(ParamPanel, { card: modifyCard, t: t, onClose: () => setModifyCard(null) }))) : null,
				env.toasts.length > 0 ? h("div", { key: "toasts", className: "tkc-toasts" }, env.toasts.map((x) =>
					h("div", { key: x.id, className: classList("tkc-toast", x.kind === "error" && "tkc-toast-error", x.kind === "ok" && "tkc-toast-ok") },
						t(x.textKey) + (x.detail ? ": " + x.detail : "")))) : null,
			]);
		}

		/** Right-sidebar tab chip: title plus the live pending count. */
		function TaskCardsTabTitle(props) {
			const t = typeof props.t === "function" ? props.t : (k) => k;
			const state = useStore();
			let pending = 0;
			for (const c of state.cards) if (c.status === "pending") pending++;
			return h("span", { className: "tkc-tab-title", title: t("tabTitle") }, pending > 0 ? t("tabTitle") + " (" + pending + ")" : t("tabTitle"));
		}
		//#endregion

		//#region locale
		const zh = {
	drawerTitle: "待办任务",
	tabTitle: "待办任务",
	guideTitle: "待办任务",
	guideDesc: "把待办变成可派发的任务：执行、定时、顺序执行与历史",
	inputPlaceholder: "输入待办，回车创建任务；! 前缀立即执行",
	addCard: "创建任务",
	empty: "暂无待办任务",
	historyTitle: "历史",
	historyEmpty: "无历史记录",
	btnEdit: "编辑", btnModify: "修改", btnRun: "执行", btnUp: "上移", btnDown: "下移",
	btnSave: "保存", btnCancel: "取消", btnRestore: "恢复", btnPurge: "删除",
	editTitle: "标题", editPrompt: "派发指令（发给模型的内容）",
	wsMissing: "未设工作区", wsGone: "工作区不存在", wsGoneHint: "目标工作区已被删除，请重新设置",
	sessionNew: "执行时新建",
	creatorBadge: "建卡：{title}", creatorBadgeTitle: "会话：{id}｜创建：{time}",
	pinTitle: "将当前输入框文本转为待办（不发送）", pinLabel: "📌 转待办",
	seqOn: "顺序执行开", seqOff: "顺序执行",
	seqHint: "开启后按优先级逐张派发，前一张轮次结束后才派发下一张",
	autoCaptureOn: "采集开", autoCaptureOff: "采集关",
	autoCaptureHint: "开启后本标签页会话的待办清单会自动转为卡片（默认关闭）",
	paramTitle: "修改待办任务", paramWorkspace: "工作区", paramSession: "会话", paramNone: "（不指定）",
	paramSessionNew: "执行时新建会话", paramSchedule: "定时",
	paramQuick30m: "+30分", paramQuick1h: "+1时", paramTomorrow9: "明天9:00", paramScheduleClear: "清除定时",
	paramInSeq: "参与顺序执行", paramTargetLocked: "仅在待执行状态可修改目标",
	toastCardAdded: "已创建待办任务", toastDraftEmpty: "输入框没有可转待办的文本",
	toastNoWorkspace: "未设置工作区：请先在修改面板选择工作区",
	toastWorkspaceGone: "目标工作区已不存在，请重新设置",
	toastScheduleDead: "定时到期但目标失效，已转失败，请重新设置",
	toastDispatchFailed: "派发失败", toastNoService: "服务不可用，稍后重试",
	toastSessionGone: "原会话已失效，将改在工作区新建会话执行", toastWsHealed: "已按会话实际归属修正工作区", btnDelete: "删除", toastDeleted: "已删除待办任务", toastDeletedLive: "已删除待办任务（不影响已派发的会话）",
	toastSeqStopped: "连续失败过多，顺序执行已停止", toastBadTime: "无效的时间",
	limitCards: "活动任务已达上限（500），请先清理历史",
	"status.pending": "待执行", "status.queued": "已入列", "status.running": "运行中",
	"status.done": "已完成", "status.failed": "失败", "status.cancelled": "已取消", "status.stale": "清单已移除",
	"src.agent-todo": "来自待办清单", "src.composer-pinned": "来自输入框固定",
	"src.agent-notify": "会话通知",
	"toastNoticeCard": "已按会话通知创建待办任务",
	"toastNoticeTarget": "通知目标会话未找到，请手动指定",
	"toastTaskDeleted": "已删除待办任务",
	"src.panel-input": "手动输入", "src.import": "导入",
};

		const en = {
	drawerTitle: "Todo Tasks",
	tabTitle: "Todo Tasks",
	guideTitle: "Todo Tasks",
	guideDesc: "Turn todos into dispatchable tasks: run, schedule, sequential runs and history",
	inputPlaceholder: "Type a todo, Enter to create a task; ! prefix runs now",
	addCard: "Add",
	empty: "No todo tasks yet",
	historyTitle: "History",
	historyEmpty: "No history",
	btnEdit: "Edit", btnModify: "Modify", btnRun: "Run", btnUp: "Move up", btnDown: "Move down",
	btnSave: "Save", btnCancel: "Cancel", btnRestore: "Restore", btnPurge: "Delete",
	editTitle: "Title", editPrompt: "Dispatch prompt (sent to the model)",
	wsMissing: "No workspace", wsGone: "Workspace gone", wsGoneHint: "Target workspace was deleted; set it again",
	sessionNew: "New on run",
	creatorBadge: "by {title}", creatorBadgeTitle: "session: {id} | created: {time}",
	pinTitle: "Save the current composer draft as a todo (does not send)", pinLabel: "📌 To todo",
	seqOn: "Seq on", seqOff: "Sequential",
	seqHint: "Dispatch cards one by one in priority order; next starts after the previous turn ends",
	autoCaptureOn: "Collect on", autoCaptureOff: "Collect off",
	autoCaptureHint: "When on, this tab's own session todos are turned into cards automatically (off by default)",
	paramTitle: "Modify todo task", paramWorkspace: "Workspace", paramSession: "Session", paramNone: "(none)",
	paramSessionNew: "Create session on run", paramSchedule: "Schedule",
	paramQuick30m: "+30m", paramQuick1h: "+1h", paramTomorrow9: "Tomorrow 9:00", paramScheduleClear: "Clear schedule",
	paramInSeq: "Join sequential run", paramTargetLocked: "Target is editable only while pending",
	toastCardAdded: "Todo task created", toastDraftEmpty: "No draft text to pin",
	toastNoWorkspace: "No workspace set: pick one in the modify panel first",
	toastWorkspaceGone: "Target workspace no longer exists; set it again",
	toastScheduleDead: "Schedule due but target invalid; marked failed",
	toastDispatchFailed: "Dispatch failed", toastNoService: "Service unavailable, retry later",
	toastSessionGone: "Original session gone; a new session will be created in the workspace", toastWsHealed: "Workspace badge healed to the session's actual workspace", btnDelete: "Delete", toastDeleted: "Todo task deleted", toastDeletedLive: "Todo task deleted (dispatched session unaffected)",
	toastSeqStopped: "Too many consecutive failures; sequential run stopped", toastBadTime: "Invalid time",
	limitCards: "Active tasks reached the limit (500); clean history first",
	"status.pending": "Pending", "status.queued": "Queued", "status.running": "Running",
	"status.done": "Done", "status.failed": "Failed", "status.cancelled": "Cancelled", "status.stale": "Removed from list",
	"src.agent-todo": "from todo list", "src.composer-pinned": "pinned draft",
	"src.agent-notify": "session notice",
	"toastNoticeCard": "Created a todo task from a session notice",
	"toastNoticeTarget": "Target session not found; pick one manually",
	"toastTaskDeleted": "Todo task deleted",
	"src.panel-input": "typed", "src.import": "imported",
};
		//#endregion

		//#region css
		const CSS = ".tkc-head { display: flex; align-items: center; gap: 8px; padding: 12px 16px 8px 20px; }\n.tkc-head-title { font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary); flex: 1; }\n.tkc-head-count { font-size: 12px; color: var(--dsw-alias-label-tertiary); }\n.tkc-seq-btn { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; padding: 4px 8px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }\n.tkc-seq-btn.tkc-seq-on { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }\n.tkc-seq-count { font-size: 11px; color: var(--dsw-alias-state-success-primary); }\n.tkc-input-row { display: flex; gap: 6px; padding: 0 12px 8px 18px; }\n.tkc-input { flex: 1; font-size: 13px; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }\n.tkc-input:focus { outline: none; border-color: var(--dsw-alias-brand-primary); }\n.tkc-btn-primary { border: 1px solid var(--dsw-alias-brand-primary); background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-primary-inverted); border-radius: 6px; padding: 5px 10px; font-size: 12px; cursor: pointer; }\n.tkc-btn-primary:disabled { opacity: 0.5; cursor: default; }\n.tkc-list { flex: 1; overflow-y: auto; padding: 0 12px 8px 18px; }\n.tkc-list::-webkit-scrollbar { width: 8px; }\n.tkc-list::-webkit-scrollbar-thumb { background: var(--dsw-alias-scrollbar-bg-l2); border-radius: 4px; }\n.tkc-list::-webkit-scrollbar-thumb:hover { background: var(--dsw-alias-scrollbar-hover-l2); }\n.tkc-card { border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; padding: 8px 10px; margin-bottom: 8px; background: var(--dsw-alias-bg-layer-1); }\n.tkc-card:hover { border-color: var(--dsw-alias-border-l3); }\n.tkc-card-dragover { border-color: var(--dsw-alias-brand-primary); }\n.tkc-card-main { display: flex; align-items: center; gap: 8px; }\n.tkc-card-title { font-size: 13px; color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }\n.tkc-when { font-size: 11px; color: var(--dsw-alias-label-tertiary); white-space: nowrap; }\n.tkc-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }\n.tkc-dot-pending { background: var(--dsw-alias-label-dimmed); }\n.tkc-dot-queued { background: var(--dsw-alias-brand-primary); }\n.tkc-dot-running { background: var(--dsw-alias-brand-primary); animation: tkc-pulse 1.2s infinite; }\n.tkc-dot-done { background: var(--dsw-alias-state-success-primary); }\n.tkc-dot-failed { background: var(--dsw-alias-state-error-primary); }\n.tkc-dot-cancelled { background: var(--dsw-alias-label-dimmed); opacity: 0.5; }\n.tkc-dot-stale { background: var(--dsw-alias-state-warn-primary); }\n@keyframes tkc-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }\n.tkc-card-badges { display: flex; align-items: center; gap: 6px; margin-top: 6px; flex-wrap: wrap; }\n.tkc-badge { font-size: 11px; color: var(--dsw-alias-label-secondary); border: 1px solid var(--dsw-alias-border-l2); border-radius: 4px; padding: 1px 6px; max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n.tkc-badge-warn { color: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-primary); }\n.tkc-badge-new { color: var(--dsw-alias-label-tertiary); }\n.tkc-badge-btn { cursor: pointer; background: transparent; }\n.tkc-badge-btn:hover { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }\n.tkc-src { font-size: 10px; color: var(--dsw-alias-label-tertiary); }\n.tkc-card-actions { display: flex; align-items: center; gap: 4px; margin-top: 6px; }\n.tkc-card-actions button { font-size: 11px; padding: 3px 8px; border-radius: 4px; border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }\n.tkc-card-actions button:hover { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }\n.tkc-card-actions button:disabled { opacity: 0.5; cursor: default; }\n.tkc-order-ctl { margin-left: auto; display: inline-flex; gap: 2px; }\n.tkc-edit-title, .tkc-edit-prompt { width: 100%; font-size: 12px; padding: 5px 6px; border-radius: 4px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); margin-bottom: 6px; box-sizing: border-box; }\n.tkc-history { border-top: 1px solid var(--dsw-alias-border-l2); padding: 6px 12px 6px 18px; }\n.tkc-history-toggle { background: transparent; border: none; color: var(--dsw-alias-label-secondary); font-size: 12px; cursor: pointer; padding: 4px 0; }\n.tkc-history-list { max-height: 140px; overflow-y: auto; }\n.tkc-hist-row { display: flex; align-items: center; gap: 6px; padding: 3px 0; }\n.tkc-hist-title { flex: 1; font-size: 12px; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n.tkc-hist-row button { font-size: 11px; border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-tertiary); border-radius: 4px; padding: 2px 6px; cursor: pointer; }\n.tkc-empty { font-size: 12px; color: var(--dsw-alias-label-tertiary); padding: 12px 4px; }\n.tkc-modal-mask { position: fixed; inset: 0; background: rgba(0,0,0,0.25); display: flex; align-items: center; justify-content: center; z-index: 60; }\n.tkc-param { width: 320px; max-width: calc(100vw - 32px); border-radius: 10px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }\n.tkc-param-head { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); }\n.tkc-param-row { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--dsw-alias-label-secondary); }\n.tkc-param-label { width: 48px; flex: none; }\n.tkc-param-row select, .tkc-param-row input[type=\"datetime-local\"] { flex: 1; font-size: 12px; padding: 4px 6px; border-radius: 4px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }\n.tkc-param-quick { display: flex; gap: 4px; flex-wrap: wrap; }\n.tkc-param-quick button { font-size: 11px; border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-secondary); border-radius: 4px; padding: 2px 6px; cursor: pointer; }\n.tkc-param-locked { font-size: 11px; color: var(--dsw-alias-state-warn-primary); }\n.tkc-param-actions { display: flex; justify-content: flex-end; gap: 8px; }\n.tkc-param-actions button { font-size: 12px; padding: 5px 12px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }\n.tkc-toasts { position: absolute; left: 14px; bottom: 10px; display: flex; flex-direction: column; gap: 6px; z-index: 50; }\n.tkc-toast { font-size: 12px; padding: 6px 10px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); max-width: 280px; }\n.tkc-toast-error { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }\n.tkc-toast-ok { border-color: var(--dsw-alias-state-success-primary); }\n.tkc-pin-btn { font-size: 12px; padding: 3px 8px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }\n.tkc-pin-btn:hover { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }\n.tkc-card-del:hover { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }\n.tkc-panel{display:flex;flex-direction:column;height:100%;min-height:0;position:relative;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px;box-sizing:border-box}\n.tkc-tab-title{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:160px;display:inline-block;vertical-align:bottom}\n.tkc-head{padding:12px 12px 8px 12px}\n.tkc-list{padding:0 12px 8px 12px}\n.tkc-input-row{padding:0 12px 8px 12px}\n.tkc-history{padding:6px 12px}\n.tkc-toasts{left:12px}";
		//#endregion

		//#region apply
		function apply(ctx) {
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "ui-taskcards: dictionaries");
			ctx.effect(() => {
				const style = document.createElement("style");
				style.setAttribute("data-plugin", "dsh-ui-taskcards");
				style.setAttribute("data-plugin-css", "dsh-ui-taskcards/taskcards.css");
				style.textContent = CSS;
				document.head.appendChild(style);
				return () => style.remove();
			}, "ui-taskcards: style");
			// Scheme B: native right-sidebar tab through the official cross-plugin faces.
			// The tab registry is provided by a bundle that may apply AFTER this one in
			// 0.2.1-rc.5, so a one-shot ctx.get probe loses the race and the tab is gone
			// for the session. Wait on the service via ctx.inject: the callback (re)runs
			// when the face is provided, mirroring dsh-ui-taskpanel's registration.
			if (typeof ctx.inject === "function") {
				ctx.inject(["sidebarRightTabs"], (scope) => {
					const tabs = scope.sidebarRightTabs;
					if (tabs == null || typeof tabs.register !== "function") return;
					const t = typeof ctx.locale.bind === "function" ? ctx.locale.bind(NS) : (k) => k;
					scope.effect(() => tabs.register({
						id: TAB_TYPE_ID,
						kind: TAB_KIND,
						title: () => t("tabTitle"),
						guide: [{
							id: "taskcards",
							order: 20,
							title: () => t("guideTitle"),
							description: () => t("guideDesc"),
						}],
					}), "ui-taskcards: right-sidebar tab type");
					scope.slots.inject("sidebar.right.pane.tab", () => scope.slots.register({
						name: "sidebar.right.pane.tab",
						key: TAB_TYPE_ID,
						locale: NS,
						inject: () => ({ ctx }),
					}, TaskCardsPanel));
					scope.slots.inject("sidebar.right.pane.tab.title", () => scope.slots.register({
						name: "sidebar.right.pane.tab.title",
						key: TAB_TYPE_ID,
						locale: NS,
					}, TaskCardsTabTitle));
				});
			} else {
				// Legacy composition without the ctx.inject DI surface (older hosts and
				// vm test shims): keep the original direct-lookup behavior. Never throws —
				// a missing face simply skips tab registration; the 📌 dock seat is separate.
				const lookup = typeof ctx.get === "function" ? ctx.get : null;
				if (lookup !== null) {
					const tabs = lookup("sidebarRightTabs");
					if (tabs != null && typeof tabs.register === "function") {
						const t = typeof ctx.locale.bind === "function" ? ctx.locale.bind(NS) : (k) => k;
						ctx.effect(() => tabs.register({
							id: TAB_TYPE_ID,
							kind: TAB_KIND,
							title: () => t("tabTitle"),
							guide: [{
								id: "taskcards",
								order: 20,
								title: () => t("guideTitle"),
								description: () => t("guideDesc"),
							}],
						}), "ui-taskcards: right-sidebar tab type");
						ctx.effect(() => ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({
							name: "sidebar.right.pane.tab",
							key: TAB_TYPE_ID,
							locale: NS,
							inject: () => ({ ctx }),
						}, TaskCardsPanel)), "ui-taskcards: right-sidebar tab body");
						ctx.effect(() => ctx.slots.inject("sidebar.right.pane.tab.title", () => ctx.slots.register({
							name: "sidebar.right.pane.tab.title",
							key: TAB_TYPE_ID,
							locale: NS,
						}, TaskCardsTabTitle)), "ui-taskcards: right-sidebar tab title");
					}
				}
			}
			try {
				ctx.slots.inject("conversation.composer.dock", () => ctx.slots.register({
					name: "conversation.composer.dock",
					id: "taskcards-pin",
					order: 20,
					locale: NS,
					inject: () => ({}),
				}, PinButton));
			} catch (_) {
				// dock seat unavailable in this composition — degrade to panel-input only
			}
		}
		//#endregion

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
