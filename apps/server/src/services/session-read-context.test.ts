import assert from "node:assert/strict";
import test from "node:test";
import { observedReadReplies, observeSessionReadState, verifyObservedSessionRead } from "./session-read-context.js";

test("native read coverage uses bounded cursor pages and keeps a later unread or running turn out of the proof", async () => {
  const requests: Record<string, unknown>[] = [];
  const metadata = { thread: { id: "thread" }, readState: { revision: "revision", firstUnread: { type: "turn", turnId: "unread" } } };
  const options = {
    context: async () => ({ scope: "scope", namespace: "account", daemonIdentity: "daemon" }),
    async call(method: string, params: Record<string, unknown>) {
      if (method === "thread/metadata") return metadata;
      assert.equal(method, "thread/turns/list");
      requests.push(params);
      return params.cursor
        ? { data: [{ id: "old", status: "completed" }], nextCursor: "must-not-fetch" }
        : { data: [{ id: "running", status: "inProgress" }, { id: "unread", status: "completed" }], nextCursor: "next" };
    },
  };
  const result = await observeSessionReadState(options, "thread", ["old", "unread", "outside-window"]);
  assert.ok(!("reason" in result));
  assert.deepEqual([...observedReadReplies(result)], ["old"]);
  assert.deepEqual(requests.map(request => request.cursor), [undefined, "next"]);
  assert.ok(requests.every(request => request.threadId === "thread" && request.limit === 16 && request.itemsView === "notLoaded"));
  assert.equal(await verifyObservedSessionRead(options, "thread", result), true);
  metadata.readState.revision = "later";
  assert.equal(await verifyObservedSessionRead(options, "thread", result), false);
});

test("missing read position and a swapped scope both fail closed", async () => {
  let contexts = 0;
  let missing = true;
  const options = {
    context: async () => ({ scope: "scope-" + ++contexts, namespace: "account" }),
    async call(method: string) {
      if (method === "thread/turns/list") return { data: [{ id: "reply", status: "completed" }] };
      return { thread: { id: "thread" }, readState: { revision: "revision", ...(!missing ? { firstUnread: null } : {}) } };
    },
  };
  assert.deepEqual(await observeSessionReadState(options, "thread", ["reply"]), { reason: "native-unavailable" });
  missing = false;
  assert.deepEqual(await observeSessionReadState(options, "thread", ["reply"]), { reason: "state-changed" });
});
