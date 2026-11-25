import type {
  ManagedSessionKind,
  ManagedSessionTarget,
  SessionManagementAction,
  SessionManagementEntry,
  SessionManagementOperation,
  SessionManagementReadPendingReason,
  SessionManagementReadRefresh,
  SessionManagementReconciliation,
  SharedSessionManagement,
} from "@agent-orchestrator/shared";
import { managedSessionKey } from "@agent-orchestrator/shared";
import { v4 as randomUUID } from "uuid";
import {
  beginConnectionCheck, connectionCheckFailed, connectionCheckSucceeded,
  reportManagementReconciliation, SessionSyncError,
} from "./sessionConnectionDiagnostics";

export const MANAGEMENT_OPERATION_PREFIX =
  "kanban.session.management.operation.";
export const MANAGEMENT_CONFIRMATION_PREFIX =
  "kanban.session.management.confirmed.";
export interface PendingManagementOperation extends SessionManagementOperation {
  windowId: string;
  expiresAt: number;
  createdAt: number;
  state: "pending" | "unknown" | "blocked";
  error?: string;
}
type JournalStorage = Pick<
  Storage,
  "length" | "key" | "getItem" | "setItem" | "removeItem"
>;
type Options = {
  storage: JournalStorage;
  fetch?: typeof fetch;
  apply?: (snapshot: SharedSessionManagement) => void;
  error?: (message: string) => void;
  success?: () => void;
  selectedCodexThread?: () => string | null;
};
export interface ManagementConfirmation {
  namespace: string;
  entry?: SessionManagementEntry;
}
type SavedConfirmation = ManagementConfirmation & {
  version: 1;
  operationId: string;
  intent: string;
  target: SessionManagementOperation["target"];
  at: number;
};
const confirmationIntent = (op: SessionManagementOperation) =>
  JSON.stringify({
    windowId: op.windowId,
    target: op.target,
    action: op.action,
  });
const MANAGEMENT_ENDPOINT = "/api/session/management";
const RECONCILE_PER_PASS = 2;
const RECONCILE_RETRY_MS = [6_000, 18_000, Infinity];
const READ_CHECK_LIMIT = 32;
const transientReadReasons = new Set(["busy", "state-changed", "native-unavailable"]);
const reconciliationReasons = {
  acknowledged: ["receipt"],
  satisfied: ["current-state"],
  rejected: ["intent-mismatch", "precondition"],
  superseded: ["pin-changed", "manual-unread", "reply-changed"],
  unresolved: ["account-unavailable", "account-changed", "native-unavailable", "state-changed", "insufficient-evidence", "reply-unverified", "shared-read-stale", "busy"],
};
const reviewMessages: Record<SessionManagementReadPendingReason, string> = {
  "account-unavailable": "暂时无法核实原账号，已保留旧操作",
  "account-changed": "账号范围已变化，已保留旧操作",
  "native-unavailable": "暂时无法读取原生已读状态，已保留旧操作",
  "state-changed": "核对期间会话状态有变化，已保留旧操作",
  "insufficient-evidence": "当前状态不足以确认这条旧操作，记录已保留",
  "reply-unverified": "在最近的原生轮次中未核实原回复",
  "shared-read-stale": "原生已读，正在核对看板的读状态",
  busy: "共享管理核对繁忙，稍后重试",
};

function validSnapshot(value: any): value is SharedSessionManagement {
  return (
    Number.isSafeInteger(value?.revision) &&
    value.revision >= 0 &&
    typeof value.operationWindow?.id === "string" &&
    Number.isFinite(value.operationWindow.expiresAt) &&
    value.namespaces &&
    ["codex", "cc", "acp"].every(
      (k) =>
        value.namespaces[k] === null || typeof value.namespaces[k] === "string",
    ) &&
    Array.isArray(value.entries) &&
    value.entries.length <= 2048 &&
    value.entries.every(
      (e: any) =>
        ["codex", "cc", "acp"].includes(e?.kind) &&
        typeof e.id === "string" &&
        typeof e.namespace === "string" &&
        Number.isSafeInteger(e.revision) &&
        Number.isSafeInteger(e.pinRevision) &&
        Number.isSafeInteger(e.manualUnreadRevision) &&
        typeof e.pinned === "boolean" &&
        Array.isArray(e.completed) &&
        e.completed.length <= 32 &&
        e.completed.every(
          (r: any) => typeof r?.id === "string" && Number.isFinite(r.at),
        ) &&
        Array.isArray(e.read) &&
        e.read.length <= 32 &&
        e.read.every((id: unknown) => typeof id === "string"),
    )
  );
}
const matches = (
  entry: SessionManagementEntry,
  op: SessionManagementOperation,
) =>
  entry.namespace === op.target.namespace &&
  entry.kind === op.target.kind &&
  entry.id === op.target.id;
const hasRequiredReadProof = (kind: ManagedSessionKind, action: SessionManagementAction) =>
  kind !== "codex" || (action.type !== "read" && action.type !== "unread") ||
  (typeof action.nativeReadRevision === "string" && !!action.nativeReadRevision &&
    typeof action.nativeScope === "string" && !!action.nativeScope);

/** Durable metadata intentions only. Each intent owns a storage key, so two
 * pages cannot erase each other's journal with a read/modify/write of one map.
 * The server-issued window and namespace are captured once and never rebased.
 */
export class SessionManagementSync {
  private snapshot?: SharedSessionManagement;
  private running?: Promise<void>;
  private controller?: AbortController;
  private stopped = false;
  private lastPublished?: string;
  private confirmed = new Map<string, ManagementConfirmation>();
  private issued = new Map<string, PendingManagementOperation>();
  private reconcileAttempts = new Map<string, { count: number; nextAt: number; revision?: number }>();
  private readChecks = new Map<string, { target: ManagedSessionTarget; retried: boolean }>();
  private checkedSelection?: string;
  private snapshotFailed = false;
  private fetcher: typeof fetch;
  constructor(private options: Options) {
    const fetcher = options.fetch ?? fetch;
    // Native Window.fetch rejects an unrelated class instance as its receiver.
    this.fetcher = (input, init) => fetcher(input, init);
  }

  pending(): PendingManagementOperation[] {
    const result: PendingManagementOperation[] = [];
    const storage = this.options.storage;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key?.startsWith(MANAGEMENT_OPERATION_PREFIX)) continue;
      const raw = storage.getItem(key);
      if (!raw || raw.length > 20_000)
        throw new Error("会话管理操作记录无效，已保留等待核对");
      let op: PendingManagementOperation;
      try {
        op = JSON.parse(raw);
      } catch {
        throw new Error("会话管理操作记录无法读取，已保留等待核对");
      }
      if (
        !op?.operationId ||
        key !== MANAGEMENT_OPERATION_PREFIX + op.operationId ||
        !op.target ||
        !op.action ||
        !["pending", "unknown", "blocked"].includes(op.state) ||
        typeof op.windowId !== "string" ||
        !Number.isFinite(op.expiresAt) ||
        !Number.isFinite(op.createdAt) ||
        !["codex", "cc", "acp"].includes(op.target.kind) ||
        typeof op.target.namespace !== "string" ||
        typeof op.target.id !== "string"
      )
        throw new Error("会话管理操作记录无效，已保留等待核对");
      result.push(op);
      if (result.length > 256)
        throw new Error("待核对的会话管理操作过多，请先处理同步提示");
    }
    return result.sort(
      (a, b) =>
        a.createdAt - b.createdAt || a.operationId.localeCompare(b.operationId),
    );
  }
  private save(op: PendingManagementOperation) {
    try {
      this.options.storage.setItem(
        MANAGEMENT_OPERATION_PREFIX + op.operationId,
        JSON.stringify(op),
      );
    } catch {
      throw new Error("无法保存会话管理操作，尚未发送，请检查浏览器存储");
    }
  }
  projection(): SharedSessionManagement | undefined {
    if (!this.snapshot) return;
    const value = structuredClone(this.snapshot);
    for (const op of this.pending()) {
      if (
        op.state !== "pending" ||
        op.target.namespace !== value.namespaces[op.target.kind] ||
        !hasRequiredReadProof(op.target.kind, op.action)
      )
        continue;
      let entry = value.entries.find((e) => matches(e, op));
      if (!entry) {
        entry = {
          ...op.target,
          revision: 0,
          pinRevision: 0,
          pinned: false,
          manualUnreadRevision: 0,
          completed: [],
          read: [],
        };
        value.entries.push(entry);
      }
      const a = op.action;
      if (a.type === "pin" && a.expectedRevision === entry.pinRevision) {
        entry.pinned = a.value;
        entry.pinRevision++;
        if (a.title !== undefined) entry.title = a.title;
        if (a.cwd !== undefined) entry.cwd = a.cwd;
      } else if (
        a.type === "complete" &&
        !entry.completed.some((r) => r.id === a.replyId)
      ) {
        entry.completed.push({ id: a.replyId, at: op.createdAt });
        entry.completed = entry.completed.slice(-32);
      } else if (a.type === "unread") {
        entry.manualUnreadRevision++;
        entry.read = entry.read.filter(
          (id) => id !== entry!.completed.at(-1)?.id,
        );
      } else if (
        a.type === "read" &&
        a.manualUnreadRevision === entry.manualUnreadRevision
      ) {
        const index = entry.completed.findIndex((r) => r.id === a.replyId);
        if (index >= 0)
          entry.read = [
            ...new Set([
              ...entry.read,
              ...entry.completed.slice(0, index + 1).map((r) => r.id),
            ]),
          ];
      }
    }
    return value;
  }
  private publish() {
    const projected = this.projection();
    if (!projected) return;
    // Only bounded management metadata is compared; never transcript bodies.
    const signature = JSON.stringify(projected);
    if (signature === this.lastPublished) return;
    this.options.apply?.(projected);
    this.lastPublished = signature;
  }
  record(
    kind: ManagedSessionKind,
    id: string,
    getAction: (entry?: SessionManagementEntry) => SessionManagementAction,
  ) {
    if (!id || id.length > 512) throw new Error("会话目标无效");
    const current = this.projection();
    const namespace = current?.namespaces[kind];
    if (!current || !namespace)
      throw new Error("尚未确认当前账号，操作保留在本机，请连接后重试");
    if (current.operationWindow.expiresAt <= Date.now())
      throw new Error("管理同步状态已过期，请刷新同步状态后重试操作");
    const pending = this.pending();
    const action = getAction(current.entries.find(
      entry => entry.namespace === namespace && entry.kind === kind && entry.id === id,
    ));
    if (!hasRequiredReadProof(kind, action))
      throw new Error("尚未确认原生已读位置，请重新查看对应回复");
    const existing = kind === "codex" && action.type === "read" ? pending.find(op =>
      op.state !== "blocked" && op.target.namespace === namespace && op.target.kind === kind && op.target.id === id &&
      op.action.type === "read" && op.action.replyId === action.replyId &&
      op.action.manualUnreadRevision === action.manualUnreadRevision &&
      op.action.nativeReadRevision === action.nativeReadRevision && op.action.nativeScope === action.nativeScope,
    ) : undefined;
    if (!existing && pending.length >= 256)
      throw new Error("待核对的管理操作过多，请先处理同步提示");
    const op: PendingManagementOperation = existing ?? {
      operationId: randomUUID(),
      windowId: current.operationWindow.id,
      expiresAt: current.operationWindow.expiresAt,
      createdAt: Math.max(
        Date.now(),
        (pending.at(-1)?.createdAt ?? 0) + 1,
      ),
      state: "pending",
      target: { namespace, kind, id },
      action: structuredClone(action),
    };
    this.issued.set(op.operationId, structuredClone(op));
    while (this.issued.size > 256)
      this.issued.delete(this.issued.keys().next().value!);
    if (!existing) this.save(op);
    this.publish();
    return op.operationId;
  }
  dismiss(operationId: string) {
    const operation = this.pending().find(
      (op) => op.operationId === operationId,
    );
    if (!operation || operation.state === "pending")
      throw new Error("正在同步的操作不能忽略，请先等待状态核对");
    this.options.storage.removeItem(MANAGEMENT_OPERATION_PREFIX + operationId);
    this.publish();
  }
  async confirmation(
    operationId: string,
    timeoutMs = 15_000,
  ): Promise<ManagementConfirmation> {
    const expected =
      this.issued.get(operationId) ??
      this.pending().find((op) => op.operationId === operationId);
    const until = Date.now() + timeoutMs;
    while (!this.stopped && Date.now() < until) {
      if (
        expected &&
        this.snapshot?.namespaces[expected.target.kind] !==
          expected.target.namespace
      )
        throw new Error("账号范围已变化，原回执不会应用到新账号");
      const done =
        (expected ? this.readConfirmation(expected) : undefined) ??
        this.confirmed.get(operationId);
      if (done) {
        this.confirmed.delete(operationId);
        this.issued.delete(operationId);
        return done;
      }
      const pending = this.pending().find(
        (op) => op.operationId === operationId,
      );
      if (!pending || pending.state !== "pending")
        throw new Error(pending?.error ?? "操作结果待核对，尚未确认完成");
      await this.syncOnce();
      if (!this.confirmed.has(operationId))
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("操作结果待核对，尚未确认完成");
  }
  private readConfirmation(
    op: PendingManagementOperation,
  ): ManagementConfirmation | undefined {
    const raw = this.options.storage.getItem(
      MANAGEMENT_CONFIRMATION_PREFIX + op.operationId,
    );
    if (raw === null) return;
    if (raw.length > 64 * 1024) throw new Error("管理回执超过读取预算");
    const value = JSON.parse(raw) as SavedConfirmation;
    if (
      value.version !== 1 ||
      value.operationId !== op.operationId ||
      value.intent !== confirmationIntent(op) ||
      value.namespace !== op.target.namespace ||
      value.target?.namespace !== op.target.namespace ||
      value.target?.kind !== op.target.kind ||
      value.target?.id !== op.target.id ||
      !Number.isFinite(value.at)
    )
      throw new Error("管理回执身份或原操作内容不一致，未确认完成");
    if (Date.now() - value.at > 15 * 60_000) return;
    if (this.snapshot?.namespaces[op.target.kind] !== op.target.namespace)
      throw new Error("账号范围已变化，原回执不会应用到新账号");
    if (
      value.entry &&
      (!matches(value.entry, op) ||
        !validSnapshot({
          revision: 0,
          operationWindow: { id: "receipt", expiresAt: 1 },
          namespaces: { codex: null, cc: null, acp: null },
          entries: [value.entry],
        }))
    )
      throw new Error("管理回执目标或修订无效，未确认完成");
    return {
      namespace: value.namespace,
      ...(value.entry ? { entry: value.entry } : {}),
    };
  }
  private saveConfirmation(
    op: PendingManagementOperation,
    confirmation: ManagementConfirmation,
  ) {
    if (this.readConfirmation(op)) return;
    const storage = this.options.storage,
      value: SavedConfirmation = {
        version: 1,
        operationId: op.operationId,
        intent: confirmationIntent(op),
        target: op.target,
        at: Date.now(),
        ...confirmation,
      },
      raw = JSON.stringify(value);
    if (raw.length > 64 * 1024)
      throw new Error("管理回执超过保存预算，原操作保留待核对");
    const rows: Array<{ key: string; at: number; bytes: number }> = [];
    let bytes = 0;
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (!key?.startsWith(MANAGEMENT_CONFIRMATION_PREFIX)) continue;
      const saved = storage.getItem(key);
      if (saved === null) continue;
      if (saved.length > 64 * 1024 || rows.length >= 256)
        throw new Error("管理回执超过核对预算");
      const parsed = JSON.parse(saved);
      if (!Number.isFinite(parsed?.at)) throw new Error("管理回执记录无效");
      rows.push({ key, at: parsed.at, bytes: saved.length });
      bytes += saved.length;
    }
    rows.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
    while (rows.length >= 64 || bytes + raw.length > 512 * 1024) {
      const old = rows.shift();
      if (!old) throw new Error("管理回执超过保存预算");
      storage.removeItem(old.key);
      bytes -= old.bytes;
    }
    // Publish the exact immutable ACK before removing the shared intent. A
    // different page may own the waiting UI, so an in-memory receipt is not enough.
    storage.setItem(MANAGEMENT_CONFIRMATION_PREFIX + op.operationId, raw);
  }
  syncOnce(refreshEvidence = false): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (refreshEvidence) {
      this.reconcileAttempts.clear();
      this.checkedSelection = undefined;
    }
    return (this.running ??= this.sync().finally(() => {
      this.running = undefined;
    }));
  }
  private async requestJson(init: RequestInit, url = MANAGEMENT_ENDPOINT) {
    const response = await this.fetcher(url, {
      ...init,
      cache: "no-store",
      signal: this.controller!.signal,
    });
    const data = await response.json().catch(error => {
      if (!response.ok) return null;
      throw error;
    });
    if (!response.ok)
      throw Object.assign(
        new Error(
          typeof data?.error === "string" ? data.error : "会话管理同步失败",
        ),
          { status: response.status },
      );
    return data;
  }
  private async request(init: RequestInit) {
    const data = await this.requestJson(init);
    if (!validSnapshot(data)) throw new Error("会话管理同步响应不完整");
    return data as SharedSessionManagement & {
      operationStatus?: "done" | "unknown";
    };
  }
  private journalMatches(op: PendingManagementOperation) {
    return this.options.storage.getItem(MANAGEMENT_OPERATION_PREFIX + op.operationId) === JSON.stringify(op);
  }
  private acknowledge(op: PendingManagementOperation, entry?: SessionManagementEntry) {
    const confirmation = { namespace: op.target.namespace, ...(entry ? { entry: structuredClone(entry) } : {}) };
    this.saveConfirmation(op, confirmation);
    this.confirmed.set(op.operationId, confirmation);
    while (this.confirmed.size > 64)
      this.confirmed.delete(this.confirmed.keys().next().value!);
  }
  private operationRequest({ operationId, windowId, target, action }: PendingManagementOperation): RequestInit {
    return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ operationId, windowId, target, action }) };
  }
  private diagnosticFailure(error: unknown) {
    const status = (error as { status?: number } | null)?.status;
    connectionCheckFailed("management", status ? new SessionSyncError("http", status)
      : this.controller?.signal.aborted ? new SessionSyncError("timeout") : error);
  }

  requestReadCheck(threadId: string): boolean {
    const namespace = this.snapshot?.namespaces.codex;
    if (this.stopped || !namespace || !threadId || threadId.length > 512) return false;
    const target: ManagedSessionTarget = { namespace, kind: "codex", id: threadId };
    const targetKey = managedSessionKey(target);
    let reviewing = false;
    for (const op of this.pending()) {
      if (op.state === "pending" || managedSessionKey(op.target) !== targetKey) continue;
      this.reconcileAttempts.delete(op.operationId);
      reviewing = true;
    }
    const entry = this.snapshot!.entries.find(item => managedSessionKey(item) === targetKey);
    if (!entry?.completed.some(reply => !entry.read.includes(reply.id))) return reviewing;
    if (!this.readChecks.has(targetKey) && this.readChecks.size >= READ_CHECK_LIMIT) return reviewing;
    this.readChecks.set(targetKey, { target, retried: false });
    return true;
  }

  private async refreshNativeReadState() {
    if (!this.snapshot || this.controller?.signal.aborted) return;
    const snapshot = this.snapshot;
    const journal = this.pending();
    const selected = this.options.selectedCodexThread?.();
    const entry = selected ? snapshot.entries.find(item => item.kind === "codex" &&
      item.id === selected && item.namespace === snapshot.namespaces.codex) : undefined;
    const selection = entry ? JSON.stringify([entry.namespace, entry.id, entry.revision]) : undefined;
    if (selection !== this.checkedSelection) {
      this.checkedSelection = selection;
      if (entry) this.requestReadCheck(entry.id);
    }
    for (const [targetKey, { target, retried }] of this.readChecks) {
      this.readChecks.delete(targetKey);
      if (target.namespace !== snapshot.namespaces.codex ||
          journal.some(op => op.action.type === "unread" && managedSessionKey(op.target) === targetKey)) continue;
      const current = snapshot.entries.find(item => managedSessionKey(item) === targetKey);
      if (!current?.completed.some(reply => !current.read.includes(reply.id))) continue;
      beginConnectionCheck("management", "read", journal.length, "read-state");
      try {
        const result: SessionManagementReadRefresh = await this.requestJson({
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ target, expectedRevision: current.revision }),
        }, MANAGEMENT_ENDPOINT + "/refresh-read-state");
        if (this.stopped || this.controller?.signal.aborted) return;
        if (!result?.target || managedSessionKey(result.target) !== targetKey ||
            !["updated", "unchanged", "unresolved"].includes(result.outcome))
          throw new SessionSyncError("response");
        if (result.outcome === "updated") {
          const fresh = await this.request({ method: "GET" });
          if (this.stopped || this.controller?.signal.aborted) return;
          this.snapshot = fresh;
          this.publish();
        }
        if (result.outcome === "unresolved" && !retried && transientReadReasons.has(result.reason) &&
            !this.readChecks.has(targetKey) && this.readChecks.size < READ_CHECK_LIMIT)
          this.readChecks.set(targetKey, { target, retried: true });
        connectionCheckSucceeded("management");
      } catch (error) {
        if (!this.stopped) this.diagnosticFailure(error);
      }
      return; // One small native readback per existing synchronization pass.
    }
  }

  private async reconcile() {
    const pending = this.pending();
    const ids = new Set(pending.map(op => op.operationId));
    for (const id of this.reconcileAttempts.keys())
      if (!ids.has(id)) this.reconcileAttempts.delete(id);
    const review = pending.filter(op => op.state !== "pending" &&
      this.snapshot?.namespaces[op.target.kind] === op.target.namespace);
    if (!review.length) return;
    const revisions = new Map(this.snapshot!.entries.map(entry => [managedSessionKey(entry), entry.revision]));
    const ready = review.filter(op => {
      const attempt = this.reconcileAttempts.get(op.operationId);
      return !attempt || attempt.revision !== revisions.get(managedSessionKey(op.target)) || Date.now() >= attempt.nextAt;
    });
    for (const op of ready.slice(0, RECONCILE_PER_PASS)) {
      if (this.stopped || this.controller?.signal.aborted) return;
      if (!this.journalMatches(op)) continue;
      const revision = revisions.get(managedSessionKey(op.target));
      const previous = this.reconcileAttempts.get(op.operationId);
      const count = previous && previous.revision === revision ? previous.count + 1 : 1;
      this.reconcileAttempts.set(op.operationId, { count, revision, nextAt: Date.now() + RECONCILE_RETRY_MS[Math.min(count, RECONCILE_RETRY_MS.length) - 1] });
      beginConnectionCheck("management", "read", pending.length, "reconcile");
      try {
        const result: SessionManagementReconciliation = await this.requestJson(this.operationRequest(op), MANAGEMENT_ENDPOINT + "/reconcile");
        if (this.stopped || this.controller?.signal.aborted) return;
        if (
          result?.operationId !== op.operationId || result.windowId !== op.windowId ||
          !result.target || managedSessionKey(result.target) !== managedSessionKey(op.target) ||
          !Object.hasOwn(reconciliationReasons, result.outcome) ||
          !reconciliationReasons[result.outcome].includes(result.reason) ||
          (result.outcome === "acknowledged" && result.entry &&
            (!matches(result.entry, op) || !validSnapshot({ ...this.snapshot, entries: [result.entry] })))
        )
          throw new SessionSyncError("response");
        if (!this.journalMatches(op)) continue;
        if (result.outcome === "unresolved") {
          const error = reviewMessages[result.reason];
          if (op.error !== error) this.save({ ...op, error });
          if (result.reason === "shared-read-stale" && this.readChecks.size < READ_CHECK_LIMIT)
            this.readChecks.set(managedSessionKey(op.target), { target: op.target, retried: false });
        } else {
          if (result.outcome === "acknowledged") this.acknowledge(op, result.entry);
          this.options.storage.removeItem(MANAGEMENT_OPERATION_PREFIX + op.operationId);
          this.reconcileAttempts.delete(op.operationId);
        }
        connectionCheckSucceeded("management");
        reportManagementReconciliation(result.outcome, result.reason);
      } catch (error) {
        if (!this.stopped) this.diagnosticFailure(error);
        // Keep the unchanged local journal and continue normal snapshot sync.
      }
    }
  }
  private async sync() {
    this.controller = new AbortController();
    const timer = setTimeout(() => this.controller?.abort(), 10_000);
    try {
      // Always establish the current namespace before transmitting stored intent.
      try {
        this.snapshot = await this.request({ method: "GET" });
      } catch (error) {
        if (!this.stopped) {
          this.snapshotFailed = true;
          beginConnectionCheck("management", "read", 0, "snapshot");
          this.diagnosticFailure(error);
        }
        throw error;
      }
      if (this.stopped) return;
      if (this.snapshotFailed) {
        this.snapshotFailed = false;
        this.reconcileAttempts.clear();
        connectionCheckSucceeded("management");
      }
      const journal = this.pending();
      let waitingForAccount = false;
      for (const op of journal) {
        if (op.state !== "pending") continue;
        if (!this.journalMatches(op)) continue;
        const namespace = this.snapshot.namespaces[op.target.kind];
        if (namespace === null && op.expiresAt > Date.now()) {
          waitingForAccount = true;
          continue;
        }
        if (
          op.target.namespace !== namespace ||
          op.expiresAt <= Date.now() ||
          !hasRequiredReadProof(op.target.kind, op.action)
        ) {
          op.state = "blocked";
          op.error =
            op.expiresAt <= Date.now()
              ? "操作确认期限已过，请核对最新状态后重新操作"
              : op.target.namespace !== namespace
                ? "账号范围已变化，旧操作已保留"
                : "旧记录缺少原生已读凭据，等待核对原回复";
          this.save(op);
          this.options.error?.(op.error);
          continue;
        }
        try {
          beginConnectionCheck("management", "write", journal.length, "write");
          const result = await this.request(this.operationRequest(op));
          if (this.stopped) return;
          this.snapshot = result;
          connectionCheckSucceeded("management");
          if (!this.journalMatches(op)) continue;
          if (result.operationStatus !== "done") {
            op.state = "unknown";
            op.error = "操作结果待核对，未自动重复执行";
            this.save(op);
            this.options.error?.(op.error);
          } else {
            // Bounded metadata receipts for local async UI transactions.
            const entry = result.entries.find((e) => matches(e, op));
            this.acknowledge(op, entry);
            this.options.storage.removeItem(
              MANAGEMENT_OPERATION_PREFIX + op.operationId,
            );
          }
        } catch (error) {
          if (this.stopped) return;
          this.diagnosticFailure(error);
          const status = (error as { status?: number }).status;
          if (status && status >= 400 && status < 500) {
            if (!this.journalMatches(op)) continue;
            op.state = "blocked";
            op.error =
              error instanceof Error ? error.message : "操作需要重新确认";
            this.save(op);
            this.options.error?.(op.error);
            continue;
          }
          throw error; // Retry the exact durable identity, never a new window.
        }
      }
      this.publish();
      await this.refreshNativeReadState();
      await this.reconcile();
      if (this.stopped) return;
      if (waitingForAccount) this.options.error?.("暂时无法核实原账号，操作已保留");
      else this.options.success?.();
    } catch (error) {
      if (!this.stopped)
        this.options.error?.(
          error instanceof Error ? error.message : "会话管理同步失败",
        );
    } finally {
      clearTimeout(timer);
      this.controller = undefined;
    }
  }
  close() {
    this.stopped = true;
    this.controller?.abort();
    this.confirmed.clear();
    this.issued.clear();
    this.reconcileAttempts.clear();
    this.readChecks.clear();
  }
}
