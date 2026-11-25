import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManagement } from "./session-management.js";

async function fixture() {
  const state = { account: "account-a" };
  const store = new SessionManagement({ accountScope: async () => state.account });
  const initial = await store.snapshot();
  const target = { namespace: initial.namespaces.codex!, kind: "codex" as const, id: "thread" };
  let seq = 0;
  const apply = (action: any) => store.apply({ operationId: `op-${++seq}`, target, action });
  return { store, target, apply, state };
}
test("pins use exact provider/account/thread identity and stale edits conflict", async () => {
  const f = await fixture();
  await f.apply({ type: "pin", value: true, expectedRevision: 0 });
  await assert.rejects(f.apply({ type: "pin", value: false, expectedRevision: 0 }), /其他设备/);
  f.state.account = "account-b";
  assert.equal((await f.store.snapshot()).entries.length, 0);
  await assert.rejects(f.apply({ type: "pin", value: false, expectedRevision: 1 }), /账号/);
});
test("manual unread defeats a late auto-read and old watermarks cannot read future replies", async () => {
  const f = await fixture();
  await f.apply({ type: "complete", replyId: "first" });
  await f.apply({ type: "read", replyId: "first", manualUnreadRevision: 0 });
  await f.apply({ type: "unread" });
  await assert.rejects(f.apply({ type: "read", replyId: "first", manualUnreadRevision: 0 }), /未读/);
  await f.apply({ type: "complete", replyId: "second" });
  const result = await f.apply({ type: "read", replyId: "first", manualUnreadRevision: 1 });
  assert.deepEqual(result.entries[0].read, ["first"]);
});
test("lost response replay is idempotent and ID reuse cannot change an operation", async () => {
  const f = await fixture();
  const input = { operationId: "lost", target: f.target, action: { type: "unread" as const } };
  const first = await f.store.apply(input), second = await f.store.apply(input);
  assert.equal(first.revision, second.revision);
  await assert.rejects(f.store.apply({ ...input, action: { type: "complete", replyId: "new" } }), /标识/);
});
test("account change while target verification is pending cannot write the former namespace", async () => {
  let account = "before", release!: () => void;
  const verifying = new Promise<void>(resolve => { release = resolve; });
  const store = new SessionManagement({ accountScope: async () => account, verifyTarget: () => verifying });
  const snapshot = await store.snapshot();
  const operation = store.apply({ operationId: "late-pin", target: { namespace: snapshot.namespaces.codex!, kind: "codex", id: "thread" }, action: { type: "pin", value: true, expectedRevision: 0 } });
  await new Promise(resolve => setTimeout(resolve, 0));
  account = "after"; release();
  await assert.rejects(operation, /账号/);
  account = "before";
  assert.equal((await store.snapshot()).entries.length, 0);
});
test("native CAS account change retains an unknown intent without publishing a local read", async () => {
  let account = "a", nativeCalls = 0;
  const store = new SessionManagement({ accountScope: async () => account, nativeRead: async () => { nativeCalls++; account = "b"; } });
  const snapshot = await store.snapshot(), target = { namespace: snapshot.namespaces.codex!, kind: "codex" as const, id: "thread" };
  await store.apply({ operationId: "complete", target, action: { type: "complete", replyId: "reply" } });
  const operation = { operationId: "native-read", target, action: { type: "read" as const, replyId: "reply", manualUnreadRevision: 0, nativeReadRevision: "opaque-r", nativeScope: "captured-scope" } };
  await assert.rejects(store.apply(operation), /账号/);
  account = "a";
  const replay = await store.apply(operation);
  assert.equal(replay.operationStatus, "unknown"); assert.deepEqual(replay.entries[0].read, []); assert.equal(nativeCalls, 1);
  assert.equal((await store.reconcile(operation)).outcome, "unresolved");
  assert.equal(nativeCalls, 1);
});
test("read-only reconciliation proves an expired read from the exact reply and preserves newer unread intent", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  let writes = 0;
  let account = "a";
  let native = {
    scope: "scope-a", account: "a", revision: "after-read", firstUnread: null as string | null,
    turns: [{ id: "reply", status: "completed" }],
  };
  const store = new SessionManagement({
    accountScope: async () => account,
    nativeRead: async () => { writes++; },
    observeNativeRead: async () => native,
  });
  const snapshot = await store.snapshot();
  const target = { namespace: snapshot.namespaces.codex!, kind: "codex" as const, id: "thread" };
  const windowId = snapshot.operationWindow.id;
  await store.apply({ operationId: "complete", windowId, target, action: { type: "complete", replyId: "reply" } });
  const old = { operationId: "read", windowId, target, action: { type: "read" as const, replyId: "reply", manualUnreadRevision: 0, nativeScope: "scope-a", nativeReadRevision: "before-read" } };
  await store.apply(old);
  assert.equal((await store.reconcile(old)).outcome, "acknowledged");
  assert.equal((await store.reconcile({ ...old, action: { ...old.action, replyId: "other" } })).outcome, "rejected");
  t.mock.timers.tick(8 * 24 * 60 * 60_000);
  const latest = await store.snapshot();
  assert.equal((await store.reconcile(old)).outcome, "satisfied");
  assert.equal((await store.snapshot()).revision, latest.revision);
  native = { ...native, firstUnread: "threadStart" };
  assert.equal((await store.reconcile(old)).outcome, "unresolved");
  native = { ...native, firstUnread: "turn:new-reply", turns: [{ id: "new-reply", status: "completed" }] };
  assert.equal((await store.reconcile(old)).outcome, "unresolved");
  await store.apply({ operationId: "new-completion", windowId: latest.operationWindow.id, target, action: { type: "complete", replyId: "new-reply" } });
  native.turns.push({ id: "reply", status: "completed" });
  assert.equal((await store.reconcile(old)).outcome, "satisfied");
  await store.apply({ operationId: "manual", windowId: latest.operationWindow.id, target, action: { type: "unread", nativeScope: "scope-a", nativeReadRevision: native.revision } });
  assert.equal((await store.reconcile(old)).reason, "manual-unread");
  assert.equal((await store.reconcile({ operationId: "expired-unread", windowId, target, action: { type: "unread", nativeScope: "scope-a", nativeReadRevision: "opaque" } })).outcome, "unresolved");
  assert.equal(writes, 2);
  account = "b";
  assert.equal((await store.reconcile(old)).outcome, "unresolved");
});
test("cold reconciliation reads even an expired durable ACK without rewriting or compacting the file", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const directory = await mkdtemp(join(tmpdir(), "kanban-management-reconcile-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "management.json");
  const store = new SessionManagement({ file });
  const { operationWindow, namespaces } = await store.snapshot();
  const operation = {
    operationId: "lost-ack", windowId: operationWindow.id,
    target: { namespace: namespaces.cc!, kind: "cc" as const, id: "thread" },
    action: { type: "pin" as const, value: true, expectedRevision: 0 },
  };
  await store.apply(operation);
  const before = await readFile(file);
  const identity = await stat(file);
  t.mock.timers.tick(11 * 60_000);
  const recovered = await new SessionManagement({ file }).reconcile(operation);
  assert.equal(recovered.outcome, "acknowledged");
  assert.deepEqual(await readFile(file), before);
  assert.equal((await stat(file)).ino, identity.ino);
});

test("a manual unread committed during native observation invalidates the old read proof", async () => {
  let begin!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { begin = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  let writes = 0;
  const store = new SessionManagement({
    accountScope: async () => "a",
    nativeRead: async () => { writes++; },
    observeNativeRead: async () => {
      begin();
      await hold;
      return { account: "a", scope: "scope", turns: [{ id: "reply", status: "completed" }], revision: "observed", firstUnread: null };
    },
  });
  const { namespaces } = await store.snapshot();
  const target = { namespace: namespaces.codex!, kind: "codex" as const, id: "thread" };
  const native = { nativeScope: "scope", nativeReadRevision: "observed" };
  await store.apply({ operationId: "complete", target, action: { type: "complete", replyId: "reply" } });
  const old = { operationId: "unconfirmed", windowId: "old-window", target, action: { type: "read" as const, replyId: "reply", manualUnreadRevision: 0, ...native } };
  const check = store.reconcile(old);
  await entered;
  await store.apply({ operationId: "new-unread", target, action: { type: "unread", ...native } });
  release();
  assert.match((await check).reason, /state-changed/);
  assert.equal((await store.reconcile(old)).outcome, "superseded");
  assert.equal(writes, 1);
});
test("expired server-issued operation windows reject old UUIDs after receipt compaction", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const f = await fixture(), snapshot = await f.store.snapshot();
  const old = { operationId: "old-window", windowId: snapshot.operationWindow.id, target: f.target, action: { type: "unread" as const } };
  await f.store.apply(old);
  t.mock.timers.tick(11 * 60_000);
  const latest = await f.store.snapshot();
  assert.notEqual(latest.operationWindow.id, old.windowId);
  await assert.rejects(f.store.apply(old), /窗口已失效/);
  assert.equal(latest.entries[0].manualUnreadRevision, 1);
});

test("exact terminal receipts outlive the write window without permitting replay", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const f = await fixture();
  const { operationWindow } = await f.store.snapshot();
  const accepted = { operationId: "accepted", windowId: operationWindow.id, target: f.target, action: { type: "pin" as const, value: true, expectedRevision: 0 } };
  const rejected = { ...accepted, operationId: "rejected", action: { ...accepted.action, value: false } };
  await f.store.apply(accepted);
  await assert.rejects(f.store.apply(rejected), /其他设备/);
  t.mock.timers.tick(11 * 60_000);
  const after = await f.store.snapshot();
  assert.notEqual(after.operationWindow.id, operationWindow.id);
  assert.equal((await f.store.reconcile(accepted)).outcome, "acknowledged");
  assert.equal((await f.store.reconcile(rejected)).reason, "precondition");
  await assert.rejects(f.store.apply(accepted), /窗口已失效/);
  await assert.rejects(f.store.apply({ ...accepted, windowId: after.operationWindow.id }), /标识/);
  assert.equal((await f.store.snapshot()).revision, after.revision);
});

test("a native-only older reply resolves its old read record across a connection generation", async () => {
  const observeNativeRead = async () => ({
    scope: "new-connection", account: "a", revision: "stable", firstUnread: null,
    turns: [{ id: "running", status: "inProgress" }, { id: "new", status: "completed" }, { id: "old", status: "completed" }],
  });
  let nativeWrites = 0;
  const store = new SessionManagement({
    accountScope: async () => "a", observeNativeRead, nativeRead: async () => { nativeWrites++; },
  });
  const initial = await store.snapshot();
  const target = { namespace: initial.namespaces.codex!, kind: "codex" as const, id: "thread" };
  await store.apply({ operationId: "new-completed", target, action: { type: "complete", replyId: "new" } });
  const old = {
    operationId: "old-read", windowId: "expired", target,
    action: { type: "read" as const, replyId: "old", manualUnreadRevision: 0, nativeReadRevision: "captured", nativeScope: "old-connection" },
  };
  const before = await store.snapshot();
  assert.equal((await store.reconcile(old)).outcome, "satisfied");
  assert.deepEqual(await store.snapshot(), before);
  assert.equal(nativeWrites, 0);
});

test("old reads without a write token retire only when the original reply is already read", async () => {
  const native = {
    scope: "current", account: "a", revision: "stable", firstUnread: null as string | null,
    turns: [{ id: "new", status: "inProgress" }, { id: "reply", status: "completed" }],
  };
  let nativeWrites = 0;
  const store = new SessionManagement({
    accountScope: async () => "a", nativeRead: async () => { nativeWrites++; },
    observeNativeRead: async () => native,
  });
  const { namespaces } = await store.snapshot();
  const target = { namespace: namespaces.codex!, kind: "codex" as const, id: "thread" };
  await store.apply({ operationId: "completed", target, action: { type: "complete", replyId: "reply" } });
  await store.apply({ operationId: "read", target, action: { type: "read", replyId: "reply", manualUnreadRevision: 0, nativeScope: "current", nativeReadRevision: "before" } });
  const old = { operationId: "old-read", windowId: "expired", target, action: { type: "read" as const, replyId: "reply", manualUnreadRevision: 0 } };
  const before = await store.snapshot();
  assert.equal((await store.reconcile(old)).outcome, "satisfied");
  native.firstUnread = "turn:reply";
  assert.equal((await store.reconcile(old)).outcome, "unresolved");
  assert.deepEqual(await store.snapshot(), before);
  assert.equal(nativeWrites, 1);
  await store.apply({ operationId: "manual-unread", target, action: { type: "unread", nativeScope: "current", nativeReadRevision: "stable" } });
  assert.equal((await store.reconcile(old)).reason, "manual-unread");
  assert.deepEqual((await store.snapshot()).entries[0].read, []);
  assert.equal(nativeWrites, 2);
});

test("a native-only archived completion can settle without adding an unread row or writing", async () => {
  let account = "a";
  const native = {
    scope: "current", account: "a", revision: "stable", firstUnread: null as string | null,
    turns: [{ id: "in-flight", status: "inProgress" }, { id: "native-only", status: "completed" }],
  };
  const store = new SessionManagement({
    accountScope: async () => account,
    nativeRead: async () => assert.fail("reconciling the journal must not write to Codex"),
    observeNativeRead: async () => native,
  });
  const before = await store.snapshot();
  const target = { namespace: before.namespaces.codex!, kind: "codex" as const, id: "archived" };
  const old = { operationId: "old-complete", windowId: "expired", target, action: { type: "complete" as const, replyId: "native-only" } };
  assert.equal((await store.reconcile(old)).outcome, "satisfied");
  assert.equal((await store.reconcile({ ...old, action: { ...old.action, replyId: "in-flight" } })).outcome, "unresolved");
  assert.equal((await store.reconcile({ ...old, action: { ...old.action, replyId: "different" } })).reason, "reply-unverified");
  native.firstUnread = "turn:native-only";
  assert.equal((await store.reconcile(old)).outcome, "unresolved");
  account = "b";
  assert.equal((await store.reconcile(old)).reason, "account-changed");
  account = "a";
  assert.deepEqual(await store.snapshot(), before);
});

test("an explicit native read position clears only the matching shared replies without writing natively", async () => {
  const observed = {
    scope: "current", account: "a", revision: "native-rev", firstUnread: "turn:newer",
    turns: [{ id: "newer", status: "completed" }, { id: "shown", status: "completed" }],
  };
  let nativeWrites = 0;
  const store = new SessionManagement({
    accountScope: async () => "a",
    observeNativeRead: async () => observed,
    verifyNativeRead: async () => true,
    nativeRead: async () => { nativeWrites++; },
  });
  const { namespaces } = await store.snapshot();
  const target = { namespace: namespaces.codex!, kind: "codex" as const, id: "thread" };
  await store.apply({ operationId: "shown-completed", target, action: { type: "complete", replyId: "shown" } });
  await store.apply({ operationId: "newer-completed", target, action: { type: "complete", replyId: "newer" } });
  const before = await store.snapshot();
  assert.equal((await store.refreshReadState(target, before.entries[0].revision)).outcome, "updated");
  const after = await store.snapshot();
  assert.deepEqual(after.entries[0].read, ["shown"]);
  assert.equal(after.entries[0].manualUnreadRevision, 0);
  assert.equal(nativeWrites, 0);
  assert.equal((await store.refreshReadState(target, before.entries[0].revision)).outcome, "unresolved");
  assert.equal((await store.refreshReadState(target, after.entries[0].revision)).outcome, "unchanged");
});

test("a newer manual unread defeats a shared read repair already in flight", async () => {
  let start!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { start = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  let nativeWrites = 0;
  const store = new SessionManagement({
    accountScope: async () => "a",
    nativeRead: async () => { nativeWrites++; },
    verifyNativeRead: async () => assert.fail("stale shared revision must stop before publication"),
    observeNativeRead: async () => {
      start();
      await hold;
      return { scope: "scope", account: "a", revision: "old", firstUnread: null, turns: [{ id: "reply", status: "completed" }] };
    },
  });
  const { namespaces } = await store.snapshot();
  const target = { namespace: namespaces.codex!, kind: "codex" as const, id: "thread" };
  const { entries } = await store.apply({ operationId: "completed", target, action: { type: "complete", replyId: "reply" } });
  const checking = store.refreshReadState(target, entries[0].revision);
  await entered;
  await store.apply({ operationId: "new-unread", target, action: { type: "unread", nativeScope: "scope", nativeReadRevision: "old" } });
  release();
  assert.equal((await checking).outcome, "unresolved");
  assert.deepEqual((await store.snapshot()).entries[0].read, []);
  assert.equal((await store.snapshot()).entries[0].manualUnreadRevision, 1);
  assert.equal(nativeWrites, 1);
});
test("configured native read synchronization cannot be bypassed by omitting the captured revision or scope", async () => {
  let writes = 0;
  const store = new SessionManagement({ accountScope: async () => "account", nativeRead: async () => { writes++; } });
  const snapshot = await store.snapshot(), target = { namespace: snapshot.namespaces.codex!, kind: "codex" as const, id: "thread" };
  await store.apply({ operationId: "seed", target, action: { type: "complete", replyId: "reply" } });
  let index = 0;
  for (const action of [
    { type: "unread" },
    { type: "read", replyId: "reply", manualUnreadRevision: 0 },
    { type: "unread", nativeReadRevision: "captured" },
    { type: "read", replyId: "reply", manualUnreadRevision: 0, nativeScope: "scope" },
  ]) await assert.rejects(store.apply({ operationId: `missing-${index++}`, target, action: action as any }), /原生.*已读|捕获/);
  assert.equal(writes, 0);
  const entry = (await store.snapshot()).entries[0];
  assert.equal(entry.manualUnreadRevision, 0);
  assert.deepEqual(entry.read, []);
  const cc = { namespace: snapshot.namespaces.cc!, kind: "cc" as const, id: "thread" };
  await store.apply({ operationId: "cc-seed", target: cc, action: { type: "complete", replyId: "cc-reply" } });
  const result = await store.apply({ operationId: "cc-read", target: cc, action: { type: "read", replyId: "cc-reply", manualUnreadRevision: 0 } });
  assert.deepEqual(result.entries.find(entry => entry.kind === "cc")!.read, ["cc-reply"]);
  assert.equal(writes, 0);
});
