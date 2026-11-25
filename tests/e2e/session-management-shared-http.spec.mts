import { expect, test, type BrowserContext } from "@playwright/test";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { registerSessionManagementRoutes } from "../../apps/server/src/routes/session-management.ts";
import { registerSessionClientControlRoutes } from "../../apps/server/src/routes/session-client-control.ts";
import { observeSessionReadState, verifyObservedSessionRead } from "../../apps/server/src/services/session-read-context.ts";

const serverRequire = createRequire(
  new URL("../../apps/server/package.json", import.meta.url),
);
const webRequire = createRequire(
  new URL("../../apps/web/package.json", import.meta.url),
);
const Fastify = serverRequire("fastify");
const { build } = createRequire(webRequire.resolve("vite/package.json"))(
  "esbuild",
);
const webRoot = fileURLToPath(new URL("../../apps/web", import.meta.url));

function deferred() {
  let resolve!: () => void;
  let settled = false;
  const promise = new Promise<void>((r) => {
    resolve = () => {
      settled = true;
      r();
    };
  });
  return {
    promise,
    resolve,
    get settled() {
      return settled;
    },
  };
}
function port(app: any) {
  return (app.server.address() as { port: number }).port;
}
function lanHost() {
  const host = Object.values(networkInterfaces())
    .flat()
    .find(
      (address) => address?.family === "IPv4" && !address.internal,
    )?.address;
  if (!host) throw new Error("A real LAN IPv4 address is required");
  return host;
}

// The harness renders the real management client, stores and visibility hook.
// It deliberately does not claim to cover the full Workbench/menu/performance UI.
const harness = String.raw`
import React, {useRef} from 'react';
import {createRoot} from 'react-dom/client';
import {startSessionManagementSync,setSharedSessionUnread,markSharedSessionsRead,useSessionManagementSyncStatus,handleSessionManagementEvent} from './src/session-mode/services/sessionManagementClient.ts';
import {openEventStream} from './src/session-mode/lib/eventStream.ts';
import {UnreadDot} from './src/session-mode/components/common/SessionStatus.tsx';
import {SessionSyncIndicator} from './src/session-mode/components/layout/SessionSyncIndicator.tsx';
import {useSessionAttentionStore,latestUnread} from './src/session-mode/stores/useSessionAttentionStore.ts';
import {useAgentCenterStore} from './src/session-mode/stores/useAgentCenterStore.ts';
import {useLayoutStore} from './src/session-mode/stores/useLayoutStore.ts';
import {useAgentSettingsStore} from './src/session-mode/stores/useAgentSettingsStore.ts';
import {useAcpStore} from './src/session-mode/stores/useAcpStore.ts';
import {useSessionReadReceipt} from './src/session-mode/hooks/useSessionReadReceipt.ts';
useLayoutStore.setState({view:'settings'});
useAgentCenterStore.setState({cardsViewMode:'grid',currentAgentCardId:'a',currentAgentCardKind:'codex'});
useAgentSettingsStore.setState({selectedAgent:'codex'});useAcpStore.setState({active:false});
const stop=startSessionManagementSync(fetch,60);
const closeStream=openEventStream({agents:['codex'],onEvent:handleSessionManagementEvent});
const unread=()=>setSharedSessionUnread('codex','a');
const read=()=>markSharedSessionsRead(['a']);
window.managementFixture={unread,read,receipts:()=>useSessionAttentionStore.getState().receipts,status:()=>useSessionManagementSyncStatus.getState()};
window.addEventListener('pagehide',()=>{closeStream();stop();},{once:true});
function App(){
 const marker=useRef(null);useSessionReadReceipt('codex','a',marker);
 const receipt=useSessionAttentionStore(s=>s.receipts['codex:a']);
 const run=work=>work().catch(error=>document.querySelector('#error').textContent=error.message);
 return React.createElement('div',{className:'session-mode'},
  React.createElement('h1',null,'共享会话阅读验收'),
  React.createElement(SessionSyncIndicator),
  React.createElement('p',{'data-testid':'reply'},receipt?.completed.at(-1)?.id??'waiting'),
  React.createElement('p',{'data-testid':'unread'},String(!!latestUnread(receipt))),
  React.createElement(UnreadDot,{kind:'codex',id:'a'}),
  React.createElement('p',{'data-testid':'manual'},String(receipt?.manualUnreadRevision??0)),
  React.createElement('button',{id:'read',onClick:()=>run(read)},'全部标为已读'),
  React.createElement('button',{id:'unread',onClick:()=>run(unread)},'标记为未读'),
  React.createElement('button',{id:'enter',onClick:()=>useLayoutStore.setState({view:'agent'})},'进入阅读'),
  React.createElement('button',{id:'leave',onClick:()=>useLayoutStore.setState({view:'settings'})},'离开阅读'),
  React.createElement('p',{id:'error',role:'status'}),React.createElement('div',{ref:marker,style:{height:4}},'最新回复'));
}
createRoot(document.querySelector('#app')).render(React.createElement(App));
`;

test("desktop and phone contexts preserve shared manual unread, refresh and account fences through real HTTP", async ({
  browser,
}, testInfo) => {
  test.setTimeout(60_000);
  const root = await mkdtemp(join(tmpdir(), "session-management-http-"));
  const native = Fastify({ forceCloseConnections: true }),
    app = Fastify({ forceCloseConnections: true });
  let desktop: BrowserContext | undefined, phone: BrowserContext | undefined;
  const releases: Array<() => void> = [];
  let account = "a",
    accountEpoch = 0;
  const revisions: Record<string, number> = { a: 0, b: 0 };
  const firstUnread: Record<string, { type: "threadStart" } | null> = {
    a: { type: "threadStart" }, b: { type: "threadStart" },
  };
  let exposeReadState = true;
  let archived = false;
  const reconciliationRequests: string[] = [];
  const managementWrites: string[] = [];
  const readRefreshes: unknown[] = [];
  const streams = new Set<ServerResponse>();
  let nextSeq = 0;
  const publish = (method: string, threadId: string) => {
    const frame = { seq: ++nextSeq, event: "codex:notification", payload: { method, params: { threadId } } };
    for (const stream of streams) stream.write(`data: ${JSON.stringify(frame)}\n\n`);
  };
  app.get("/api/session/api/events", (request: any, reply: any) => {
    reply.hijack();
    const stream = reply.raw as ServerResponse;
    stream.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    stream.flushHeaders();
    streams.add(stream);
    request.raw.on("close", () => streams.delete(stream));
  });
  app.addHook("preHandler", async (request: any) => {
    if (request.method !== "POST") return;
    if (request.url === "/api/session/management/reconcile")
      reconciliationRequests.push(request.body.operationId);
    if (request.url === "/api/session/management") managementWrites.push(request.body.operationId);
    if (request.url === "/api/session/management/refresh-read-state") readRefreshes.push(request.body);
  });
  const nativeWrites: Array<{
    account: string;
    revision: string;
    operation: string;
  }> = [];
  const nativeReads: Array<{ path: string; params: any }> = [];
  let held:
    | {
        entered: ReturnType<typeof deferred>;
        release: ReturnType<typeof deferred>;
      }
    | undefined;
  const scope = () => `scope-${account}-${accountEpoch}`;
  const revision = () => `opaque-${account}-${revisions[account]}`;
  native.get("/api/internal/codex/operation-context", async () => ({
    scope: scope(),
    namespace: `native-${account}`,
  }));
  native.post("/api/codex/thread/metadata", async (request: any) => {
    nativeReads.push({ path: "metadata", params: request.body });
    if (archived && request.body.threadId === "archived-a") return {
      thread: { id: "archived-a", status: { type: "notLoaded" } },
      readState: { revision: "archived-revision", ...(exposeReadState ? { firstUnread: null } : {}) },
    };
    const captured = {
      thread: { id: "a", status: { type: "idle" } },
      readState: { revision: revision(), ...(exposeReadState ? { firstUnread: firstUnread[account] } : {}) },
    };
    const gate = held;
    held = undefined;
    if (gate) {
      gate.entered.resolve();
      await gate.release.promise;
    }
    return captured;
  });
  native.post("/api/codex/thread/turns/list", async (request: any) => {
    nativeReads.push({ path: "turns/list", params: request.body });
    expect(request.body).toMatchObject({ sortDirection: "desc", itemsView: "notLoaded" });
    expect([1, 16]).toContain(request.body.limit);
    if (archived && request.body.threadId === "archived-a") return {
      data: [{ id: "archived-native-only", status: "completed" }], nextCursor: null,
    };
    expect(request.body.threadId).toBe("a");
    return {
      data: [
        { id: `reply-${account}`, status: "completed" },
        ...(request.body.limit === 16 ? [{ id: `native-only-${account}`, status: "completed" }] : []),
      ],
      nextCursor: null,
    };
  });
  native.post(
    "/api/internal/codex/guarded-read-state",
    async (request: any, reply: any) => {
      const body = request.body;
      if (
        body.expectedScope !== scope() ||
        body.expectedRevision !== revision()
      )
        return reply
          .code(409)
          .send({ error: "Native scope/revision conflict" });
      nativeWrites.push({
        account,
        revision: body.expectedRevision,
        operation: body.operation,
      });
      revisions[account]++;
      firstUnread[account] = body.operation === "read" ? null : { type: "threadStart" };
      return { readState: { revision: revision() } };
    },
  );
  try {
    await native.listen({ host: "127.0.0.1", port: 0 });
    const nativeOrigin = `http://127.0.0.1:${port(native)}`;
    const call = async (path: string, body?: any) => {
      const response = await fetch(nativeOrigin + path, {
        method: body ? "POST" : "GET",
        ...(body
          ? {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }
          : {}),
        signal: AbortSignal.timeout(10_000),
      });
      const value = await response.json();
      if (!response.ok)
        throw Object.assign(new Error(value.error), {
          statusCode: response.status,
        });
      return value;
    };
    const nativeOptions = {
      context: () => call("/api/internal/codex/operation-context"),
      call: (method: string, params: Record<string, unknown>) => call(`/api/codex/${method}`, params),
    };
    const management = registerSessionManagementRoutes(app, {
      file: join(root, "management.json"),
      accountScope: async () =>
        (await call("/api/internal/codex/operation-context")).namespace,
      observeNativeRead: (target, replies) => observeSessionReadState(nativeOptions, target.id, replies),
      verifyNativeRead: (target, observation) => verifyObservedSessionRead(nativeOptions, target.id, observation),
      nativeRead: async (
        target,
        expectedRevision,
        operation,
        expectedScope,
      ) => {
        await call("/api/internal/codex/guarded-read-state", {
          threadId: target.id,
          expectedRevision,
          operation,
          expectedScope,
        });
      },
    });
    registerSessionClientControlRoutes(app, {
      origin: () => nativeOrigin,
      management,
      write: async (_id, work) => work(),
    });
    const seed = async (label: string) => {
      const snapshot = await management.snapshot();
      await management.apply({
        operationId: `complete-${label}`,
        windowId: snapshot.operationWindow.id,
        target: {
          namespace: snapshot.namespaces.codex!,
          kind: "codex",
          id: "a",
        },
        action: { type: "complete", replyId: `reply-${label}` },
      });
    };
    await seed("a");
    const result = await build({
      stdin: {
        contents: harness,
        resolveDir: webRoot,
        loader: "tsx",
        sourcefile: "management-browser-harness.tsx",
      },
      tsconfig: join(webRoot, "tsconfig.json"),
      bundle: true,
      format: "esm",
      platform: "browser",
      write: false,
      define: {
        "process.env.NODE_ENV": '"production"',
        "import.meta.env": JSON.stringify({ PROD: true }),
        "import.meta.hot": "undefined",
      },
      alias: { "@session": join(webRoot, "src/session-mode") },
      logLevel: "silent",
    });
    app.get("/bundle.js", async (_request: unknown, reply: any) =>
      reply.type("application/javascript").send(result.outputFiles[0].text),
    );
    app.get("/", async (_request: unknown, reply: any) =>
      reply
        .type("text/html")
        .send(
          '<!doctype html><meta charset="utf-8"><title>Shared management HTTP acceptance</title><style>body{font:16px system-ui;background:#20211e;color:#eee;margin:24px}button{margin:8px;padding:10px}p{margin:12px}</style><div id="app"></div><script type="module" src="/bundle.js"></script>',
        ),
    );
    await app.listen({ host: "0.0.0.0", port: 0 });
    const url = `http://${lanHost()}:${port(app)}`;
    desktop = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
    });
    phone = await browser.newContext({
      viewport: { width: 393, height: 852 },
      isMobile: true,
      hasTouch: true,
    });
    const a = await desktop.newPage(),
      b = await phone.newPage();
    const pageErrors: string[] = [];
    for (const page of [a, b]) page.on("pageerror", error => pageErrors.push(error.message));
    await Promise.all([a.goto(url), b.goto(url)]);
    try {
      await expect(a.getByTestId("reply")).toHaveText("reply-a");
    } catch (error) {
      console.log(
        "MANAGEMENT_BROWSER_DIAGNOSTIC",
        await a.evaluate(async () => ({
          status: (window as any).managementFixture?.status(),
          receipts: (window as any).managementFixture?.receipts(),
          server: await (await fetch("/api/session/management")).json(),
        })),
        pageErrors,
      );
      throw error;
    }
    await expect(b.getByTestId("reply")).toHaveText("reply-a");
    await a.locator("#read").click();
    await expect(a.getByTestId("unread")).toHaveText("false");
    await expect(b.getByTestId("unread")).toHaveText("false");

    const shared = await management.snapshot();
    const stale = {
      operationId: "expired-visible-read",
      windowId: "expired-window",
      target: { namespace: shared.namespaces.codex, kind: "codex", id: "a" },
      action: { type: "read", replyId: "native-only-a", manualUnreadRevision: 0, nativeReadRevision: "opaque-a-0", nativeScope: "retired-native-scope" },
      expiresAt: Date.now() - 100,
      createdAt: Date.now() - 700_000,
      state: "unknown",
      error: "操作结果待核对，未自动重复执行",
    };
    const key = "kanban.session.management.operation." + stale.operationId;
    const secondTab = await desktop.newPage();
    await secondTab.goto(url);
    await expect(secondTab.getByTestId("unread")).toHaveText("false");
    exposeReadState = false;
    await desktop.setOffline(true);
    await a.evaluate(([key, value]) => localStorage.setItem(key, value), [key, JSON.stringify(stale)]);
    await desktop.setOffline(false);
    await expect.poll(() => reconciliationRequests.filter(id => id === stale.operationId).length).toBeGreaterThan(0);
    await expect.poll(() => a.evaluate(key => localStorage.getItem(key), key)).toContain("暂时无法读取原生已读状态");
    exposeReadState = true;
    await a.bringToFront();
    await a.evaluate(() => window.dispatchEvent(new FocusEvent("focus")));
    await expect.poll(() => a.evaluate(key => localStorage.getItem(key), key)).toBeNull();
    await expect.poll(() => secondTab.evaluate(key => localStorage.getItem(key), key)).toBeNull();
    await a.reload();
    await expect(a.getByTestId("unread")).toHaveText("false");
    expect(managementWrites).not.toContain(stale.operationId);
    expect(nativeWrites).toHaveLength(1);
    expect((await management.snapshot()).revision).toBe(shared.revision);

    // The screenshot's mix of one archive completion and repeated old reads.
    const legacy = Array.from({ length: 17 }, (_, index) => ({
      ...stale,
      operationId: `archive-recovery-${index}`,
      target: { ...stale.target, id: index === 0 ? "archived-a" : "a" },
      action: index === 0 ? { type: "complete", replyId: "archived-native-only" }
        : { type: "read", replyId: "reply-a", manualUnreadRevision: 0 },
    }));
    const operationCountBefore = managementWrites.length;
    const ledgerBeforeArchiveReview = await management.snapshot();
    archived = true;
    exposeReadState = false;
    await a.evaluate(records => {
      for (const record of records)
        localStorage.setItem(`kanban.session.management.operation.${record.operationId}`, JSON.stringify(record));
    }, legacy);
    const reviewBadge = a.getByRole("button", { name: /同步待重试.*17 项/ });
    await expect(reviewBadge).toBeVisible();
    exposeReadState = true;
    publish("thread/archived", "archived-a");
    publish("thread/readState/changed", "a");
    await expect(reviewBadge).toHaveCount(0);
    const currentRecords = (page: typeof a) => page.evaluate(() => Object.keys(localStorage)
      .filter(key => key.startsWith("kanban.session.management.operation.")));
    await expect.poll(() => currentRecords(a)).toEqual([]);
    await expect.poll(() => currentRecords(secondTab)).toEqual([]);
    expect(legacy.every(record => reconciliationRequests.includes(record.operationId))).toBe(true);
    expect(managementWrites).toHaveLength(operationCountBefore);
    expect(nativeWrites).toHaveLength(1);
    expect(await management.snapshot()).toEqual(ledgerBeforeArchiveReview);
    await secondTab.close();

    await b.locator("#unread").click();
    await expect(a.getByTestId("manual")).toHaveText("1");
    await expect(b.getByTestId("unread")).toHaveText("true");

    // Hold only the first real native metadata read. The second client changes
    // manual unread while the first client's automatic proof is in flight.
    const dwellGate = { entered: deferred(), release: deferred() };
    held = dwellGate;
    releases.push(dwellGate.release.resolve);
    await a.bringToFront();
    await a.locator("#enter").click();
    await expect.poll(() => dwellGate.entered.settled).toBe(true);
    // Separate physical devices do not steal the other device's window focus.
    await b.evaluate(() => (window as any).managementFixture.unread());
    await expect(b.getByTestId("manual")).toHaveText("2");
    dwellGate.release.resolve();
    await expect(a.getByTestId("manual")).toHaveText("2");
    await a.waitForTimeout(500);
    await expect(a.getByTestId("unread")).toHaveText("true");
    expect(nativeWrites.map((write) => write.operation)).toEqual([
      "read",
      "unread",
      "unread",
    ]);
    await a.locator("#leave").click();
    await a.reload();
    await expect(a.getByTestId("manual")).toHaveText("2");
    await expect(a.getByTestId("unread")).toHaveText("true");

    const scopeGate = { entered: deferred(), release: deferred() };
    held = scopeGate;
    releases.push(scopeGate.release.resolve);
    const late = a.evaluate(async () => {
      try {
        await (window as any).managementFixture.unread();
        return "accepted";
      } catch (error) {
        return String(error);
      }
    });
    await expect.poll(() => scopeGate.entered.settled).toBe(true);
    account = "b";
    accountEpoch++;
    await seed("b");
    scopeGate.release.resolve();
    expect(await late).not.toBe("accepted");
    await expect(a.getByTestId("reply")).toHaveText("reply-b");
    await expect(b.getByTestId("reply")).toHaveText("reply-b");
    expect(nativeWrites).toHaveLength(3);
    expect(
      await a.evaluate(() =>
        localStorage.getItem("kanban.session.management.legacy.codex"),
      ),
    ).toContain("reply-a");
    await b.locator("#unread").click();
    await expect(a.getByTestId("manual")).toHaveText("1");
    expect(nativeWrites.at(-1)).toMatchObject({
      account: "b",
      revision: "opaque-b-0",
      operation: "unread",
    });
    const dot = (page: typeof a) => page.getByRole("img", { name: "有新的回复未读" });
    await expect(dot(a)).toHaveCount(1);
    await expect(dot(b)).toHaveCount(1);
    await expect.poll(() => streams.size).toBe(2);
    const writesBeforeRepair = { native: nativeWrites.length, management: managementWrites.length };
    // Simulate a read from another official Codex client. Pages receive actual
    // native EventSource frames and repair only the shared metadata.
    firstUnread.b = null;
    revisions.b++;
    publish("thread/readState/changed", "a");
    await expect(dot(a)).toHaveCount(0);
    await expect(dot(b)).toHaveCount(0);
    expect(readRefreshes.length).toBeGreaterThan(0);
    expect(nativeWrites.length).toBe(writesBeforeRepair.native);
    expect(managementWrites.length).toBe(writesBeforeRepair.management);
    await a.reload();
    await expect(a.getByTestId("reply")).toHaveText("reply-b");
    await expect(dot(a)).toHaveCount(0);
    await expect(a.getByTestId("manual")).toHaveText("1");
    await expect(a.locator("#error")).toBeEmpty();
    await expect(b.locator("#error")).toBeEmpty();
    expect(pageErrors).toEqual([]);
    const evidencePath = testInfo.outputPath("shared-management-http.json");
    await writeFile(
      evidencePath,
      JSON.stringify(
        {
          url,
          contexts: 2,
          phoneViewport: "393x852",
          nativeWrites,
          metadataReads: nativeReads.length,
          readRefreshes: readRefreshes.length,
          archiveOperationsCleared: legacy.length,
          realHttp: true,
          fullWorkbenchCovered: false,
        },
        null,
        2,
      ),
    );
    await testInfo.attach("shared-management-http.json", {
      contentType: "application/json",
      path: evidencePath,
    });
    for (const [page, name] of [
      [a, "desktop-read.png"],
      [b, "phone-read.png"],
    ] as const) {
      const path = testInfo.outputPath(name);
      await page.screenshot({ path });
      await testInfo.attach(name, { contentType: "image/png", path });
    }
  } catch (error) {
    const page = desktop?.pages()[0];
    console.log(
      "MANAGEMENT_HTTP_FAILURE",
      await page
        ?.evaluate(() => ({
          status: (window as any).managementFixture?.status(),
          error: document.querySelector("#error")?.textContent,
          receipts: (window as any).managementFixture?.receipts(),
        }))
        .catch(() => null),
      nativeWrites,
    );
    throw error;
  } finally {
    held?.release.resolve();
    releases.forEach((release) => release());
    await Promise.allSettled([desktop?.close(), phone?.close()]);
    for (const stream of streams) stream.end();
    await app.close();
    await native.close();
    await rm(root, { recursive: true, force: true });
  }
});
