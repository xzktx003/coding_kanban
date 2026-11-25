import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { invalidateCodexOperationScope } from "./codexOperationScope";
import { startSidebarCodexActivity } from "./sidebarCodexActivity";

const io = vi.hoisted(() => ({
  loaded: vi.fn(),
  metadata: vi.fn(),
  stream: vi.fn(),
  close: vi.fn(),
}));
vi.mock("./apiAdapt/shared", async (importOriginal) => ({
  ...await importOriginal<typeof import("./apiAdapt/shared")>(),
  postJsonWithOptions: io.loaded,
}));
vi.mock("./apiAdapt/codex", () => ({ threadMetadata: io.metadata }));
vi.mock("../lib/eventStream", () => ({ openEventStream: io.stream }));

const empty = { data: [], nextCursor: null };
const directory = "/registered/project";
const active = { type: "active", activeFlags: [] };
const thread = { cwd: directory, source: "cli", status: active };

beforeEach(() => {
  vi.useFakeTimers();
  io.loaded.mockReset();
  io.metadata.mockReset();
  io.stream.mockReset();
  io.close.mockClear();
  io.stream.mockReturnValue(io.close);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test("reads opaque pages once per identity and preserves visible siblings when a metadata read fails", async () => {
  io.loaded
    .mockResolvedValueOnce({ data: ["parent", "peer"], nextCursor: "opaque!second-page" })
    .mockResolvedValueOnce({ data: ["parent", "child", "elsewhere"], nextCursor: null })
    .mockResolvedValue({ data: ["parent", "peer", "child", "elsewhere"], nextCursor: null });
  io.metadata.mockImplementation(async (id: string) => ({
    thread: {
      ...thread,
      id,
      ...(id === "child" ? { parentThreadId: "parent" } : {}),
      ...(id === "elsewhere" ? { cwd: "/other/project" } : {}),
    },
  }));
  const publish = vi.fn();
  const stop = startSidebarCodexActivity([directory], publish);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(io.loaded.mock.calls.map(([path, { cursor }]) => [path, cursor])).toEqual([
      ["/api/codex/thread/loaded/list", null],
      ["/api/codex/thread/loaded/list", "opaque!second-page"],
    ]);
    expect(io.metadata.mock.calls.map(([id]) => id)).toEqual(["child", "elsewhere", "parent", "peer"]);
    const first = publish.mock.lastCall?.[0];
    expect(first.threads.map(({ id }: { id: string }) => id)).toEqual(["parent", "peer"]);
    expect(first.error).toBe(false);

    io.metadata.mockImplementation(async (id: string) => {
      if (id === "peer") throw new Error("missing metadata");
      return { thread: { ...thread, id: id === "parent" ? id : "mismatched", status: { type: "idle" } } };
    });
    io.stream.mock.calls[0][0].onEvent({ event: "codex:notification", payload: { method: "thread/status/changed" } });
    await vi.advanceTimersByTimeAsync(150);
    expect(publish.mock.lastCall?.[0]).toMatchObject({
      error: true,
      threads: [{ id: "parent", status: { type: "idle" } }, { id: "peer", status: active }],
    });
  } finally {
    stop();
  }
});

test("cancels reads when hidden or invalidated and ignores replies from the previous native scope", async () => {
  let finishHidden!: (value: typeof empty) => void;
  let finishObsolete!: (value: { data: string[]; nextCursor: null }) => void;
  io.loaded
    .mockReturnValueOnce(new Promise((resolve) => { finishHidden = resolve; }))
    .mockReturnValueOnce(new Promise((resolve) => { finishObsolete = resolve; }))
    .mockResolvedValue(empty);
  const publish = vi.fn();
  const stop = startSidebarCodexActivity([directory], publish);
  try {
    await vi.advanceTimersByTimeAsync(0);
    const visibility = vi.mocked(Object.getOwnPropertyDescriptor(document, "visibilityState")!.get!);
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(io.loaded.mock.calls[0][2].signal.aborted).toBe(true);
    finishHidden(empty);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(io.loaded).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();

    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(150);
    expect(io.loaded).toHaveBeenCalledTimes(2);
    const obsoleteSignal = io.loaded.mock.calls[1][2].signal;
    invalidateCodexOperationScope();
    expect(obsoleteSignal.aborted).toBe(true);
    finishObsolete({ data: ["old-account"], nextCursor: null });
    await vi.advanceTimersByTimeAsync(151);
    expect(io.metadata).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledExactlyOnceWith({ threads: [], loadedIds: [], error: false });
  } finally {
    stop();
  }
  expect(io.close).toHaveBeenCalledTimes(1);
});
