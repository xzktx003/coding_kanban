import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { SessionManagement } from "../../../../server/src/services/session-management";
import { usePinStore } from "../stores/usePinStore";
import { useSessionAttentionStore } from "../stores/useSessionAttentionStore";
import { MANAGEMENT_OPERATION_PREFIX } from "./sessionManagementSync";
import {
  startSessionManagementSync,
  setSharedSessionPin,
  setSharedSessionUnread,
  markSharedSessionsRead,
  prepareVisibleSessionRead,
  withVisibleSessionReadProof,
} from "./sessionManagementClient";
import { latestUnread } from "../stores/useSessionAttentionStore";

let close: (() => void) | undefined;
beforeEach(() => {
  localStorage.clear();
  usePinStore.setState({ pinned: [] });
  useSessionAttentionStore.setState({ receipts: {} });
  vi.useFakeTimers();
});
afterEach(() => {
  close?.();
  close = undefined;
  vi.useRealTimers();
});

test("actual store actions sync through the real management service without snapshot feedback", async () => {
  const backend = new SessionManagement({
    accountScope: async () => "account-a",
  });
  const writes: any[] = [];
  close = startSessionManagementSync(async (_url, init) => {
    const value =
      init?.method === "POST" ? JSON.parse(String(init.body)) : undefined;
    if (value) writes.push(value);
    return new Response(
      JSON.stringify(
        value ? await backend.apply(value) : await backend.snapshot(),
      ),
    );
  }, 100);
  await vi.advanceTimersByTimeAsync(1);
  usePinStore
    .getState()
    .togglePin({ kind: "codex", id: "a", title: "a", cwd: "/project" });
  await vi.advanceTimersByTimeAsync(50);
  expect(writes.filter((w) => w.action.type === "pin")).toHaveLength(1);
  expect((await backend.snapshot()).entries[0]).toMatchObject({
    pinned: true,
    pinRevision: 1,
  });
  useSessionAttentionStore.getState().complete("cc", "a", "reply");
  await vi.advanceTimersByTimeAsync(50);
  useSessionAttentionStore.getState().read("cc", "a", "reply");
  await vi.advanceTimersByTimeAsync(50);
  useSessionAttentionStore.getState().markUnread("cc", "a");
  await vi.advanceTimersByTimeAsync(50);
  const count = writes.length;
  await vi.advanceTimersByTimeAsync(500);
  expect(writes).toHaveLength(count);
  expect((await backend.snapshot()).entries.find(entry => entry.kind === "cc")).toMatchObject({
    manualUnreadRevision: 1,
    read: [],
  });
  expect(
    Object.keys(localStorage).filter((k) =>
      k.startsWith(MANAGEMENT_OPERATION_PREFIX),
    ),
  ).toEqual([]);
});

test("shared sidebar unpin uses the captured scope and remains removed after the next snapshot", async () => {
  const backend = new SessionManagement({ accountScope: async () => "account-a" });
  const { namespaces } = await backend.snapshot();
  const target = { kind: "codex" as const, id: "thread", namespace: namespaces.codex! };
  await backend.apply({
    operationId: "seed-pin",
    target,
    action: { type: "pin", value: true, expectedRevision: 0, title: "Shared", cwd: "/project" },
  });
  const writes: string[] = [];
  let release!: () => void;
  const beforeReceipt = new Promise<void>((resolve) => { release = resolve; });
  close = startSessionManagementSync(async (_url, init) => {
    if (init?.method !== "POST") return Response.json(await backend.snapshot());
    const operation = JSON.parse(String(init.body));
    writes.push(operation.target.namespace);
    await beforeReceipt;
    return Response.json(await backend.apply(operation));
  }, 100);
  await vi.advanceTimersByTimeAsync(1);
  const [pin] = usePinStore.getState().pinned;
  expect(pin).toMatchObject(target);
  await expect(setSharedSessionPin({ ...pin, namespace: "previous-account" }, false)).rejects.toThrow("另一个会话范围");
  expect(writes).toEqual([]);

  const receipt = setSharedSessionPin(pin, false);
  expect(usePinStore.getState().pinned).toEqual([]);
  expect((await backend.snapshot()).entries[0].pinned).toBe(true);
  release();
  await vi.advanceTimersByTimeAsync(500);
  expect(await receipt).toEqual({ ...target, value: false, revision: 2 });
  expect(writes).toEqual([target.namespace]);
  expect((await backend.snapshot()).entries).toEqual([
    expect.objectContaining({ ...target, pinned: false, pinRevision: 2 }),
  ]);
  expect(usePinStore.getState().pinned).toEqual([]);
});

test("local Codex attention changes without a read proof do not enqueue new shared writes", async () => {
  const backend = new SessionManagement({ accountScope: async () => "account-a", nativeRead: async () => {
    throw new Error("local attention changes must not reach Codex");
  } });
  const initial = await backend.snapshot();
  await backend.apply({
    operationId: "completed", target: { namespace: initial.namespaces.codex!, kind: "codex", id: "thread" },
    action: { type: "complete", replyId: "reply" },
  });
  const writes: unknown[] = [];
  close = startSessionManagementSync(async (_url, init) => {
    if (init?.method === "POST") writes.push(JSON.parse(String(init.body)));
    return Response.json(await backend.snapshot());
  }, 100);
  await vi.advanceTimersByTimeAsync(10);
  const { read, markUnread } = useSessionAttentionStore.getState();
  read("codex", "thread", "reply");
  markUnread("codex", "thread");
  read("codex", "thread", "reply");
  await vi.advanceTimersByTimeAsync(500);
  expect(writes).toEqual([]);
  expect(Object.keys(localStorage).filter(key => key.startsWith(MANAGEMENT_OPERATION_PREFIX))).toEqual([]);
});

test("restored account namespaces isolate equal thread ids while retaining local recovery metadata", async () => {
  let account = "account-a";
  const backend = new SessionManagement({ accountScope: async () => account });
  close = startSessionManagementSync(
    async (_url, init) =>
      new Response(
        JSON.stringify(
          init?.method === "POST"
            ? await backend.apply(JSON.parse(String(init.body)))
            : await backend.snapshot(),
        ),
      ),
    100,
  );
  await vi.advanceTimersByTimeAsync(1);
  useSessionAttentionStore
    .getState()
    .complete("codex", "same", "account-a-reply");
  await vi.advanceTimersByTimeAsync(50);
  close();
  close = undefined;
  account = "account-b";
  close = startSessionManagementSync(
    async () => new Response(JSON.stringify(await backend.snapshot())),
    100,
  );
  await vi.advanceTimersByTimeAsync(1);
  expect(
    useSessionAttentionStore.getState().receipts["codex:same"],
  ).toBeUndefined();
  expect(
    localStorage.getItem("kanban.session.management.legacy.codex"),
  ).toContain("account-a-reply");
});

test("the first confirmed namespace quarantines unscoped legacy receipts without uploading them", async () => {
  useSessionAttentionStore.setState({
    receipts: {
      "codex:same": { completed: [{ id: "legacy-reply", at: 1 }], read: [] },
    },
  });
  const backend = new SessionManagement({
    accountScope: async () => "new-account",
  });
  const writes: unknown[] = [];
  close = startSessionManagementSync(async (_url, init) => {
    if (init?.method === "POST") writes.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(await backend.snapshot()));
  }, 100);
  await vi.advanceTimersByTimeAsync(10);
  expect(
    useSessionAttentionStore.getState().receipts["codex:same"],
  ).toBeUndefined();
  expect(
    localStorage.getItem("kanban.session.management.legacy.codex"),
  ).toContain("legacy-reply");
  expect(writes).toEqual([]);
});

test("an explicit native unread captures the original revision and waits for its shared receipt", async () => {
  const native: unknown[] = [];
  const backend = new SessionManagement({
    accountScope: async () => "account-a",
    nativeRead: async (...args) => {
      native.push(args);
    },
  });
  const initial = await backend.snapshot();
  const target = {
    namespace: initial.namespaces.codex!,
    kind: "codex" as const,
    id: "a",
  };
  await backend.apply({
    operationId: "initial-complete",
    target,
    action: { type: "complete", replyId: "reply" },
  });
  await backend.apply({
    operationId: "initial-read",
    target,
    action: { type: "read", replyId: "reply", manualUnreadRevision: 0, nativeReadRevision: "seed-revision", nativeScope: "seed-scope" },
  });
  native.length = 0; // The fixture's prior explicit read is outside the operation under test.
  close = startSessionManagementSync(async (url, init) => {
    if (String(url).includes("/read-context?"))
      return new Response(
        JSON.stringify({
          revision: "original-native-revision",
          scope: "account-scope",
          replyId: "reply",
        }),
      );
    return new Response(
      JSON.stringify(
        init?.method === "POST"
          ? await backend.apply(JSON.parse(String(init.body)))
          : await backend.snapshot(),
      ),
    );
  }, 100);
  await vi.advanceTimersByTimeAsync(10);
  const result = setSharedSessionUnread("codex", "a");
  await vi.advanceTimersByTimeAsync(100);
  expect(await result).toBe(true);
  expect(native).toEqual([
    [target, "original-native-revision", "unread", "account-scope"],
  ]);
  expect((await backend.snapshot()).entries[0]).toMatchObject({
    manualUnreadRevision: 1,
    read: [],
  });
});

test("explicit mark-all-read captures a separate native proof for each original target", async () => {
  const native: unknown[] = [];
  const backend = new SessionManagement({
    accountScope: async () => "account-a",
    nativeRead: async (...args) => {
      native.push(args);
    },
  });
  const initial = await backend.snapshot();
  for (const id of ["a", "b"])
    await backend.apply({
      operationId: `complete-${id}`,
      target: { namespace: initial.namespaces.codex!, kind: "codex", id },
      action: { type: "complete", replyId: `reply-${id}` },
    });
  close = startSessionManagementSync(async (url, init) => {
    if (String(url).includes("/read-context?")) {
      const query = new URL(String(url), "http://fixture").searchParams;
      return new Response(
        JSON.stringify({
          revision: `revision-${query.get("threadId")}`,
          scope: "account-scope",
          replyId: query.get("replyId"),
        }),
      );
    }
    return new Response(
      JSON.stringify(
        init?.method === "POST"
          ? await backend.apply(JSON.parse(String(init.body)))
          : await backend.snapshot(),
      ),
    );
  }, 100);
  await vi.advanceTimersByTimeAsync(10);
  const result = markSharedSessionsRead(["a", "b", "a"]);
  await vi.advanceTimersByTimeAsync(500);
  expect(await result).toBe(2);
  expect(native).toEqual(
    ["a", "b"].map((id) => [
      { namespace: initial.namespaces.codex!, kind: "codex", id },
      `revision-${id}`,
      "read",
      "account-scope",
    ]),
  );
  expect((await backend.snapshot()).entries.map((entry) => entry.read)).toEqual(
    [["reply-a"], ["reply-b"]],
  );
});

test("a late native proof cannot move an old unread intent into a newly selected account", async () => {
  let account = "account-a",
    release!: () => void;
  const native: unknown[] = [],
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
  const backend = new SessionManagement({
    accountScope: async () => account,
    nativeRead: async (...args) => {
      native.push(args);
    },
  });
  const initial = await backend.snapshot(),
    target = {
      namespace: initial.namespaces.codex!,
      kind: "codex" as const,
      id: "same",
    };
  await backend.apply({
    operationId: "complete",
    target,
    action: { type: "complete", replyId: "old-reply" },
  });
  close = startSessionManagementSync(async (url, init) => {
    if (String(url).includes("/read-context?")) {
      await gate;
      return new Response(
        JSON.stringify({
          revision: "old-revision",
          scope: "old-scope",
          replyId: "old-reply",
        }),
      );
    }
    return new Response(
      JSON.stringify(
        init?.method === "POST"
          ? await backend.apply(JSON.parse(String(init.body)))
          : await backend.snapshot(),
      ),
    );
  }, 100);
  await vi.advanceTimersByTimeAsync(10);
  const pending = setSharedSessionUnread("codex", "same");
  const rejected = expect(pending).rejects.toThrow(/账号范围已变化/);
  account = "account-b";
  await vi.advanceTimersByTimeAsync(150);
  release();
  await rejected;
  expect(native).toEqual([]);
  expect((await backend.snapshot()).entries).toEqual([]);
});

test("an active sync without a Codex namespace clears the local read and records no native proof", async () => {
  const writes: unknown[] = [];
  const urls: string[] = [];
  const backend = new SessionManagement({ accountScope: async () => null });
  close = startSessionManagementSync(async (url, init) => {
    urls.push(String(url));
    if (init?.method === "POST") writes.push(JSON.parse(String(init.body)));
    return new Response(
      JSON.stringify(
        init?.method === "POST"
          ? await backend.apply(JSON.parse(String(init.body)))
          : await backend.snapshot(),
      ),
    );
  }, 100);
  await vi.advanceTimersByTimeAsync(10);
  expect((await backend.snapshot()).namespaces.codex).toBeNull();
  useSessionAttentionStore.getState().complete("codex", "thread-1", "reply-1");
  const controller = new AbortController();
  const proof = await prepareVisibleSessionRead(
    "thread-1",
    "reply-1",
    controller.signal,
  );
  expect(proof).toBeUndefined();
  const ran = withVisibleSessionReadProof("codex", "thread-1", proof, () => {
    useSessionAttentionStore.getState().read("codex", "thread-1", "reply-1");
    return "local";
  });
  expect(ran).toBe("local");
  expect(
    latestUnread(useSessionAttentionStore.getState().receipts["codex:thread-1"]),
  ).toBeNull();
  await vi.advanceTimersByTimeAsync(250);
  expect(writes).toEqual([]);
  expect(urls.some((url) => url.includes("/read-context?"))).toBe(false);
  expect(
    latestUnread(useSessionAttentionStore.getState().receipts["codex:thread-1"]),
  ).toBeNull();
  expect(
    JSON.stringify(writes).includes("nativeReadRevision") ||
      JSON.stringify(writes).includes("nativeScope"),
  ).toBe(false);
});

test("a confirmed Codex namespace still refuses a local read without native proof", async () => {
  const backend = new SessionManagement({ accountScope: async () => "account-a" });
  close = startSessionManagementSync(async (_url, init) => {
    return new Response(
      JSON.stringify(
        init?.method === "POST"
          ? await backend.apply(JSON.parse(String(init.body)))
          : await backend.snapshot(),
      ),
    );
  }, 100);
  await vi.advanceTimersByTimeAsync(10);
  expect((await backend.snapshot()).namespaces.codex).toEqual(expect.any(String));
  useSessionAttentionStore.getState().complete("codex", "thread-1", "reply-1");
  expect(
    withVisibleSessionReadProof("codex", "thread-1", undefined, () => "local"),
  ).toBeUndefined();
  expect(
    latestUnread(useSessionAttentionStore.getState().receipts["codex:thread-1"]),
  ).toBe("reply-1");
});
