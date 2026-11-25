import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { registerChatHistoryChannel } from "@agent-orchestrator/session-runtime/item-detail";

import { registerSessionModeRoutes } from "./session-mode.js";
import type { VsCodeWebManager } from "../services/vscode-web-manager.js";

test("a gateway without a lifecycle journal still verifies its in-memory write gate before forwarding Goal",async()=>{
  const app=Fastify();let writes=0,scopeReads=0;
  registerSessionModeRoutes(app,{origin:"http://127.0.0.1:1",fetch:async(url,init)=>{
    if (new URL(String(url)).pathname === "/health") return Response.json({status:"ok",instance:"fixture-modern",runtime:"typescript",codexBackend:"shared-daemon"});
    if (new URL(String(url)).pathname === "/api/internal/codex/operation-context") {
      assert.equal(init?.method,"GET");scopeReads++;
      return Response.json({scope:"fixture-native-scope",namespace:"fixture-account-history"});
    }
    assert.equal(init?.method,"POST");writes++;
    return Response.json({cleared:true});
  }});
  try {
    const response=await app.inject({method:"POST",url:"/api/session/api/codex/thread/goal/clear",payload:{threadId:"exact-thread"}});
    assert.equal(response.statusCode,200);assert.equal(response.json().cleared,true);assert.equal(writes,1);assert.equal(scopeReads,1);
  }finally{await app.close();}
});

test("private editor companion uses the real listening gateway port and never waits during inject", async () => {
  const dataHome=await mkdtemp(join(tmpdir(),"kanban-host-listen-"));
  let prepare!: (paths:{extensionsDir:string;workspacesDir:string})=>Promise<void>;
  const manager={setCodexHostPreparation(callback:typeof prepare){prepare=callback;}} as unknown as VsCodeWebManager;
  const app=Fastify();
  app.register(async instance=>registerSessionModeRoutes(instance,{attachmentRoot:join(dataHome,"uploads"),vsCodeWebManager:manager}));
  try {
    await app.ready();
    const paths={extensionsDir:join(dataHome,"extensions"),workspacesDir:join(dataHome,"workspaces")};
    await assert.rejects(prepare(paths),/尚未监听/);
    await app.listen({host:"0.0.0.0",port:0});
    await prepare(paths);
    const address=app.server.address(); assert.ok(address && typeof address !== "string");
    const credential=JSON.parse(await readFile(join(dataHome,"codex-host-companion.json"),"utf8"));
    assert.equal(credential.origin,`http://127.0.0.1:${address.port}`);
    assert.equal((await stat(join(dataHome,"codex-host-companion.json"))).mode & 0o777,0o600);
    const companion=JSON.parse(await readFile(join(paths.workspacesDir,"codex-host-companion.json"),"utf8"));
    assert.equal(credential.token===companion.token,true);
    assert.equal((await stat(join(paths.extensionsDir,"coding-kanban.codex-host-bridge-0.1.0","extension.cjs"))).isFile(),true);
  } finally {await app.close();await rm(dataHome,{recursive:true,force:true});}
});

test("session gateway mounts owner-verified host APIs without starting or resuming an Agent", async () => {
  const dataHome = await mkdtemp(join(tmpdir(), "kanban-host-gateway-"));
  const cwd = join(dataHome, "project"); await mkdir(cwd);
  const app = Fastify();
  const requests: string[] = [];
  registerSessionModeRoutes(app, {
    origin: "http://127.0.0.1:1", attachmentRoot: join(dataHome, "uploads"), projects: () => [cwd],
    fetch: async (url) => { requests.push(String(url)); throw new Error("new draft does not need native runtime"); },
  });
  try {
    const relay = await app.inject("/api/session/codex-host/relay.js");
    assert.equal(relay.statusCode, 200); assert.match(relay.headers["content-type"]!, /javascript/);
    const response = await app.inject({ method: "POST", url: "/api/session/codex-host/bind", payload: {
      owner: { cwd, threadId: null, draftOwner: JSON.stringify(["codex", "", "new", cwd]) }, nonce: "nonce-a", editorKey: join(dataHome, "missing.code-workspace"),
    } });
    assert.equal(response.statusCode, 409); assert.match(response.json().message ?? response.json().error, /工作区/);
    assert.deepEqual(requests.filter(url => new URL(url).pathname !== "/health"), []);
  } finally { await app.close(); await rm(dataHome, { recursive: true, force: true }); }
});

test("session gateway preserves JSON, query parameters and response status", async () => {
  const app = Fastify();
  const requests: Array<{ url: string; body?: string }> = [];
  registerSessionModeRoutes(app, {
    origin: "http://127.0.0.1:12345",
    fetch: async (url, init) => {
      if (new URL(String(url)).pathname === "/health") return Response.json({status:"ok",instance:"fixture-modern",runtime:"typescript",codexBackend:"shared-daemon"});
      requests.push({ url: String(url), body: init?.body as string });
      return new Response(JSON.stringify({ thread: "one" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/api/session/api/codex/thread/start?cursor=a%2Fb",
      payload: { cwd: "/project" },
    });
    assert.equal(response.statusCode, 201);
    assert.deepEqual(response.json(), { thread: "one" });
    assert.equal(
      requests[0].url,
      "http://127.0.0.1:12345/api/codex/thread/start?cursor=a%2Fb",
    );
    assert.deepEqual(JSON.parse(requests[0].body!), { cwd: "/project" });
  } finally {
    await app.close();
  }
});

test("gateway returns an actionable unavailable response", async () => {
  const app = Fastify();
  registerSessionModeRoutes(app, {
    origin: "http://127.0.0.1:12345",
    fetch: async () => {
      throw new Error("offline");
    },
  });
  try {
    const response = await app.inject({ url: "/api/session/health" });
    assert.equal(response.statusCode, 503);
    assert.match(response.json().error, /会话|session/i);
  } finally {
    await app.close();
  }
});

test("gateway rejects attempts to change the upstream or traverse its namespace", async () => {
  for (const origin of [
    "https://example.org",
    "http://10.0.0.1:12345",
    "http://127.0.0.1:12345/private",
  ]) {
    assert.throws(
      () => registerSessionModeRoutes(Fastify(), { origin }),
      /loopback|origin/i,
    );
  }
});

test("binary assets remain byte identical through the gateway", async () => {
  const app = Fastify();
  const bytes = Buffer.from([0, 255, 137, 80, 78, 71]);
  registerSessionModeRoutes(app, {
    origin: "http://127.0.0.1:12345",
    fetch: async () =>
      new Response(bytes, { headers: { "content-type": "image/png" } }),
  });
  try {
    const response = await app.inject({
      url: "/api/session/api/filesystem/asset?path=%2Fproject%2Fimage.png",
    });
    assert.deepEqual(response.rawPayload, bytes);
    assert.equal(response.headers["content-type"], "image/png");
  } finally {
    await app.close();
  }
});

test("shared project catalog merges local terminal and session paths and excludes remote paths", async () => {
  const app = Fastify();
  registerSessionModeRoutes(app, {
    origin: "http://127.0.0.1:12345",
    projects: () => ["/shared", "/terminal", "~", "/bad\npath"],
    fetch: async () =>
      new Response(
        JSON.stringify({ workspace: { projects: ["/shared", "/session"] } }),
      ),
  });
  try {
    const response = await app.inject("/api/workbench/projects");
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().projects, [
      "/shared",
      "/terminal",
      "/session",
    ]);
  } finally {
    await app.close();
  }
});

test("WebSocket gateway retains replay cursors and namespace filters", async () => {
  const { default: websocket } = await import("@fastify/websocket");
  const { WebSocket, WebSocketServer } = await import("ws");
  const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => upstream.once("listening", resolve));
  const port = (upstream.address() as { port: number }).port;
  const received = new Promise<string>((resolve) =>
    upstream.once("connection", (socket, request) => {
      resolve(request.url!);
      socket.send("connected");
    }),
  );
  const app = Fastify();
  await app.register(websocket);
  await app.register(async (instance) =>
    registerSessionModeRoutes(instance, { origin: `http://127.0.0.1:${port}` }),
  );
  await app.listen({ host: "127.0.0.1", port: 0 });
  const client = new WebSocket(
    `${app.listeningOrigin.replace(/^http/, "ws")}/ws/session?since=42&agents=terminal`,
  );
  try {
    await new Promise((resolve) => client.once("message", resolve));
    assert.equal(await received, "/ws?since=42&agents=terminal");
  } finally {
    client.close();
    for (const socket of upstream.clients) socket.terminate();
    await app.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("browsers cannot forge queue ownership holds through the session proxy", async () => {
  const app = Fastify();
  let calls = 0;
  registerSessionModeRoutes(app, {
    origin: "http://127.0.0.1:12345",
    fetch: async () => {
      calls++;
      return new Response("{}");
    },
  });
  try {
    for (const prefix of ["internal", "%69nternal"]) {
      const response = await app.inject({
        method: "POST",
        url: `/api/session/api/${prefix}/codex/queue-holds`,
        payload: { busy: false, threadIds: [] },
      });
      assert.equal(response.statusCode, 403);
    }
    assert.equal(calls, 0);
  } finally {
    await app.close();
  }
});

test("session gateway chat SSE projection strips tool bodies before browser delivery", async () => {
  const app = Fastify();
  const requests: string[] = [];
  const big = "x".repeat(10_000);
  registerSessionModeRoutes(app, {
    origin: "http://127.0.0.1:12345",
    fetch: async (url) => {
      requests.push(String(url));
      return new Response(
        [
          `data: ${JSON.stringify({
            seq: 1,
            event: "codex:notification",
            payload: {
              method: "item/commandExecution/outputDelta",
              params: {
                threadId: "thread",
                turnId: "turn",
                itemId: "cmd",
                delta: big,
              },
            },
          })}\r\n\r\n`,
          `data: ${JSON.stringify({
            seq: 2,
            event: "codex/approval-request",
            payload: {
              threadId: "thread",
              turnId: "turn",
              itemId: "cmd",
              requestId: "approval",
              reason: "needs approval",
            },
          })}\n\n`,
          `data: ${JSON.stringify({
            seq: 3,
            event: "codex:notification",
            payload: {
              method: "item/completed",
              params: {
                threadId: "thread",
                turnId: "turn",
                item: {
                  id: "cmd",
                  type: "commandExecution",
                  status: "completed",
                  command: "cat huge.log",
                  aggregatedOutput: big,
                  exitCode: 0,
                },
              },
            },
          })}\n\n`,
          `data: ${JSON.stringify({
            seq: 4,
            event: "codex:notification",
            payload: {
              method: "rawResponseItem/completed",
              params: {
                threadId: "thread",
                turnId: "turn",
                item: {
                  type: "function_call",
                  id: "raw",
                  name: "web.run",
                  arguments: big,
                  call_id: "call",
                },
              },
            },
          })}\n\n`,
          `data: ${JSON.stringify({
            seq: 5,
            event: "codex:notification",
            payload: {
              method: "item/commandExecution/terminalInteraction",
              params: {
                threadId: "thread",
                turnId: "turn",
                itemId: "cmd",
                processId: "proc",
                stdin: big,
              },
            },
          })}\n\n`,
          `data: ${JSON.stringify({
            seq: 6,
            event: "codex:notification",
            payload: {
              method: "hook/completed",
              params: {
                threadId: "thread",
                turnId: "turn",
                run: {
                  id: "hook",
                  status: "completed",
                  eventName: "Stop",
                  entries: [{ output: big }],
                },
              },
            },
          })}\n\n`,
          `data: ${JSON.stringify({
            seq: 7,
            event: "codex:notification",
            payload: {
              method: "item/autoApprovalReview/completed",
              params: {
                threadId: "thread",
                turnId: "turn",
                reviewId: "review",
                targetItemId: "cmd",
                startedAtMs: 1,
                completedAtMs: 2,
                decisionSource: "user",
                review: {
                  status: "approved",
                  riskLevel: "medium",
                  userAuthorization: null,
                  rationale: big,
                },
                action: {
                  type: "command",
                  command: big,
                  cwd: "/repo",
                },
              },
            },
          })}\n\n`,
        ].join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  try {
    const response = await app.inject({
      url: "/api/session/api/events?since=5&view=chat",
    });
    assert.equal(response.statusCode, 200);
    assert.equal(requests[0], "http://127.0.0.1:12345/api/events?since=5");
    assert.equal(response.body.includes(big), false);
    const frames = response.body
      .trim()
      .split("\n\n")
      .filter((frame) => frame.startsWith("data: "))
      .map((frame) => JSON.parse(frame.replace(/^data: /, "")));
    assert.equal(frames[0].seq, 1);
    assert.equal(frames[0].payload.params.delta, undefined);
    assert.equal(frames[1].event, "codex/approval-request");
    assert.equal(frames[1].payload.reason, "needs approval");
    assert.equal(frames[2].payload.params.item.id, "cmd");
    assert.equal(frames[2].payload.params.item.status, "completed");
    assert.equal(frames[2].payload.params.item.command, "cat huge.log");
    assert.equal(frames[2].payload.params.item.aggregatedOutput, null);
    assert.deepEqual(frames[3].payload.params.item, {
      type: "function_call",
      id: "raw",
      name: "web.run",
      call_id: "call",
    });
    assert.deepEqual(frames[4].payload.params, {
      threadId: "thread",
      turnId: "turn",
      itemId: "cmd",
      processId: "proc",
    });
    assert.deepEqual(frames[5].payload.params.run, {
      id: "hook",
      status: "completed",
      eventName: "Stop",
      sourcePath: null,
      statusMessage: null,
      entries: [],
    });
    assert.equal(frames[6].payload.params.review.rationale.length, 1024);
    assert.equal(frames[6].payload.params.action.command, undefined);
    assert.equal(frames[6].payload.params.action.type, "command");
  } finally {
    await app.close();
  }
});

test("session gateway chat SSE sends each frame before the upstream closes", async () => {
  const app = Fastify();
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  registerSessionModeRoutes(app, {
    origin: "http://127.0.0.1:12345",
    fetch: async () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(Buffer.from("data: {\"seq\":1,\"event\":\"codex:notification\",\"payload\":{}}\n\n"));
            controller.enqueue(Buffer.from(": keepalive\n\n"));
            await released;
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  });
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`${address}/api/session/api/events?view=chat`);
    assert.equal(response.headers.get("x-accel-buffering"), "no");
    assert.equal(response.headers.get("cache-control"), "no-cache, no-transform");
    const reader = response.body!.getReader();
    const first = await Promise.race([
      reader.read(),
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("first SSE frame was buffered")), 1000)),
    ]);
    assert.equal(first.done, false, "SSE should stay open after the first frame");
    assert.ok(first.value);
    assert.match(Buffer.from(first.value).toString(), /: session-stream/);
    let frames = Buffer.from(first.value).toString();
    while ((frames.match(/event: session-heartbeat/g)?.length ?? 0) < 2) {
      const next = await reader.read();
      assert.equal(next.done, false);
      frames += Buffer.from(next.value!).toString();
      assert.doesNotMatch(frames, /: keepalive/);
    }
    assert.match(frames, /"seq":1/);
    await reader.cancel();
  } finally {
    release();
    await app.close();
  }
});

for (const sendHeaders of [true, false]) {
  test(`gateway shutdown releases an SSE read ${sendHeaders ? "after" : "before"} headers while an admitted write finishes`, { timeout: 6000 }, async () => {
    let streamStarted!: () => void;
    let streamClosed!: () => void;
    let writeStarted!: () => void;
    let finishWrite!: () => void;
    const started = new Promise<void>((resolve) => { streamStarted = resolve; });
    const closed = new Promise<void>((resolve) => { streamClosed = resolve; });
    const writing = new Promise<void>((resolve) => { writeStarted = resolve; });
    const finish = new Promise<void>((resolve) => { finishWrite = resolve; });
    const upstream = createServer(async (request, response) => {
      if (request.url?.startsWith("/api/events")) {
        response.once("close", streamClosed);
        if (sendHeaders) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write(": keepalive\n\n");
        }
        streamStarted();
      } else if (request.method === "POST" && request.url === "/api/admitted-write") {
        request.resume();
        writeStarted();
        await finish;
        response.writeHead(200);
        response.end("accepted");
      } else {
        response.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress && typeof upstreamAddress !== "string");
    const app = Fastify();
    registerSessionModeRoutes(app, { origin: `http://127.0.0.1:${upstreamAddress.port}` });
    const disconnect = new AbortController();
    let closing: Promise<unknown> | undefined;
    let ended = false;
    try {
      const origin = await app.listen({ host: "127.0.0.1", port: 0 });
      const stream = fetch(`${origin}/api/session/api/events?view=chat&since=12`, { signal: disconnect.signal }).catch(() => null);
      await started;
      if (sendHeaders) {
        const reply = await stream;
        assert.equal(reply?.status, 200);
        const first = await reply!.body!.getReader().read();
        assert.match(Buffer.from(first.value!).toString(), /: session-stream/);
      }
      const write = fetch(`${origin}/api/session/api/admitted-write`, {
        method: "POST",
        body: JSON.stringify({ marker: "accepted once" }),
        headers: { "content-type": "application/json", connection: "close" },
        signal: disconnect.signal,
      }).catch(() => null);
      await writing;
      closing = app.close().then(() => { ended = true; });
      assert.equal(await Promise.race([
        closed.then(() => "closed"),
        delay(1200, "timeout", { ref: false }),
      ]), "closed", "an active or pending event stream must release the runtime subscription");
      assert.equal(ended, false, "the admitted write must still hold the drain open");
      finishWrite();
      assert.equal(await (await write)?.text(), "accepted");
      await closing;
    } finally {
      disconnect.abort();
      finishWrite();
      upstream.closeAllConnections();
      await (closing ?? app.close());
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
}

test("closing an occupancy read before response headers cancels the gateway request", async () => {
  const app = Fastify();
  let markStarted!: () => void;
  let markAborted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const aborted = new Promise<void>((resolve) => { markAborted = resolve; });
  const connection = new AbortController();
  let endUpstream!: () => void;
  registerSessionModeRoutes(app, {
    origin: "http://127.0.0.1:9",
    fetch: async (_url, options) => new Promise<Response>((resolve, reject) => {
      endUpstream = () => resolve(Response.json({ state: "owned" }));
      const signal = options!.signal!;
      signal.addEventListener("abort", () => {
        markAborted();
        reject(signal.reason);
      }, { once: true });
      markStarted();
    }),
  });
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const request = fetch(`${address}/api/session/api/codex/thread/access`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: "fixture", release: false }),
      signal: connection.signal,
    });
    const closed = assert.rejects(request, { name: "AbortError" });
    await started;
    connection.abort();
    await closed;
    const deadline = AbortSignal.timeout(1000);
    await Promise.race([
      aborted,
      new Promise((_, reject) =>
        deadline.addEventListener("abort", () => reject(deadline.reason), { once: true }),
      ),
    ]);
  } finally {
    connection.abort();
    endUpstream?.();
    await app.close();
  }
});

test("session gateway chat SSE closes a hijacked stream without sending twice", async () => {
  const app = Fastify();
  const errors: unknown[] = [];
  app.addHook("onError", async (_request, _reply, error) => {
    errors.push(error);
  });
  registerSessionModeRoutes(app, {
    origin: "http://127.0.0.1:9",
    fetch: async () =>
      new Response(
        new ReadableStream({
          async pull() {
            await new Promise((resolve) => setTimeout(resolve, 20));
            throw new Error("upstream closed");
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  });
  try {
    const response = await app.inject({ url: "/api/session/api/events?view=chat" });
    assert.notEqual(response.statusCode, 500);
    assert.equal(errors.some((error) => String(error).includes("already sent")), false);
  } finally {
    await app.close();
  }
});

test("session gateway chat SSE projection stops on oversized frames", async () => {
  const app = Fastify();
  const oversized = "x".repeat(17 * 1024 * 1024);
  registerSessionModeRoutes(app, {
    origin: "http://127.0.0.1:12345",
    fetch: async () =>
      new Response(
        `data: ${JSON.stringify({
          seq: 9,
          event: "codex:notification",
          payload: {
            method: "item/agentMessage/delta",
            params: {
              threadId: "thread",
              turnId: "turn",
              itemId: "reply",
              delta: oversized,
            },
          },
        })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      ),
  });
  try {
    const response = await app.inject({
      url: "/api/session/api/events?view=chat",
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.includes(oversized), false);
    assert.match(response.body, /event: session-projection-error\n/);
    assert.match(
      response.body,
      /Session event frame exceeds chat projection limit/,
    );
  } finally {
    await app.close();
  }
});

test("chat reads the new unsent thread as empty and then reads the persisted first turn", async () => {
  const app = Fastify();
  const root = await mkdtemp(join(tmpdir(), "session-first-history-"));
  const threadId = "draft-thread";
  const turn = {
    id: "first-turn", status: "completed", startedAt: 1,
    items: [{ id: "first-reply", type: "agentMessage", text: "First reply" }],
  };
  let persisted = false;
  const ownerCalls: string[] = [];
  const nativeCallsFile = join(root, "native-reads");
  const nativeFixture = `
    const fs = require("node:fs");
    const lines = require("node:readline").createInterface({input: process.stdin});
    lines.on("line", line => {
      const {id, method, params} = JSON.parse(line);
      fs.appendFileSync(${JSON.stringify(nativeCallsFile)}, method + "\\n");
      if (method === "initialize") console.log(JSON.stringify({id, result: {}}));
      else if (method === "initialized") return;
      else if (method === "thread/turns/list" && params.threadId === ${JSON.stringify(threadId)})
        console.log(JSON.stringify({id, result: {data: [${JSON.stringify(turn)}], nextCursor: null}}));
      else process.exit(1);
    });
  `;
  registerSessionModeRoutes(app, {
    origin: "http://127.0.0.1:12345",
    attachmentRoot: join(root, "uploads"),
    loadDetailChannel: async () => ({
      registerLocalItemDetailChannel: () => {},
      registerLocalChatHistoryChannel: (scope, _dataDir, fallback, readCurrentTurn) =>
        registerChatHistoryChannel(
          scope,
          { launch: { command: process.execPath, args: ["-e", nativeFixture] } },
          "/api/session/api/codex/thread/turns/list", fallback, readCurrentTurn,
        ),
    }),
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/health") return Response.json({ status: "ok" });
      ownerCalls.push(path);
      assert.equal(JSON.parse(String(init?.body)).threadId, threadId);
      if (path.endsWith("/metadata")) return Response.json({ thread: {
        id: threadId, status: { type: "idle" }, preview: persisted ? "prompt" : "",
      } });
      assert.equal(path, "/api/codex/thread/turns/list");
      return persisted
        ? Response.json({ data: [{ ...turn, items: [] }] })
        : Response.json({ error: `thread ${threadId} is not materialized yet; thread/turns/list is unavailable before first user message` }, { status: 500 });
    },
  });
  const read = (view = "?view=chat", cursor: string | null = null) => app.inject({
    method: "POST", url: "/api/session/api/codex/thread/turns/list" + view,
    payload: { threadId, cursor },
  });
  try {
    const empty = await read();
    assert.equal(empty.statusCode, 200, empty.body);
    assert.equal(empty.headers["cache-control"], "no-store");
    assert.deepEqual(empty.json(), { data: [], nextCursor: null });
    const earlier = await read("?view=chat", "existing-cursor");
    assert.equal(earlier.statusCode, 409, earlier.body);
    assert.equal((await read("", null)).statusCode, 500);
    await assert.rejects(readFile(nativeCallsFile), { code: "ENOENT" });
    persisted = true;
    const history = await read();
    assert.equal(history.statusCode, 200, history.body);
    assert.deepEqual(history.json().data[0], turn);
    assert.equal(await readFile(nativeCallsFile, "utf8"), "initialize\ninitialized\nthread/turns/list\n");
    assert.deepEqual(new Set(ownerCalls), new Set(["/api/codex/thread/metadata", "/api/codex/thread/turns/list"]));
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("session gateway chat history projection strips tool bodies but keeps protocol shape", async () => {
  const app = Fastify();
  const big = "x".repeat(10_000);
  const requests: string[] = [];
  registerSessionModeRoutes(app, {
    origin: "http://127.0.0.1:12345",
    fetch: async (url) => {
      requests.push(String(url));
      return new Response(
        JSON.stringify({
          thread: {
            id: "thread",
            turns: [
              {
                id: "turn",
                items: [
                  { id: "reply", type: "agentMessage", text: "visible reply" },
                  {
                    id: "cmd",
                    type: "commandExecution",
                    status: "completed",
                    command: big,
                    aggregatedOutput: big,
                  },
                  {
                    id: "spawn",
                    type: "collabAgentToolCall",
                    tool: "spawnAgent",
                    status: "completed",
                    receiverThreadIds: ["child"],
                    agentsStates: {
                      child: { status: "completed", message: big },
                    },
                    prompt: big,
                  },
                ],
              },
            ],
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/api/session/api/codex/thread/read?view=chat",
      payload: { threadId: "thread" },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(requests[0], "http://127.0.0.1:12345/api/codex/thread/read");
    assert.equal(response.body.includes(big), false);
    const body = response.json();
    const items = body.thread.turns[0].items;
    assert.equal(items[0].text, "visible reply");
    assert.deepEqual(items[1], {
      id: "cmd",
      type: "commandExecution",
      status: "completed",
      command: `${big.slice(0, 1023)}…`,
      commandActions: [],
      aggregatedOutput: null,
      transcriptMetadataOnly: true,
    });
    assert.deepEqual(items[2], {
      id: "spawn",
      type: "collabAgentToolCall",
      tool: "spawnAgent",
      status: "completed",
      receiverThreadIds: ["child"],
      prompt: `${big.slice(0, 1023)}…`,
      agentsStates: {
        child: { status: "completed", message: `${big.slice(0, 1023)}…` },
      },
      transcriptMetadataOnly: true,
    });
  } finally {
    await app.close();
  }
});


test("chat metadata preserves native tool and public Hook shapes without retaining tool bodies", async () => {
  const app = Fastify();
  const privateBody = "private-tool-body".repeat(100_000);
  const items = [
    { type: "commandExecution", id: "cmd", status: "completed", command: "pnpm test", cwd: "/repo", commandActions: [{ type: "read", command: "cat a.ts", name: "a.ts", path: "/repo/a.ts" }], aggregatedOutput: privateBody, exitCode: 0, durationMs: 15 },
    { type: "fileChange", id: "files", status: "completed", changes: [{ path: "a.ts", kind: { type: "update", move_path: null }, diff: privateBody }, { path: "b.ts", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-old\n+new\n" }] },
    { type: "fileChange", id: "native", status: "completed", changes: { "/repo/native.ts": { type: "update", unified_diff: "@@ -1,2 +1,3 @@\n context\n-old\n+new\n+extra\n", move_path: null }, "/repo/created.ts": { type: "add", content: "one\ntwo\n" } } },
    { type: "mcpToolCall", id: "mcp", status: "completed", server: "github", tool: "search", arguments: { secret: privateBody }, result: { content: privateBody }, error: null },
    { type: "dynamicToolCall", id: "dynamic", namespace: "codex", tool: "read_thread", status: "completed", arguments: { threadId: "other", text: privateBody }, contentItems: [{ type: "inputText", text: privateBody }], success: true },
    { type: "webSearch", id: "web", query: "bounded query", action: { type: "search", query: "bounded query", queries: ["bounded query"] }, results: privateBody },
    { type: "reasoning", id: "thought", summary: ["public summary"], content: [privateBody] },
  ];
  const hook = { id: "hook", eventName: "Stop", source: "project", sourcePath: "/private/hook", status: "completed", displayOrder: "1", startedAt: "1", completedAt: "2", durationMs: "1", entries: [{ kind: "context", text: privateBody }, { kind: "warning", text: "public warning" }], statusMessage: null };
  registerSessionModeRoutes(app, {
    origin: "http://127.0.0.1:12345",
    fetch: async () => Response.json({ thread: { id: "thread", turns: [{ id: "turn", status: "completed", items, hookRuns: [hook] }] } }),
  });
  try {
    const response = await app.inject({ method: "POST", url: "/api/session/api/codex/thread/read?view=chat", payload: { threadId: "thread" } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.includes(privateBody), false);
    const turn = response.json().thread.turns[0];
    assert.equal(turn.items[0].command, "pnpm test");
    assert.deepEqual(turn.items[0].commandActions[0], { type: "read", command: "cat a.ts", name: "a.ts", path: "/repo/a.ts" });
    assert.equal(turn.items[0].aggregatedOutput, null);
    assert.equal(turn.items[0].transcriptMetadataOnly, true);
    assert.equal(turn.items[1].changes[0].path, "a.ts");
    assert.equal(turn.items[1].changes[0].diff, "");
    assert.equal(turn.items[1].changes[0].transcriptMetadataOnly, true);
    assert.equal(turn.items[1].changes[1].diff, "@@ -1 +1 @@\n-old\n+new\n");
    assert.equal(turn.items[1].changes[1].transcriptMetadataOnly, undefined);
    const native = turn.items.find((item: { id?: string }) => item.id === "native");
    assert.equal(native.changes[0].path, "/repo/native.ts");
    assert.equal(native.changes[0].kind.type, "update");
    assert.equal(native.changes[0].diff, "@@ -1,2 +1,3 @@\n context\n-old\n+new\n+extra\n");
    assert.equal(native.changes[0].transcriptMetadataOnly, undefined);
    assert.equal(native.changes[1].path, "/repo/created.ts");
    assert.equal(native.changes[1].kind.type, "add");
    assert.equal(native.changes[1].diff, "one\ntwo\n");
    assert.equal("unified_diff" in native.changes[0], false);
    assert.equal(turn.items[3].server, "github");
    assert.equal(turn.items[3].arguments, null);
    assert.equal(turn.items[3].result, null);
    assert.equal(turn.items[4].arguments, null);
    assert.deepEqual(turn.items[4].contentItems, []);
    assert.equal(turn.items[5].action.query, "bounded query");
    assert.deepEqual(turn.items[6].content, []);
    assert.equal(turn.hookRuns[0].id, "hook");
    assert.equal(turn.hookRuns[0].sourcePath, "/private/hook");
    assert.deepEqual(turn.hookRuns[0].entries, [{ kind: "warning", text: "public warning" }]);
    assert.ok(response.body.length < 16_000);
  } finally { await app.close(); }
});
