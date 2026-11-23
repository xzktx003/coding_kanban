import { loadStartupEnv } from "./startup-env.mjs";
import { spawn } from "node:child_process";
import { watch, readFileSync, existsSync } from "node:fs";
import { readdir, lstat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Quota exhaustion must not prevent startup or stop the existing gateway.
// Metadata polling is bounded and never reads source or credential contents.
export async function watchWithQuotaFallback(
  path,
  options,
  onChange,
  {
    nativeWatch = watch,
    pollMs = 1000,
    forcePolling = false,
    onQuota = () => {},
    onError = (error) =>
      console.error("[server-watch] Watch failed:", error.message),
  } = {},
) {
  if (!Number.isInteger(pollMs) || pollMs < 25 || pollMs > 60000)
    throw new Error("Invalid watch polling interval");
  const quota = (error) => ["EMFILE", "ENOSPC"].includes(error?.code);
  let native,
    timer,
    closed = false,
    polling = false,
    busy = false;
  async function snapshot() {
    const entries = new Map();
    const dirs = [path];
    for (let index = 0; index < dirs.length; index++) {
      for (const entry of await readdir(dirs[index], { withFileTypes: true })) {
        if (entries.size >= 4096)
          throw new Error("Watch polling snapshot exceeds 4096 entries");
        if (entry.isSymbolicLink()) continue;
        const full = join(dirs[index], entry.name);
        let stat;
        try {
          stat = await lstat(full);
        } catch (error) {
          if (error.code === "ENOENT") continue;
          throw error;
        }
        if (stat.isSymbolicLink()) continue;
        entries.set(
          relative(path, full),
          `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`,
        );
        if (options.recursive && stat.isDirectory()) dirs.push(full);
      }
    }
    return entries;
  }
  async function poll() {
    if (polling || closed) return;
    polling = true;
    native?.close();
    let before = await snapshot();
    if (closed) return;
    timer = setInterval(async () => {
      if (busy || closed) return;
      busy = true;
      try {
        const after = await snapshot();
        if (closed) return;
        for (const name of new Set([...before.keys(), ...after.keys()]))
          if (before.get(name) !== after.get(name)) onChange("change", name);
        before = after;
      } catch (error) {
        if (!closed) onError(error);
      } finally {
        busy = false;
      }
    }, pollMs);
  }
  try {
    if (forcePolling) {
      await poll();
      return { close, poll };
    }
    native = nativeWatch(path, options, onChange);
    native.on("error", (error) => {
      if (closed) return;
      if (quota(error))
        void Promise.resolve()
          .then(() => onQuota(error))
          .then(poll)
          .catch(onError);
      else onError(error);
    });
  } catch (error) {
    if (!quota(error)) throw error;
    await onQuota(error);
    await poll();
  }
  return { close, poll };
  function close() {
    closed = true;
    clearInterval(timer);
    native?.close();
  }
}

// One owner serializes installs and replacements; failed preparation never stops
// the live gateway. A change arriving during preparation gets another pass.
export function createGatewayReloadControl(processLike, request) {
  const reload = () => void request();
  processLike.on("SIGUSR2", reload);
  return () => processLike.off("SIGUSR2", reload);
}

export function createRestartQueue({ prepare, restart, onError }) {
  let pending = false;
  let running;
  return function request() {
    pending = true;
    if (!running) {
      running = (async () => {
        while (pending) {
          pending = false;
          try {
            await prepare();
            // Recheck the newest manifests before replacing the live process.
            if (pending) continue;
            await restart();
          } catch (error) {
            onError(error);
          }
        }
      })().finally(() => {
        running = undefined;
      });
    }
    return running;
  };
}

export function createGatewayCrashRecovery({
  restart,
  onRetry = () => {},
  onExhausted = () => {},
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const delays = [1000, 2000, 4000];
  let attempts = 0;
  let timer;
  const cancel = () => {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  };
  return {
    cancel,
    reset() {
      cancel();
      attempts = 0;
    },
    exited(startedAt) {
      cancel();
      if (now() - startedAt >= 60000) attempts = 0;
      if (attempts >= delays.length) {
        onExhausted();
        return;
      }
      const delay = delays[attempts++];
      onRetry(attempts, delay);
      timer = setTimer(() => {
        timer = undefined;
        void restart();
      }, delay);
    },
  };
}

function command(command, args, options) {
  return new Promise((resolveCommand, reject) => {
    const child = spawn(command, args, { ...options, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolveCommand();
      else reject(new Error(`${command} failed (${code ?? signal})`));
    });
  });
}

export function createDependencyPreparation({
  root,
  run = command,
  env = process.env,
}) {
  const manifests = [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "apps/server/package.json",
    "apps/web/package.json",
    "packages/shared/package.json",
    "packages/session-runtime/package.json",
  ];
  let installed;
  const fingerprintNow = () =>
    manifests
      .map((path) => readFileSync(resolve(root, path), "utf8"))
      .join("\n");
  return async () => {
    while (true) {
      const fingerprint = fingerprintNow();
      const runtimeEnv = loadStartupEnv(root, { ...env });
      const targets = ["apps/server"];
      if (
        runtimeEnv.SESSION_MODE_ENABLED !== "0" &&
        !runtimeEnv.SESSION_RUNTIME_BIN
      )
        targets.push("packages/session-runtime");
      const required = targets.flatMap((target) => {
        const path = resolve(root, target, "package.json");
        const resolver = createRequire(path);
        const { dependencies = {} } = JSON.parse(readFileSync(path, "utf8"));
        return Object.keys(dependencies).map((name) => ({
          name,
          resolver,
          target,
        }));
      });
      const missingDependencies = () =>
        required.filter(({ name, resolver }) => {
          try {
            return !existsSync(resolver.resolve(name));
          } catch (error) {
            // A workspace package can export only subpaths. Node reports
            // ERR_PACKAGE_PATH_NOT_EXPORTED and names that package directory.
            // A removed package or a package that no longer resolves is missing.
            const message = error instanceof Error ? error.message : "";
            const named = message.match(/in (\/[^:\n]+)\/package\.json/);
            return !(
              error?.code === "ERR_PACKAGE_PATH_NOT_EXPORTED" &&
              named?.[1] &&
              existsSync(named[1])
            );
          }
        });
      const missing = missingDependencies().length > 0;
      if (installed !== fingerprint || missing) {
        console.log(
          "[server-watch] Preparing locked dependencies before gateway replacement…",
        );
        await run("pnpm", ["install", "--frozen-lockfile"], {
          cwd: root,
          env: runtimeEnv,
        });
        if (fingerprintNow() !== fingerprint) continue;
        const unresolved = missingDependencies();
        if (unresolved.length)
          throw new Error(
            `Missing dependencies: ${unresolved.map(({ name, target }) => `${target}: ${name}`).join(", ")}`,
          );
        installed = fingerprint;
      }
      return;
    }
  };
}

function waitForGatewayPreparation(worker) {
  return new Promise((resolvePrepared, reject) => {
    const timeout = setTimeout(() => {
      failed(new Error("Gateway module preparation timed out"));
    }, 30_000);
    function cleanup() {
      clearTimeout(timeout);
      worker.off("message", message);
      worker.off("exit", exited);
      worker.off("error", failed);
    }
    function message(value) {
      if (value !== "gateway-prepared") return;
      cleanup();
      resolvePrepared();
    }
    function exited(code, signal) {
      failed(new Error(`Gateway module preparation exited (${signal ?? code})`));
    }
    function failed(error) {
      cleanup();
      reject(error);
    }
    worker.on("message", message);
    worker.once("exit", exited);
    worker.once("error", failed);
  });
}

async function main() {
  const serverRoot = resolve(root, "apps/server");
  let child;
  let candidate;
  let retiring;
  let stopping = false;
  let timer;
  let changeRevision = 0;
  const watchers = [];
  let watchQuota = false;
  const watched = (path, options, onChange) =>
    watchWithQuotaFallback(path, options, onChange, {
      forcePolling: watchQuota,
      onQuota: async () => {
        // Recursive Node watchers can be partially registered when another watch
        // exposes quota exhaustion. Switch this gateway's whole group together.
        watchQuota = true;
        await Promise.all(watchers.map((watcher) => watcher.poll()));
      },
    });
  async function stopChild(current) {
    if (!current?.pid || current.exitCode !== null || current.signalCode !== null) return;
    await new Promise((resolveStop) => {
      const timeout = setTimeout(() => current.kill("SIGKILL"), 5000);
      current.once("exit", () => {
        clearTimeout(timeout);
        resolveStop();
      });
      current.kill("SIGTERM");
    });
  }
  function stopActiveChild() {
    const previous = child;
    // Planned replacement/shutdown must not schedule crash recovery.
    child = undefined;
    return stopChild(previous);
  }
  const prepareDependencies = createDependencyPreparation({ root });
  const request = createRestartQueue({
    prepare: async () => {
      await prepareDependencies();
      // Static imports may cache shared before index.ts checks its build.
      console.log("[server-watch] Building shared before gateway replacement…");
      await command(
        "pnpm",
        ["--filter", "@agent-orchestrator/shared", "build"],
        {
          cwd: root,
          env: process.env,
        },
      );
    },
    restart: async () => {
      if (stopping) return;
      // Run tsx in this process rather than through a shell/CLI child tree.
      const revision = changeRevision;
      const current = spawn(
        process.execPath,
        ["--import", "tsx", "src/index.ts"],
        {
          cwd: serverRoot,
          env: { ...process.env, KANBAN_GATEWAY_WAIT_FOR_ACTIVATION: "1" },
          stdio: ["inherit", "inherit", "inherit", "ipc"],
        },
      );
      candidate = current;
      let startedAt;
      current.on("error", (error) => {
        console.error("[server-watch] Gateway spawn error:", error.message);
      });
      current.on("exit", (code, signal) => {
        if (stopping || child !== current) return;
        child = undefined;
        console.error(
          `[server-watch] Gateway exited unexpectedly (${signal ?? code}).`,
        );
        recovery.exited(startedAt);
      });
      try {
        await waitForGatewayPreparation(current);
        if (stopping || changeRevision !== revision) return;
        // Only imports and configuration are prepared in parallel. The new
        // process cannot load live state, run background work or bind the port
        // until the previous gateway has released them.
        recovery.cancel();
        retiring = stopActiveChild();
        await retiring;
        if (stopping) return;
        if (!current.connected || current.exitCode !== null || current.signalCode !== null)
          throw new Error("Prepared gateway exited during handoff");
        startedAt = Date.now();
        child = current;
        candidate = undefined;
        current.send("gateway-activate", (error) => {
          if (!error || stopping || child !== current) return;
          console.error("[server-watch] Gateway activation failed:", error.message);
          current.kill("SIGTERM");
        });
      } finally {
        if (candidate === current) {
          await stopChild(current);
          if (candidate === current) candidate = undefined;
        }
      }
    },
    onError: (error) => {
      const live =
        child?.pid && child.exitCode === null && child.signalCode === null;
      console.error(
        live
          ? "[server-watch] Preparation failed; current gateway retained. Fix the reported error and save a watched file to retry."
          : "[server-watch] Preparation failed; gateway is unavailable. Recovery will retry within the bounded recovery budget.",
        error.message,
      );
      if (!live && !stopping) recovery.exited(Date.now());
    },
  });
  const recovery = createGatewayCrashRecovery({
    restart: () => request(),
    onRetry: (attempt, delay) =>
      console.error(
        `[server-watch] Recovering gateway in ${delay}ms (attempt ${attempt}/3).`,
      ),
    onExhausted: () =>
      console.error(
        "[server-watch] Gateway recovery exhausted; fix the failure and save a watched file to retry.",
      ),
  });
  const changed = () => {
    changeRevision++;
    recovery.reset();
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!stopping) void request();
    }, 500);
  };
  // File-watch delivery can stall without an error. This explicit signal only
  // reloads the gateway; it never addresses the session runtime process.
  const stopReloadControl = createGatewayReloadControl(process, changed);
  for (const path of ["apps/server/src", "packages/shared/src"]) {
    watchers.push(
      await watched(
        resolve(root, path),
        { recursive: true },
        (_event, name) => {
          if (
            name &&
            /\.(?:ts|tsx|js|mjs|json)$/.test(String(name)) &&
            !/\.(?:test|spec)\.(?:ts|tsx|js|mjs)$/.test(String(name))
          ) changed();
        },
      ),
    );
  }
  for (const [path, names] of [
    [".", ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]],
    ["apps/server", ["package.json"]],
    ["apps/web", ["package.json"]],
    ["packages/shared", ["package.json"]],
    ["packages/session-runtime", ["package.json"]],
  ]) {
    watchers.push(
      await watched(resolve(root, path), {}, (_event, name) => {
        if (names.includes(String(name))) changed();
      }),
    );
  }
  for (const signal of ["SIGTERM", "SIGINT"])
    process.once(signal, async () => {
      if (stopping) return;
      stopping = true;
      clearTimeout(timer);
      recovery.cancel();
      stopReloadControl();
      watchers.forEach((watcher) => watcher.close());
      const preparing = candidate;
      candidate = undefined;
      await Promise.all([retiring, stopActiveChild(), stopChild(preparing)]);
      process.exit(0);
    });
  await request();
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error("[server-watch]", error);
    process.exitCode = 1;
  });
}
