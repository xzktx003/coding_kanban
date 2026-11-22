import { afterEach, expect, it, vi } from "vitest";
import { useSessionSyncStore } from "../stores/useSessionSyncStore";
vi.mock("@session/hooks/runtime", () => ({
  buildEventUrl: (path: string) => path,
}));
import {
  isEventStreamConnected,
  openEventStream,
  reconcileEventStream,
  retryEventStream,
} from "./eventStream";
afterEach(() => vi.unstubAllGlobals());
it("recovers when a reconnect snapshot proves the runtime sequence restarted", () => {
  const instances: any[] = [];
  class FakeSource {
    onmessage: any;
    close = vi.fn();
    constructor(public url: string) {
      instances.push(this);
    }
  }
  vi.stubGlobal("EventSource", FakeSource);
  const receive = vi.fn();
  const restart = vi.fn();
  window.addEventListener("session-runtime-restarted", restart);
  const close = openEventStream({ onEvent: receive });
  const emit = (seq: number, event = "codex:notification") =>
    instances
      .at(-1)
      .onmessage({ data: JSON.stringify({ seq, event, payload: {} }) });
  try {
    emit(900);
    reconcileEventStream();
    expect(instances.at(-1).url).toContain("since=900");
    emit(2, "codex/pending-requests-snapshot");
    expect(restart).toHaveBeenCalledOnce();
    expect(instances.at(-1).url).not.toContain("since=");
    emit(3);
    expect(receive.mock.calls.at(-1)?.[0].seq).toBe(3);
  } finally {
    close();
    window.removeEventListener("session-runtime-restarted", restart);
  }
});
it("a runtime restart repairs subscribers without closing its fresh stream a second time", () => {
  vi.useFakeTimers();
  const instances: any[] = [];
  class FakeSource {
    onmessage: any;
    close = vi.fn();
    constructor(public url: string) {
      instances.push(this);
    }
  }
  vi.stubGlobal("EventSource", FakeSource);
  const receive = vi.fn(),
    resync = vi.fn();
  const stop = openEventStream({ onEvent: receive, onResync: resync });
  const emit = (source: any, seq: number, event = "codex:notification") =>
    source.onmessage({ data: JSON.stringify({ seq, event, payload: {} }) });
  try {
    emit(instances[0], 900);
    emit(instances[0], 2, "codex/pending-requests-snapshot");
    expect(instances).toHaveLength(2);
    vi.advanceTimersByTime(300);
    expect(resync).toHaveBeenCalledOnce();
    expect(instances).toHaveLength(2);
    expect(instances[1].close).not.toHaveBeenCalled();
    emit(instances[1], 3);
    expect(receive.mock.calls.at(-1)?.[0].seq).toBe(3);
  } finally {
    stop();
    vi.useRealTimers();
  }
});
it("shares one browser connection across agent subscribers and releases it only after all unsubscribe", () => {
  const instances: FakeSource[] = [];
  class FakeSource {
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    close = vi.fn();
    constructor(public url: string) {
      instances.push(this);
    }
  }
  vi.stubGlobal("EventSource", FakeSource);
  const codex = vi.fn(),
    cc = vi.fn();
  const closeA = openEventStream({ agents: ["codex"], onEvent: codex });
  const closeB = openEventStream({ agents: ["cc"], onEvent: cc });
  try {
    expect(instances).toHaveLength(1);
    expect(instances[0].url).toContain("view=chat");
    instances[0].onmessage?.({
      data: JSON.stringify({ seq: 1, event: "cc-message", payload: {} }),
    });
    expect(codex).not.toHaveBeenCalled();
    expect(cc).toHaveBeenCalledOnce();
    closeA();
    expect(instances[0].close).not.toHaveBeenCalled();
  } finally {
    closeA();
    closeB();
  }
  expect(instances[0].close).toHaveBeenCalledOnce();
});

it("closes the active native EventSource offline and resumes from its cursor only when online", () => {
  const instances: Array<{
    url: string;
    readyState: number;
    onopen: (() => void) | null;
    onmessage: ((event: { data: string }) => void) | null;
    onerror: (() => void) | null;
    close: ReturnType<typeof vi.fn>;
  }> = [];
  class FakeSource {
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    close = vi.fn(() => {
      this.readyState = 2;
    });
    constructor(public url: string) {
      instances.push(this);
    }
  }
  vi.stubGlobal("EventSource", FakeSource);
  const received = vi.fn();
  const stop = openEventStream({ onEvent: received });
  try {
    instances[0].readyState = 1;
    instances[0].onopen?.();
    instances[0].onmessage?.({
      data: JSON.stringify({ seq: 44, event: "codex:notification", payload: {} }),
    });
    expect(isEventStreamConnected()).toBe(true);

    window.dispatchEvent(new Event("offline"));
    expect(instances[0].close).toHaveBeenCalledOnce();
    expect(isEventStreamConnected()).toBe(false);
    expect(useSessionSyncStore.getState().connection).toBe("reconnecting");
    expect(instances).toHaveLength(1);

    window.dispatchEvent(new Event("online"));
    expect(instances).toHaveLength(2);
    expect(instances[1].url).toContain("/api/events?view=chat&since=44");
    window.dispatchEvent(new Event("online"));
    expect(instances).toHaveLength(2);
    instances[1].readyState = 1;
    instances[1].onopen?.();
    expect(isEventStreamConnected()).toBe(true);
    expect(received).toHaveBeenCalledTimes(1);
  } finally {
    stop();
  }
});

it("removes online/offline listeners when the final subscriber leaves", () => {
  class FakeSource {
    onopen: (() => void) | null = null;
    close = vi.fn();
    constructor(public url: string) {}
  }
  vi.stubGlobal("EventSource", FakeSource);
  const add = vi.spyOn(window, "addEventListener");
  const remove = vi.spyOn(window, "removeEventListener");
  const stop = openEventStream({ onEvent: vi.fn() });
  const offline = add.mock.calls.find(([type]) => type === "offline")?.[1];
  const online = add.mock.calls.find(([type]) => type === "online")?.[1];
  stop();
  expect(offline).toBeDefined();
  expect(online).toBeDefined();
  expect(remove).toHaveBeenCalledWith("offline", offline);
  expect(remove).toHaveBeenCalledWith("online", online);
});
it("waits for online before creating the first native stream", () => {
  const instances: Array<{ url: string; close: ReturnType<typeof vi.fn> }> = [];
  class FakeSource {
    close = vi.fn();
    constructor(public url: string) { instances.push(this); }
  }
  vi.stubGlobal("EventSource", FakeSource);
  vi.stubGlobal("navigator", { onLine: false });
  useSessionSyncStore.setState({ connection: "connected" });
  const stop = openEventStream({ onEvent: vi.fn() });
  try {
    expect(instances).toHaveLength(0);
    expect(useSessionSyncStore.getState().connection).toBe("reconnecting");
    window.dispatchEvent(new Event("online"));
    expect(instances).toHaveLength(1);
    expect(instances[0].url).toContain("view=chat");
  } finally {
    stop();
  }
});
it("clears the stale cursor on a runtime restart while offline without connecting early", () => {
  const instances: Array<{ url: string; close: ReturnType<typeof vi.fn>; onmessage: ((event: { data: string }) => void) | null }> = [];
  class FakeSource {
    onmessage: ((event: { data: string }) => void) | null = null;
    close = vi.fn();
    constructor(public url: string) { instances.push(this); }
  }
  vi.stubGlobal("EventSource", FakeSource);
  const stop = openEventStream({ onEvent: vi.fn() });
  try {
    instances[0].onmessage?.({ data: JSON.stringify({ seq: 87, event: "codex:notification", payload: {} }) });
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("session-runtime-restarted"));
    expect(instances).toHaveLength(1);
    expect(instances[0].close).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event("online"));
    expect(instances).toHaveLength(2);
    expect(instances[1].url).toContain("/api/events?view=chat");
    expect(instances[1].url).not.toContain("since=");
  } finally {
    stop();
  }
});
it("routes acp-message frames to acp subscribers without leaking codex frames", () => {
  const instances: FakeSource[] = [];
  class FakeSource {
    onmessage: ((event: { data: string }) => void) | null = null;
    close = vi.fn();
    constructor(public url: string) {
      instances.push(this);
    }
  }
  vi.stubGlobal("EventSource", FakeSource);
  const acp = vi.fn();
  const codex = vi.fn();
  const closeA = openEventStream({ agents: ["acp"], onEvent: acp });
  const closeB = openEventStream({ agents: ["codex"], onEvent: codex });
  try {
    expect(instances).toHaveLength(1);
    instances[0].onmessage?.({
      data: JSON.stringify({ seq: 1, event: "acp-message", payload: {} }),
    });
    instances[0].onmessage?.({
      data: JSON.stringify({
        seq: 2,
        event: "codex:notification",
        payload: {},
      }),
    });
    expect(acp.mock.calls.map((call) => call[0].event)).toEqual([
      "acp-message",
    ]);
    expect(codex.mock.calls.map((call) => call[0].event)).toEqual([
      "codex:notification",
    ]);
  } finally {
    closeA();
    closeB();
  }
});
it("delivers reconciliation at the same sequence as replay without redelivering ordinary events", () => {
  let source: any;
  class FakeSource {
    close = vi.fn();
    onmessage: any;
    constructor() {
      source = this;
    }
  }
  vi.stubGlobal("EventSource", FakeSource);
  const receive = vi.fn();
  const close = openEventStream({ onEvent: receive });
  try {
    const emit = (event: string) =>
      source.onmessage({
        data: JSON.stringify({ seq: 2, event, payload: { requests: [] } }),
      });
    emit("codex/request-user-input");
    emit("codex/user-input-snapshot");
    emit("codex/pending-requests-snapshot");
    emit("codex/request-user-input");
    expect(receive.mock.calls.map((call) => call[0].event)).toEqual([
      "codex/request-user-input",
      "codex/user-input-snapshot",
      "codex/pending-requests-snapshot",
    ]);
  } finally {
    close();
  }
});

it("reports gaps and failed delivery while still delivering healthy subscribers", async () => {
  vi.useFakeTimers();
  let source: any;
  class FakeSource {
    onopen: any;
    onmessage: any;
    onerror: any;
    close() {}
    constructor() {
      source = this;
    }
  }
  vi.stubGlobal("EventSource", FakeSource);
  const resync = vi.fn(),
    healthy = vi.fn();
  const closeA = openEventStream({
    onEvent: () => {
      throw new Error("broken renderer");
    },
    onResync: resync,
  });
  const closeB = openEventStream({ onEvent: healthy });
  try {
    source.onopen();
    for (const seq of [1, 3])
      source.onmessage({
        data: JSON.stringify({ seq, event: "codex:notification", payload: {} }),
      });
    await vi.advanceTimersByTimeAsync(300);
    expect(healthy).toHaveBeenCalledTimes(2);
    expect(resync).toHaveBeenCalledOnce();
  } finally {
    closeA();
    closeB();
    vi.useRealTimers();
  }
});
it("invalid frames request reconciliation and stale connections cannot deliver after replacement", async () => {
  vi.useFakeTimers();
  const instances: any[] = [];
  class FakeSource {
    onopen: any;
    onmessage: any;
    onerror: any;
    close() {}
    constructor() {
      instances.push(this);
    }
  }
  vi.stubGlobal("EventSource", FakeSource);
  const receive = vi.fn(),
    resync = vi.fn();
  const close = openEventStream({ onEvent: receive, onResync: resync });
  try {
    instances[0].onopen();
    instances[0].onmessage({ data: "{bad" });
    await vi.advanceTimersByTimeAsync(300);
    expect(resync).toHaveBeenCalledOnce();
    instances[0].onerror();
    await vi.advanceTimersByTimeAsync(500);
    instances[0].onmessage({
      data: JSON.stringify({
        seq: 9,
        event: "codex:notification",
        payload: {},
      }),
    });
    expect(receive).not.toHaveBeenCalled();
  } finally {
    close();
    vi.useRealTimers();
  }
});

it("pauses oversized stream failures without replaying or repairing in a loop", async () => {
  vi.useFakeTimers();
  const instances: any[] = [];
  class FakeSource {
    onopen: any;
    onmessage: any;
    onerror: any;
    close = vi.fn();
    listeners = new Map<string, () => void>();
    addEventListener(name: string, listener: () => void) {
      this.listeners.set(name, listener);
    }
    constructor() {
      instances.push(this);
    }
  }
  vi.stubGlobal("EventSource", FakeSource);
  const resync = vi.fn();
  const close = openEventStream({ onEvent: vi.fn(), onResync: resync });
  try {
    instances[0].onopen();
    instances[0].listeners.get("session-projection-error")?.();
    expect(useSessionSyncStore.getState().connectionError).toContain(
      "任务状态待核对",
    );
    instances[0].onerror();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(instances[0].close).toHaveBeenCalledOnce();
    expect(instances).toHaveLength(1);
    expect(resync).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
    expect(instances).toHaveLength(1);
    reconcileEventStream();
    expect(instances).toHaveLength(1);
    retryEventStream();
    expect(instances).toHaveLength(2);
  } finally {
    close();
    vi.useRealTimers();
  }
});

it("keeps the healthy stream receiving while hidden and reuses it on return", () => {
  const instances: any[] = [];
  class Source {
    readyState = 1;
    onmessage: any;
    onopen: any;
    close = vi.fn();
    constructor(public url: string) { instances.push(this); }
  }
  vi.stubGlobal("EventSource", Source);
  const visible = vi.spyOn(document, "visibilityState", "get");
  const receive = vi.fn();
  const stop = openEventStream({ onEvent: receive });
  try {
    instances[0].onopen();
    visible.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pagehide"));
    instances[0].onmessage({ data: JSON.stringify({ seq: 75, event: "codex:notification", payload: {} }) });
    expect(receive).toHaveBeenCalledOnce();
    visible.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("focus"));
    expect(instances).toHaveLength(1);
    expect(instances[0].close).not.toHaveBeenCalled();
  } finally { stop(); visible.mockRestore(); }
});

it.each(["visibilitychange", "pageshow", "focus"])("recovers a silently closed stream on %s without waiting for an error timer", (event) => {
  const instances: any[] = [];
  class Source {
    readyState = 0;
    onmessage: any;
    onopen: any;
    close = vi.fn();
    constructor(public url: string) { instances.push(this); }
  }
  vi.stubGlobal("EventSource", Source);
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const stop = openEventStream({ onEvent: vi.fn() });
  try {
    instances[0].readyState = 1;
    instances[0].onopen();
    instances[0].onmessage({ data: JSON.stringify({ seq: 81, event: "codex:notification", payload: {} }) });
    // Browser lifecycle can close transport before JS receives onerror.
    instances[0].readyState = 2;
    (event === "visibilitychange" ? document : window).dispatchEvent(new Event(event));
    expect(instances).toHaveLength(2);
    expect(instances[1].url).toContain("view=chat&since=81");
    window.dispatchEvent(new Event("focus"));
    expect(instances).toHaveLength(2); // Do not replace the CONNECTING candidate.
    stop();
    instances[1].readyState = 2;
    window.dispatchEvent(new Event("focus"));
    expect(instances).toHaveLength(2); // Listener removed with the final consumer.
  } finally { stop(); visible.mockRestore(); }
});

it("never wakes a hidden, explicitly offline or projection-paused stream", () => {
  const instances: any[] = [];
  class Source {
    readyState = 1;
    onopen: any;
    listeners = new Map<string, () => void>();
    close = vi.fn(() => { this.readyState = 2; });
    addEventListener(type: string, cb: () => void) { this.listeners.set(type, cb); }
    constructor(public url: string) { instances.push(this); }
  }
  vi.stubGlobal("EventSource", Source);
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const stop = openEventStream({ onEvent: vi.fn() });
  try {
    instances[0].readyState = 2;
    window.dispatchEvent(new Event("focus"));
    expect(instances).toHaveLength(1);
    window.dispatchEvent(new Event("offline"));
    visible.mockReturnValue("visible");
    window.dispatchEvent(new Event("pageshow"));
    expect(instances).toHaveLength(1);
    window.dispatchEvent(new Event("online"));
    expect(instances).toHaveLength(2);
    instances[1].listeners.get("session-projection-error")!();
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(instances).toHaveLength(2);
    expect(useSessionSyncStore.getState().connection).toBe("paused");
  } finally { stop(); visible.mockRestore(); }
});

it("wakes a pending backoff once while preserving its read-only resync", () => {
  vi.useFakeTimers();
  const instances: any[] = [];
  class Source {
    readyState = 0;
    onopen: any;
    onerror: any;
    onmessage: any;
    close = vi.fn();
    constructor(public url: string) { instances.push(this); }
  }
  vi.stubGlobal("EventSource", Source);
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const resync = vi.fn();
  const stop = openEventStream({ onEvent: vi.fn(), onResync: resync });
  try {
    instances[0].readyState = 1;
    instances[0].onopen();
    instances[0].onmessage({ data: JSON.stringify({ seq: 8, event: "codex:notification", payload: {} }) });
    instances[0].onerror();
    window.dispatchEvent(new Event("focus"));
    expect(instances).toHaveLength(2);
    expect(instances[1].url).toContain("since=8");
    vi.advanceTimersByTime(1500);
    expect(resync).toHaveBeenCalledOnce();
    expect(instances).toHaveLength(2);
  } finally { stop(); visible.mockRestore(); vi.useRealTimers(); }
});

it("reconnects a silently stalled open stream from the last cursor on return", () => {
  vi.useFakeTimers();
  const instances: Source[] = [];
  class Source {
    readyState = 1;
    onopen!: () => void;
    onmessage!: (event: { data: string }) => void;
    close = vi.fn();
    listeners = new Map<string, () => void>();
    addEventListener(name: string, listener: () => void) {
      this.listeners.set(name, listener);
    }
    constructor(public url: string) { instances.push(this); }
  }
  vi.stubGlobal("EventSource", Source);
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const stop = openEventStream({ onEvent: vi.fn() });
  try {
    instances[0].onopen();
    instances[0].listeners.get("session-heartbeat")?.();
    instances[0].onmessage({ data: JSON.stringify({ seq: 42, event: "codex:notification" }) });
    vi.advanceTimersByTime(20_000);
    instances[0].listeners.get("session-heartbeat")?.();
    vi.advanceTimersByTime(30_000);
    expect(instances).toHaveLength(1);
    visible.mockReturnValue("visible");
    window.dispatchEvent(new Event("focus"));
    expect(instances).toHaveLength(1);
    visible.mockReturnValue("hidden");
    vi.advanceTimersByTime(16_000);
    visible.mockReturnValue("visible");
    window.dispatchEvent(new Event("focus"));
    expect(instances).toHaveLength(2);
    expect(instances[1].url).toContain("since=42");
    expect(instances[0].close).toHaveBeenCalledOnce();
  } finally {
    stop();
    visible.mockRestore();
    vi.useRealTimers();
  }
});
