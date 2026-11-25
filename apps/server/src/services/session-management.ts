import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type {
  ManagedSessionTarget, SessionManagementEntry, SessionManagementOperation,
  SessionManagementReadPendingReason, SessionManagementReadRefresh,
  SessionManagementReconciliation, SharedSessionManagement,
} from "@agent-orchestrator/shared";
import { writeDurableJson } from "./durable-json.js";
import { observedReadReplies, type NativeSessionReadObservation, type NativeSessionReadResult } from "./session-read-context.js";

type OperationReceipt = {
  fingerprint: string;
  status: "done" | "unknown" | "rejected";
  windowId?: string;
  retainUntil?: number;
  rejection?: string;
};
type State = {
  version: 1;
  domain: string;
  revision: number;
  entries: Record<string, SessionManagementEntry>;
  operations: Record<string, OperationReceipt>;
  windows: Array<{ id: string; expiresAt: number }>;
};
const key = (v: ManagedSessionTarget) => JSON.stringify([v.namespace, v.kind, v.id]);
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const conflict = (message: string): never => { throw Object.assign(new Error(message), { statusCode: 409 }); };
const MAX_NATIVE_READS = 4;
const MAX_LIVE_OPERATIONS = 8192;
const MAX_RETAINED_RECEIPTS = 2048;
const RECEIPT_TTL_MS = 7 * 24 * 60 * 60_000;

/** Small management metadata only. No message body, draft, capability or auth token is stored. */
export class SessionManagement {
  private state: State = { version: 1, domain: randomUUID(), revision: 0, entries: {}, operations: {}, windows: [] };
  private loaded = false;
  private serial: Promise<unknown> = Promise.resolve();
  private reconciling = 0;
  private readRefreshes = new Map<string, Promise<SessionManagementReadRefresh>>();
  constructor(private options: {
    file?: string;
    accountScope?: () => Promise<string | null>;
    nativeRead?: (target: ManagedSessionTarget, expectedRevision: string, operation: "read" | "unread", scope?: string) => Promise<void>;
    observeNativeRead?: (target: ManagedSessionTarget, replyIds: readonly string[]) => Promise<NativeSessionReadResult>;
    verifyNativeRead?: (target: ManagedSessionTarget, observation: NativeSessionReadObservation) => Promise<boolean>;
    verifyTarget?: (target: ManagedSessionTarget) => Promise<void>;
  } = {}) {}
  private run<T>(work: () => Promise<T>): Promise<T> { const result = this.serial.then(async () => { await this.load(); return work(); }); this.serial = result.catch(() => {}); return result; }
  private async load() {
    if (this.loaded) return;
    if (this.options.file) try {
      const saved = JSON.parse(await readFile(this.options.file, "utf8"));
      if (saved?.version !== 1 || typeof saved.domain !== "string" || !Number.isSafeInteger(saved.revision) || !saved.entries || !saved.operations || Array.isArray(saved.entries) || Array.isArray(saved.operations)) throw new Error("会话管理记录损坏，禁止覆盖");
      this.state = { ...saved, windows: saved.windows ?? [] };
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    this.loaded = true;
  }
  private async save(next: State) { if (this.options.file) await writeDurableJson(this.options.file, next); this.state = next; }
  private codexNamespace(account: string) { return hash(`${this.state.domain}\0${account}`); }
  private async namespaces(): Promise<SharedSessionManagement["namespaces"]> {
    const base = hash(this.state.domain);
    const account = await this.options.accountScope?.();
    return { cc: base, acp: base, codex: account ? this.codexNamespace(account) : null };
  }
  private publicState(namespaces: SharedSessionManagement["namespaces"]): SharedSessionManagement {
    return { revision: this.state.revision, operationWindow: this.state.windows.at(-1)!, namespaces, entries: Object.values(this.state.entries).filter(e => e.namespace === namespaces[e.kind]).map(e => structuredClone(e)) };
  }
  private receiptExpiry(receipt: OperationReceipt, expiries: Map<string, number>) {
    if (receipt.status === "unknown") return 0;
    const windowExpiry = expiries.get(receipt.windowId ?? "");
    return receipt.retainUntil ?? (windowExpiry === undefined ? 0 : windowExpiry + RECEIPT_TTL_MS);
  }
  private receipt(operationId: string) {
    if (!Object.hasOwn(this.state.operations, operationId)) return undefined;
    const receipt = this.state.operations[operationId];
    const expiries = new Map(this.state.windows.map(window => [window.id, window.expiresAt]));
    if ((expiries.get(receipt.windowId ?? "") ?? 0) > Date.now() ||
        this.receiptExpiry(receipt, expiries) > Date.now()) return receipt;
    return undefined;
  }
  private async window() {
    const now = Date.now();
    const live = this.state.windows.filter(window => window.expiresAt > now);
    const removed = live.length !== this.state.windows.length;
    const current = live.at(-1);
    if (!current || current.expiresAt - now < 60_000) live.push({ id: randomUUID(), expiresAt: now + 10 * 60_000 });
    if (removed || live.length !== this.state.windows.length) {
      const expiries = new Map(this.state.windows.map(window => [window.id, window.expiresAt]));
      const ids = new Set(live.map(window => window.id));
      const active: Array<[string, OperationReceipt]> = [];
      const retained: Array<[string, OperationReceipt]> = [];
      for (const [id, receipt] of Object.entries(this.state.operations)) {
        if (receipt.windowId && ids.has(receipt.windowId)) active.push([id, receipt]);
        else {
          const retainUntil = this.receiptExpiry(receipt, expiries);
          if (retainUntil > now) retained.push([id, { ...receipt, retainUntil }]);
        }
      }
      retained.sort((a, b) => b[1].retainUntil! - a[1].retainUntil!);
      await this.save({ ...this.state, windows: live, operations: Object.fromEntries(
        [...active, ...retained.slice(0, MAX_RETAINED_RECEIPTS)],
      ) });
    }
    return this.state.windows.at(-1)!;
  }
  snapshot() { return this.run(async () => { await this.window(); return this.publicState(await this.namespaces()); }); }
  private async nativeObservation(target: ManagedSessionTarget, replyIds: readonly string[]): Promise<NativeSessionReadResult> {
    if (!this.options.observeNativeRead) return { reason: "native-unavailable" };
    try { return await this.options.observeNativeRead(target, replyIds); }
    catch { return { reason: "native-unavailable" }; }
  }

  async reconcile(input: SessionManagementOperation): Promise<SessionManagementReconciliation> {
    const { operationId, windowId, target, action } = input;
    const identity = { operationId, windowId, target };
    const unresolved = (reason: SessionManagementReadPendingReason): SessionManagementReconciliation =>
      ({ ...identity, outcome: "unresolved", reason });
    if (this.reconciling >= MAX_NATIVE_READS) return unresolved("busy");
    this.reconciling++;
    try {
      if (!this.loaded) await this.run(async () => {});
      const account = target.kind === "codex" ? await this.options.accountScope?.() : undefined;
      if (target.kind === "codex" && !account) return unresolved("account-unavailable");
      const namespace = account ? this.codexNamespace(account) : hash(this.state.domain);
      if (target.namespace !== namespace) return unresolved("account-changed");
      const targetKey = key(target);
      const entry = this.state.entries[targetKey];
      const receipt = this.receipt(operationId);
      if (receipt) {
        if (receipt.fingerprint !== hash(JSON.stringify(input)))
          return { ...identity, outcome: "rejected", reason: "intent-mismatch" };
        if (receipt.status === "done")
          return { ...identity, outcome: "acknowledged", reason: "receipt", ...(entry ? { entry: structuredClone(entry) } : {}) };
        if (receipt.status === "rejected")
          return { ...identity, outcome: "rejected", reason: "precondition" };
      }
      if (action.type === "pin") {
        const revision = entry?.pinRevision ?? 0;
        if (entry && revision > action.expectedRevision && entry.pinned === action.value &&
            (action.title === undefined || action.title === entry.title) &&
            (action.cwd === undefined || action.cwd === entry.cwd))
          return { ...identity, outcome: "satisfied", reason: "current-state" };
        if (revision > action.expectedRevision)
          return { ...identity, outcome: "superseded", reason: "pin-changed" };
        if (!this.state.windows.some(window => window.id === windowId && window.expiresAt > Date.now()))
          return { ...identity, outcome: "rejected", reason: "precondition" };
      }
      if (action.type !== "read" && action.type !== "complete") return unresolved("insufficient-evidence");
      const recorded = entry?.completed.some(reply => reply.id === action.replyId);
      if (action.type === "complete" && recorded)
        return { ...identity, outcome: "satisfied", reason: "current-state" };
      if (action.type === "read") {
        const manualRevision = entry?.manualUnreadRevision ?? 0;
        if (manualRevision > action.manualUnreadRevision)
          return { ...identity, outcome: "superseded", reason: "manual-unread" };
        if (manualRevision !== action.manualUnreadRevision)
          return unresolved("insufficient-evidence");
      }
      if (target.kind !== "codex") return action.type === "read" && entry?.read.includes(action.replyId)
        ? { ...identity, outcome: "satisfied", reason: "current-state" }
        : unresolved("insufficient-evidence");
      // The current position can prove the desired result for a legacy intent.
      // A captured revision is required only to dispatch a native write.
      const observed = await this.nativeObservation(target, [action.replyId]);
      if ("reason" in observed) return unresolved(observed.reason);
      if (observed.account !== account) return unresolved("account-changed");
      // The native read ran outside the write queue. A concurrent management
      // write invalidates the proof, even if it returned the same visible value.
      const latest = this.state.entries[targetKey];
      const latestReceipt = this.receipt(operationId);
      const unchanged = latest?.revision === entry?.revision &&
        latestReceipt?.status === receipt?.status &&
        latestReceipt?.fingerprint === receipt?.fingerprint;
      if (!unchanged) return unresolved("state-changed");
      if (!observedReadReplies(observed).has(action.replyId))
        return unresolved(observed.firstUnread !== "threadStart" && !observed.turns.some(turn => turn.id === action.replyId)
          ? "reply-unverified" : "insufficient-evidence");
      if (recorded && !entry?.read.includes(action.replyId))
        return unresolved("shared-read-stale");
      return { ...identity, outcome: "satisfied", reason: "current-state" };
    } finally {
      this.reconciling--;
    }
  }

  refreshReadState(target: ManagedSessionTarget, expectedRevision: number): Promise<SessionManagementReadRefresh> {
    const refreshKey = JSON.stringify([key(target), expectedRevision]);
    const existing = this.readRefreshes.get(refreshKey);
    if (existing) return existing;
    if (this.reconciling >= MAX_NATIVE_READS)
      return Promise.resolve({ target, outcome: "unresolved", reason: "busy" });
    this.reconciling++;
    const refresh = this.refreshSharedReadState(target, expectedRevision).finally(() => {
      this.reconciling--;
      this.readRefreshes.delete(refreshKey);
    });
    this.readRefreshes.set(refreshKey, refresh);
    return refresh;
  }

  private async refreshSharedReadState(target: ManagedSessionTarget, expectedRevision: number): Promise<SessionManagementReadRefresh> {
    const unresolved = (reason: SessionManagementReadPendingReason): SessionManagementReadRefresh =>
      ({ target, outcome: "unresolved", reason });
    if (target.kind !== "codex" || !this.options.verifyNativeRead) return unresolved("native-unavailable");
    if (!this.loaded) await this.run(async () => {});
    const account = await this.options.accountScope?.();
    if (!account) return unresolved("account-unavailable");
    if (target.namespace !== this.codexNamespace(account)) return unresolved("account-changed");
    const targetKey = key(target);
    const entry = this.state.entries[targetKey];
    if (!entry || entry.revision !== expectedRevision) return unresolved("state-changed");
    const unread = entry.completed.filter(reply => !entry.read.includes(reply.id)).map(reply => reply.id);
    if (!unread.length) return { target, outcome: "unchanged" };
    const observed = await this.nativeObservation(target, unread);
    if ("reason" in observed) return unresolved(observed.reason);
    if (observed.account !== account) return unresolved("account-changed");
    const proven = observedReadReplies(observed);
    const read = unread.filter(id => proven.has(id));
    if (!read.length) return { target, outcome: "unchanged" };
    return this.run(async () => {
      const current = this.state.entries[targetKey];
      if (current?.revision !== expectedRevision) return unresolved("state-changed");
      // The native observation ran outside the write queue. Fence the current
      // native read position again before publishing any shared metadata.
      try {
        if (!(await this.options.verifyNativeRead!(target, observed))) return unresolved("state-changed");
      } catch {
        return unresolved("native-unavailable");
      }
      const updated = { ...current, revision: current.revision + 1, read: [...current.read, ...read] };
      await this.save({
        ...this.state, revision: this.state.revision + 1,
        entries: { ...this.state.entries, [targetKey]: updated },
      });
      return { target, outcome: "updated" };
    });
  }

  apply(input: SessionManagementOperation): Promise<SharedSessionManagement & { operationStatus: "done" | "unknown" }> {
    return this.run(async () => {
      const currentWindow = await this.window();
      // Omission is for isolated service fixtures only. HTTP requires the token.
      const windowId = input.windowId ?? (this.options.file ? "" : currentWindow.id);
      if (!this.state.windows.some(window => window.id === windowId && window.expiresAt > Date.now())) conflict("此管理操作窗口已失效，请核对最新状态；旧操作不能自动重发");
      const namespaces = await this.namespaces();
      if (input.target.namespace !== namespaces[input.target.kind]) conflict("账号或管理范围已变化，请查看当前会话后重试");
      const fingerprint = hash(JSON.stringify(input));
      const existing = this.receipt(input.operationId);
      if (existing) {
        if (existing.fingerprint !== fingerprint) conflict("同一操作标识不能用于不同内容");
        if (existing.status === "rejected") return conflict(existing.rejection ?? "原操作的前置条件已失效");
        return { ...this.publicState(namespaces), operationStatus: existing.status };
      }
      const liveWindows = new Set(this.state.windows.map(window => window.id));
      if (Object.values(this.state.operations).filter(receipt => receipt.windowId && liveWindows.has(receipt.windowId)).length >= MAX_LIVE_OPERATIONS)
        conflict("当前操作窗口繁忙，请在窗口到期后核对状态；旧操作不会重复执行");
      const targetKey = key(input.target);
      const previous = this.state.entries[targetKey];
      if (!previous && Object.keys(this.state.entries).length >= 2048) conflict("管理记录已达资源上限，请先整理已有记录");
      await this.options.verifyTarget?.(input.target);
      if ((await this.namespaces())[input.target.kind] !== input.target.namespace) conflict("账号或管理范围在核对期间变化，本次管理操作尚未保存");
      const next = structuredClone(this.state);
      const entry = next.entries[targetKey] ??= { ...input.target, revision: 0, pinRevision: 0, pinned: false, manualUnreadRevision: 0, completed: [], read: [] };
      const action = input.action;
      const reject = async (message: string): Promise<never> => {
        await this.save({
          ...this.state,
          operations: { ...this.state.operations, [input.operationId]: {
            fingerprint, windowId, status: "rejected", rejection: message, retainUntil: Date.now() + RECEIPT_TTL_MS,
          } },
        });
        return conflict(message);
      };
      if (input.target.kind === "codex" && (action.type === "read" || action.type === "unread") && this.options.nativeRead &&
          (typeof action.nativeReadRevision !== "string" || !action.nativeReadRevision || typeof action.nativeScope !== "string" || !action.nativeScope))
        return reject("原生已读操作必须携带实际观察时捕获的revision与scope，请重新查看对应回复");
      switch (action.type) {
        case "pin":
          if (action.expectedRevision !== entry.pinRevision) return reject("置顶状态已被其他设备修改，请查看最新状态后重试");
          entry.pinned = action.value; entry.pinRevision++;
          if (action.title !== undefined) entry.title = action.title;
          if (action.cwd !== undefined) entry.cwd = action.cwd;
          break;
        case "complete":
          if (!entry.completed.some(reply => reply.id === action.replyId)) {
            entry.completed.push({ id: action.replyId, at: Date.now() });
            entry.completed = entry.completed.slice(-32);
            entry.read = entry.read.filter(id => entry.completed.some(reply => reply.id === id));
          }
          break;
        case "read": {
          if (action.manualUnreadRevision !== entry.manualUnreadRevision) return reject("未读状态已被其他设备修改，需要重新确认可见回复");
          const index = entry.completed.findIndex(reply => reply.id === action.replyId);
          if (index < 0) return reject("对应回复尚未确认，请等待会话同步");
          entry.read = [...new Set([...entry.read, ...entry.completed.slice(0, index + 1).map(reply => reply.id)])];
          break;
        }
        case "unread":
          entry.manualUnreadRevision++;
          entry.read = entry.read.filter(id => id !== entry.completed.at(-1)?.id);
          break;
      }
      entry.revision++; next.revision++;
      const needsNative = input.target.kind === "codex" && (action.type === "read" || action.type === "unread") && action.nativeReadRevision !== undefined;
      if (needsNative) {
        if (!this.options.nativeRead) return reject("当前运行服务无法确认原生已读协议，请升级后重试");
        // Record uncertainty before a native CAS. Lost acknowledgements must not
        // replay a read against a newer transcript or a later manual-unread intent.
        const uncertain = structuredClone(this.state);
        uncertain.operations[input.operationId] = { fingerprint, status: "unknown", windowId };
        await this.save(uncertain);
        await this.options.nativeRead!(input.target, action.nativeReadRevision!, action.type as "read" | "unread", action.nativeScope);
        if ((await this.namespaces())[input.target.kind] !== input.target.namespace) conflict("账号在原生已读确认期间变化，结果保留待核对，不发布到新账号");
      }
      next.operations[input.operationId] = { fingerprint, status: "done", windowId, retainUntil: Date.now() + RECEIPT_TTL_MS };
      await this.save(next);
      return { ...this.publicState(namespaces), operationStatus: "done" };
    });
  }
}
