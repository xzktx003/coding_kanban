import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { expect, test, type Page, type Response } from "@playwright/test";
import Fastify from "fastify";
import { registerWorkspaceFileRoutes } from "../../apps/server/src/routes/workspace-files";
import { installSessionUxFixture } from "./session-ux-fixture";

const images = [
  ["美化前", "before/portrait.png"],
  ["美化后", "after/portrait.png"],
  ["新版分组", "after/portrait-groups.png"],
  ["折叠宽屏", "after/foldable.png"],
] as const;
const referenceText = "zero\nLine two reference\nLine three reference\n";
const samplePng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aX8AAAAASUVORK5CYII=",
  "base64",
);
const externalUrl = "https://example.com/?acceptance=file-link";
type Renderer = "full" | "pending" | "failed";

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

async function setup(page: Page, renderer: Renderer) {
  const folder = await mkdtemp(join(tmpdir(), "kanban-file-link-browser-"));
  const project = join(folder, "project");
  const evidence = join(folder, "evidence");
  const app = Fastify();
  const richModule = gate();
  const slowResolve = gate();
  registerWorkspaceFileRoutes(app, {
    trashHome: join(folder, "trash"),
    roots: async () => [project],
  });
  const dispose = async () => {
    richModule.release();
    slowResolve.release();
    await app.close();
    await rm(folder, { recursive: true, force: true });
  };
  try {
    await mkdir(project);
    const originals = process.env.KANBAN_FILE_LINK_ORIGINALS;
    const liveAssets = process.env.KANBAN_FILE_LINK_LIVE_ASSETS === "1";
    if (liveAssets && (!originals || !isAbsolute(originals)))
      throw new Error(
        "Live asset verification requires the explicit original asset directory",
      );
    const assets = await Promise.all(
      images.map(async ([label, relative]) => {
        const path = join(evidence, relative);
        await mkdir(dirname(path), { recursive: true });
        const bytes = originals
          ? await readFile(join(originals, relative))
          : samplePng;
        if (!liveAssets) await writeFile(path, bytes);
        return {
          label,
          path: liveAssets ? join(originals!, relative) : path,
          width: bytes.readUInt32BE(16),
          height: bytes.readUInt32BE(20),
          sha256: createHash("sha256").update(bytes).digest("hex"),
        };
      }),
    );
    const imageResponses = new Map<string, Response>();
    page.on("response", (response) => {
      const url = new URL(response.url());
      const path = url.searchParams.get("path");
      if (
        path &&
        url.pathname.endsWith("/asset") &&
        response.request().method() === "GET" &&
        response.ok() &&
        assets.some((asset) => asset.path === path)
      )
        imageResponses.set(path, response);
    });
    const markdownPath = join(liveAssets ? originals! : evidence, "README.md");
    const markdownText = originals
      ? await readFile(join(originals, "README.md"), "utf8")
      : "# Acceptance\n\nRecorded file previews\n";
    if (!liveAssets) await writeFile(markdownPath, markdownText);
    await writeFile(join(project, "reference.txt"), referenceText);
    const text = [
      ...assets.map(({ label, path }) => "[" + label + "](" + path + ")"),
      "[完整验收记录](" + markdownPath + ":2:3)",
      "[会话相对路径](./reference.txt:3:4)",
      "[网页](" + externalUrl + ")",
    ].join("\n\n");
    const fixture = await installSessionUxFixture(page, 1);
    const [thread] = fixture.threads;
    thread.cwd = project;
    thread.turns = [
      {
        id: "file-link-turn",
        status: "completed",
        startedAt: 1,
        durationMs: 1,
        error: null,
        items: [
          {
            id: "file-link-answer",
            type: "agentMessage",
            text,
            phase: "final_answer",
          },
        ],
      },
    ] as never[];
    const cards = [
      { id: thread.id, kind: "codex", cwd: project, preview: "文件链接验收" },
    ];
    await page.route("**/api/session/tabs", (route) =>
      route.fulfill({
        json: { cards, initialized: true, revision: 1, sequence: 0 },
      }),
    );
    await page.route("**/api/session/projects", (route) =>
      route.fulfill({
        json: {
          projects: [project],
          initialized: true,
          revision: 1,
          sequence: 0,
        },
      }),
    );
    await page.addInitScript(
      ({ cards, threadId }) => {
        localStorage.setItem(
          "kanban.session.agent-center-store",
          JSON.stringify({
            version: 5,
            state: {
              cards,
              currentAgentCardId: threadId,
              currentAgentCardKind: "codex",
              cardsViewMode: "solo",
              sharedTabsInitialized: true,
            },
          }),
        );
        localStorage.setItem(
          "kanban.session.layout-storage",
          JSON.stringify({
            version: 0,
            state: {
              view: "agent",
              isSidebarOpen: false,
              isRightPanelOpen: false,
            },
          }),
        );
      },
      { cards, threadId: thread.id },
    );
    if (renderer !== "full") {
      await page.route(
        /\/src\/session-mode\/components\/codex\/thread\/CodexTranscript\.tsx/,
        async (route) => {
          if (renderer === "failed") return route.fulfill({ status: 503 });
          await richModule.wait;
          await route.continue();
        },
      );
    }

    let failedAsset: { path: string; kind: "missing" | "decode" } | undefined;
    let delayedFile: string | undefined;
    const requests: {
      method: string;
      operation: string;
      path: string;
      root: string;
    }[] = [];
    await page.route(
      /\/api\/session\/(?:local-files|workspace-files)\//,
      async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const operation = url.pathname.split("/").at(-1) ?? "";
        const method = request.method() as "GET" | "HEAD" | "POST";
        const payload = method === "POST" ? request.postDataJSON() : undefined;
        const path = payload?.path ?? url.searchParams.get("path") ?? "";
        const root = payload?.root ?? url.searchParams.get("root") ?? "";
        const liveRead =
          liveAssets &&
          url.pathname.startsWith("/api/session/local-files/") &&
          (assets.some((asset) => asset.path === path)
            ? (method === "POST" && operation === "resolve") ||
              ((method === "GET" || method === "HEAD") && operation === "asset")
            : path === markdownPath &&
              method === "POST" &&
              (operation === "resolve" || operation === "read"));
        if (
          !liveRead &&
          (!path.startsWith(folder + "/") ||
            !["asset", "resolve", "read", "list"].includes(operation))
        )
          return route.fulfill({
            status: 404,
            json: { error: "outside file-link fixture" },
          });
        requests.push({ method, operation, path, root });
        if (operation === "asset" && path === failedAsset?.path) {
          if (failedAsset.kind === "missing")
            return route.fulfill({ status: 404 });
          if (method === "GET")
            return route.fulfill({
              contentType: "image/png",
              body: "invalid PNG",
            });
        }
        if (operation === "resolve" && path === delayedFile)
          await slowResolve.wait;
        if (liveRead) return route.continue();
        const response = await app.inject({
          method,
          url: url.pathname + url.search,
          payload,
        });
        await route.fulfill({
          status: response.statusCode,
          headers: {
            "content-type": String(
              response.headers["content-type"] ?? "application/json",
            ),
          },
          body: response.rawPayload,
        });
      },
    );
    await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
    const transcript = page.locator(
      renderer === "full"
        ? '[data-codex-transcript-shell="ux-0"] .codex-markdown'
        : '[data-transcript-preparing="ux-0"]',
    );
    if (renderer === "failed")
      await expect(transcript).toContainText("完整消息视图暂时无法加载");
    if (renderer === "pending")
      await expect(transcript).toContainText("正在准备完整消息视图");
    await expect(
      transcript.getByRole("link", { name: assets[0].label }),
    ).toBeVisible();
    return {
      transcript,
      fixture,
      project,
      assets,
      markdownText,
      markdownPath,
      requests,
      imageResponses,
      dispose,
      releaseRich: richModule.release,
      releaseSlow: slowResolve.release,
      blockAsset: (path?: string, kind: "missing" | "decode" = "missing") => {
        failedAsset = path ? { path, kind } : undefined;
      },
      blockResolve: (path: string) => {
        delayedFile = path;
      },
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

for (const width of [1440, 390]) {
  const touch = width === 390;
  test.describe("transcript file links at " + width, () => {
    test.use({
      viewport: { width, height: 900 },
      hasTouch: touch,
      isMobile: touch,
    });
    for (const renderer of ["pending", "failed", "full"] as const) {
      test(
        renderer +
          " renderer opens the correct file without leaving the conversation",
        async ({ page }, info) => {
          const fixture = await setup(page, renderer);
          const panel = page.getByRole("region", { name: "会话文件管理" });
          const ownerTab = page.locator('[data-tab-key="codex:ux-0"]');
          let popups = 0;
          page.on("popup", () => {
            popups++;
          });
          const click = (label: string) => {
            const link = fixture.transcript.getByRole("link", {
              name: label,
              exact: true,
            });
            return touch ? link.tap() : link.click();
          };
          const close = async () => {
            await page
              .getByRole("button", {
                name: touch ? "返回会话" : "收起右侧面板",
                exact: true,
              })
              .click();
            await expect(panel).toBeHidden();
            await expect(ownerTab).toHaveAttribute("aria-selected", "true");
          };
          const verifyImage = async (
            asset: (typeof fixture.assets)[number],
          ) => {
            const image = panel.getByRole("img", {
              name: basename(asset.path),
              exact: true,
            });
            await expect(image).toBeVisible();
            expect(
              await image.evaluate((element: HTMLImageElement) => ({
                width: element.naturalWidth,
                height: element.naturalHeight,
                path: new URL(element.currentSrc).searchParams.get("path"),
              })),
            ).toEqual({
              width: asset.width,
              height: asset.height,
              path: asset.path,
            });
            if (touch) {
              const bounds = await panel.boundingBox();
              expect(bounds?.width).toBeGreaterThanOrEqual(width - 2);
            }
          };
          const delivered: typeof fixture.assets = [];
          try {
            expect(
              await fixture.transcript
                .getByRole("link", { name: "网页" })
                .getAttribute("href"),
            ).toBe(externalUrl);
            for (const [index, asset] of fixture.assets.entries()) {
              if (renderer === "full" && index === 0) {
                fixture.blockAsset(asset.path);
                await click(asset.label);
                await expect(panel.getByRole("alert")).toHaveText(
                  "图片已移动或不存在。",
                );
                expect(fixture.requests).toContainEqual({
                  method: "HEAD",
                  operation: "asset",
                  path: asset.path,
                  root: "/",
                });
                const retry = panel.getByRole("button", {
                  name: "重试图片预览",
                });
                fixture.blockAsset(asset.path, "decode");
                await retry.click();
                await expect(panel.getByRole("alert")).toHaveText(
                  "浏览器无法完整读取或解码这张图片。",
                );
                fixture.blockAsset();
                await retry.click();
              } else {
                await click(asset.label);
              }
              await verifyImage(asset);
              const response = fixture.imageResponses.get(asset.path);
              expect(response?.headers()["content-type"]).toMatch(
                /^image\/png\b/,
              );
              expect(
                createHash("sha256")
                  .update(await response!.body())
                  .digest("hex"),
              ).toBe(asset.sha256);
              if (renderer === "full" && !touch && index === 0) {
                const initialWidth = (await panel.boundingBox())?.width ?? 0;
                await page
                  .getByRole("button", { name: "放大工具区", exact: true })
                  .click();
                await expect
                  .poll(async () => (await panel.boundingBox())?.width ?? 0)
                  .toBeGreaterThan(initialWidth);
                await verifyImage(asset);
                await page
                  .getByRole("button", { name: "还原工具区", exact: true })
                  .click();
              }
              delivered.push(asset);
              await close();
            }
            for (const file of [
              {
                label: "完整验收记录",
                value: fixture.markdownText,
                row: 1,
                column: 0,
              },
              {
                label: "会话相对路径",
                value: referenceText,
                row: 2,
                column: 3,
              },
            ]) {
              if (touch) await click(file.label);
              else
                await fixture.transcript
                  .getByRole("link", { name: file.label })
                  .press("Enter");
              const editor = panel.locator(".ace_editor:visible");
              await expect
                .poll(() =>
                  editor.evaluate((element: any) => {
                    const editor = element.env.editor;
                    return {
                      value: editor.getValue(),
                      ...editor.getCursorPosition(),
                    };
                  }),
                )
                .toEqual({
                  value: file.value,
                  row: file.row,
                  column: file.column,
                });
              await close();
            }
            if (renderer === "full") {
              const [slow, latest] = fixture.assets;
              fixture.blockResolve(slow.path);
              await click(slow.label);
              await expect
                .poll(
                  () =>
                    fixture.requests.filter(
                      ({ operation, path }) =>
                        operation === "resolve" && path === slow.path,
                    ).length,
                )
                .toBe(2);
              await click(latest.label);
              await verifyImage(latest);
              const slowFinished = page.waitForResponse(
                (response) =>
                  response.url().endsWith("/resolve") &&
                  response.request().postDataJSON()?.path === slow.path,
              );
              fixture.releaseSlow();
              await slowFinished;
              await verifyImage(latest);
              await close();
            }
            if (renderer === "pending") {
              fixture.releaseRich();
              await expect(
                page.locator('[data-transcript-preparing="ux-0"]'),
              ).toHaveCount(0);
            }
            expect(popups).toBe(0);
            const projects = page.locator(".session-global-projects");
            await projects.click();
            await expect(
              page.getByText("项目", { exact: true }).first(),
            ).toBeVisible();
            expect(
              fixture.fixture.calls.filter(({ path }) =>
                /\/(?:turn\/(?:start|interrupt|steer)|thread\/(?:start|resume|acquire))$/.test(
                  path,
                ),
              ),
            ).toEqual([]);
            await info.attach("file-link-results", {
              contentType: "application/json",
              body: JSON.stringify(
                { renderer, width, delivered, popups },
                null,
                2,
              ),
            });
          } finally {
            await fixture.dispose();
          }
        },
      );
    }
  });
}
