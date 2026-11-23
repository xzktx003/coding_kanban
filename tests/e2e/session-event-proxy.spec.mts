import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ViteDevServer } from "vite";
import { resolveWebDevProxies } from "../../apps/web/src/lib/dev-server-config.ts";

const fromWeb = createRequire(new URL("../../apps/web/package.json", import.meta.url));

test("HTTPS dev proxy closes a browser event stream when the gateway socket disappears", async ({ browser }) => {
  const lan = process.env.PLAYWRIGHT_FIXTURE_HOST ??
    Object.values(networkInterfaces()).flat().find(
      (address) => address?.family === "IPv4" && !address.internal,
    )?.address;
  if (!lan) throw new Error("A LAN interface or PLAYWRIGHT_FIXTURE_HOST is required");
  const scratch = await mkdtemp(join(tmpdir(), "kanban-session-event-proxy-"));
  let active: ServerResponse | undefined;
  const gateway = createServer((request, response) => {
    if (request.method === "GET" && request.url?.startsWith("/api/session/api/events?")) {
      active = response;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: connected\n\n");
      return;
    }
    response.end("ok");
  });
  let vite: ViteDevServer | undefined;
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const key = join(scratch, "key.pem"), cert = join(scratch, "cert.pem");
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=Isolated event proxy", "-keyout", key, "-out", cert,
    ], { stdio: "ignore" });
    gateway.listen(0, "127.0.0.1");
    await once(gateway, "listening");
    const address = gateway.address();
    if (!address || typeof address === "string") throw new Error("Missing gateway port");
    const { createServer: createVite } = await import(pathToFileURL(fromWeb.resolve("vite")).href);
    vite = await createVite({
      configFile: false, root: scratch, logLevel: "silent",
      server: {
        host: "0.0.0.0", port: 0, hmr: false,
        https: { key: await readFile(key), cert: await readFile(cert) },
        proxy: resolveWebDevProxies({
          apiTarget: `http://127.0.0.1:${address.port}`,
          wsTarget: `ws://127.0.0.1:${address.port}`,
        }),
      },
    });
    await vite!.listen();
    const listening = vite!.httpServer!.address();
    if (!listening || typeof listening === "string") throw new Error("Missing frontend port");
    const page = await context.newPage();
    await page.goto(`https://${lan}:${listening.port}/api/ready`);
    const applicationErrors: string[] = [];
    page.on("pageerror", (error) => applicationErrors.push(error.message));
    await page.evaluate(() => {
      const probe = { opened: false, errors: 0 };
      Object.assign(window, { eventProxyProbe: probe });
      const stream = new EventSource("/api/session/api/events?view=chat&since=12");
      stream.onmessage = () => { probe.opened = true; };
      stream.onerror = () => {
        stream.close();
        probe.errors++;
      };
    });
    await expect.poll(() => page.evaluate(() => (window as any).eventProxyProbe.opened)).toBe(true);
    active!.destroy(); // Simulate gateway exit after headers and a complete event.
    await expect.poll(() => page.evaluate(() => (window as any).eventProxyProbe.errors), {
      timeout: 2000,
    }).toBe(1);
    expect(await page.evaluate(() => fetch("/api/ready").then((response) => response.text()))).toBe("ok");
    expect(applicationErrors).toEqual([]);
  } finally {
    active?.destroy();
    await context.close();
    await vite?.close();
    if (gateway.listening) {
      gateway.closeAllConnections();
      await new Promise<void>((done) => gateway.close(() => done()));
    }
    await rm(scratch, { recursive: true, force: true });
  }
});
