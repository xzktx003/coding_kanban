import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { GitAutoUpdateService } from "./git-auto-update-service.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function createRemoteFixture() {
  const root = await mkdtemp(join(tmpdir(), "coding-kanban-auto-pull-"));
  const remote = join(root, "remote.git");
  const local = join(root, "local");
  const peer = join(root, "peer");

  git(root, ["init", "--bare", "--initial-branch=main", remote]);
  git(root, ["clone", remote, local]);
  git(local, ["config", "user.email", "local@example.test"]);
  git(local, ["config", "user.name", "Local Test"]);
  await writeFile(join(local, "tracked.txt"), "initial\n");
  git(local, ["add", "tracked.txt"]);
  git(local, ["commit", "-m", "initial"]);
  git(local, ["push", "-u", "origin", "main"]);

  git(root, ["clone", remote, peer]);
  git(peer, ["config", "user.email", "peer@example.test"]);
  git(peer, ["config", "user.name", "Peer Test"]);

  return {
    local,
    peer,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

test("only reports an available update until the user confirms the pull", async () => {
  const fixture = await createRemoteFixture();
  try {
    await writeFile(join(fixture.peer, "tracked.txt"), "remote update\n");
    git(fixture.peer, ["add", "tracked.txt"]);
    git(fixture.peer, ["commit", "-m", "remote update"]);
    git(fixture.peer, ["push"]);
    const remoteHead = git(fixture.peer, ["rev-parse", "HEAD"]);
    const originalHead = git(fixture.local, ["rev-parse", "HEAD"]);
    let scheduledHead: string | undefined;
    let cancelledFinalizers = 0;

    const service = new GitAutoUpdateService({
      sourceRoot: fixture.local,
      intervalMinutes: 10,
      scheduleUpdateFinalize: async (sourceRoot, targetHead) => {
        assert.equal(sourceRoot, fixture.local);
        assert.equal(git(fixture.local, ["rev-parse", "HEAD"]), originalHead);
        scheduledHead = targetHead;
        return () => {
          cancelledFinalizers += 1;
        };
      },
    });
    const available = await service.checkNow();

    assert.equal(available.phase, "available");
    assert.equal(available.remoteHead, remoteHead);
    assert.notEqual(git(fixture.local, ["rev-parse", "HEAD"]), remoteHead);
    assert.equal(
      await readFile(join(fixture.local, "tracked.txt"), "utf8"),
      "initial\n",
    );

    const updated = await service.applyUpdate();

    assert.equal(updated.phase, "updated");
    assert.equal(updated.remoteHead, remoteHead);
    assert.equal(scheduledHead, remoteHead);
    assert.equal(cancelledFinalizers, 0);
    assert.equal(git(fixture.local, ["rev-parse", "HEAD"]), remoteHead);
    assert.equal(
      await readFile(join(fixture.local, "tracked.txt"), "utf8"),
      "remote update\n",
    );
  } finally {
    await fixture.cleanup();
  }
});

test("checks the configured GitLab upstream even when origin remains unchanged", async () => {
  const fixture = await createRemoteFixture();
  try {
    const gitlab = join(fixture.local, "..", "gitlab.git");
    git(fixture.local, [
      "clone",
      "--bare",
      "-q",
      git(fixture.local, ["remote", "get-url", "origin"]),
      gitlab,
    ]);
    git(fixture.local, ["remote", "add", "gitlab", gitlab]);
    git(fixture.local, ["fetch", "gitlab"]);
    git(fixture.local, ["branch", "--set-upstream-to=gitlab/main", "main"]);
    git(fixture.peer, ["remote", "add", "gitlab", gitlab]);

    await writeFile(join(fixture.peer, "tracked.txt"), "gitlab update\n");
    git(fixture.peer, ["add", "tracked.txt"]);
    git(fixture.peer, ["commit", "-m", "gitlab update"]);
    git(fixture.peer, ["push", "gitlab", "main"]);
    const gitlabHead = git(fixture.peer, ["rev-parse", "HEAD"]);

    const service = new GitAutoUpdateService({
      sourceRoot: fixture.local,
      intervalMinutes: 10,
    });
    const available = await service.checkNow();

    assert.equal(available.phase, "available");
    assert.equal(available.remoteHead, gitlabHead);
    assert.notEqual(
      git(fixture.local, ["rev-parse", "origin/main"]),
      gitlabHead,
    );
  } finally {
    await fixture.cleanup();
  }
});

test("detects blockers without modifying the index and clears them at the same upstream head", async () => {
  const fixture = await createRemoteFixture();
  try {
    const originalHead = git(fixture.local, ["rev-parse", "HEAD"]);
    await writeFile(join(fixture.local, "tracked.txt"), "local draft\n");
    await writeFile(join(fixture.peer, "tracked.txt"), "remote update\n");
    git(fixture.peer, ["add", "tracked.txt"]);
    git(fixture.peer, ["commit", "-m", "remote update"]);
    git(fixture.peer, ["push"]);
    let scheduledFinalizers = 0;
    const index = await readFile(join(fixture.local, ".git", "index"));

    const service = new GitAutoUpdateService({
      sourceRoot: fixture.local,
      intervalMinutes: 30,
      scheduleUpdateFinalize: async () => {
        scheduledFinalizers += 1;
        return () => {};
      },
    });
    const available = await service.checkNow();

    assert.equal(available.phase, "conflict");
    assert.equal(available.conflictReason, "local-changes");
    assert.deepEqual(available.worktree?.differentPaths, ["tracked.txt"]);
    assert.deepEqual(await readFile(join(fixture.local, ".git", "index")), index);
    assert.equal(git(fixture.local, ["rev-parse", "HEAD"]), originalHead);
    assert.equal(
      await readFile(join(fixture.local, "tracked.txt"), "utf8"),
      "local draft\n",
    );

    const conflict = await service.applyUpdate();

    assert.equal(conflict.phase, "conflict");
    assert.equal(conflict.conflictReason, "local-changes");
    assert.equal(scheduledFinalizers, 0);
    assert.equal(git(fixture.local, ["rev-parse", "HEAD"]), originalHead);
    assert.equal(git(fixture.local, ["diff", "--name-only"]), "tracked.txt");
    assert.throws(() =>
      git(fixture.local, ["rev-parse", "--verify", "MERGE_HEAD"]),
    );
    await writeFile(join(fixture.local, "tracked.txt"), "initial\n");
    const recovered = await service.checkNow();
    assert.equal(recovered.remoteHead, available.remoteHead);
    assert.equal(recovered.phase, "available");
    assert.equal(recovered.conflictReason, null);
    assert.equal(git(fixture.local, ["rev-parse", "HEAD"]), originalHead);
    assert.equal(scheduledFinalizers, 0);
  } finally {
    await fixture.cleanup();
  }
});

test("detects diverged history and leaves both branches intact even after confirmation", async () => {
  const fixture = await createRemoteFixture();
  try {
    await writeFile(join(fixture.local, "local.txt"), "local commit\n");
    git(fixture.local, ["add", "local.txt"]);
    git(fixture.local, ["commit", "-m", "local commit"]);
    const localHead = git(fixture.local, ["rev-parse", "HEAD"]);

    await writeFile(join(fixture.peer, "remote.txt"), "remote commit\n");
    git(fixture.peer, ["add", "remote.txt"]);
    git(fixture.peer, ["commit", "-m", "remote commit"]);
    git(fixture.peer, ["push"]);

    const service = new GitAutoUpdateService({
      sourceRoot: fixture.local,
      intervalMinutes: 10,
    });
    const available = await service.checkNow();

    assert.equal(available.phase, "conflict");
    assert.equal(available.conflictReason, "diverged");
    assert.equal(git(fixture.local, ["rev-parse", "HEAD"]), localHead);

    const conflict = await service.applyUpdate();

    assert.equal(conflict.phase, "conflict");
    assert.equal(conflict.conflictReason, "diverged");
    assert.equal(git(fixture.local, ["rev-parse", "HEAD"]), localHead);
    assert.equal(git(fixture.local, ["status", "--porcelain"]), "");
  } finally {
    await fixture.cleanup();
  }
});

test("shows matching files separately and protects divergent, untracked and ignored files", async t => {
  const { local, peer, cleanup } = await createRemoteFixture();
  t.after(cleanup);
  await writeFile(join(peer, "tracked.txt"), "same local bytes\n");
  await writeFile(join(peer, "untracked.txt"), "upstream only\n");
  await writeFile(join(peer, ":ignored.txt"), "same ignored bytes\n");
  git(peer, ["add", "--all"]);
  git(peer, ["commit", "-m", "incoming additions"]);
  git(peer, ["push"]);
  await writeFile(join(local, "tracked.txt"), "same local bytes\n");
  await writeFile(join(local, "untracked.txt"), "private draft\n");
  await writeFile(join(local, ":ignored.txt"), "same ignored bytes\n");
  await writeFile(join(local, ".gitignore"), ":ignored.txt\n");
  const service = new GitAutoUpdateService({ sourceRoot: local, intervalMinutes: 10 });
  const remoteHead = git(peer, ["rev-parse", "HEAD"]);
  const originalHead = git(local, ["rev-parse", "HEAD"]);
  const index = await readFile(join(local, ".git", "index"));
  const check = await service.checkNow();
  assert.equal(check.phase, "conflict");
  assert.deepEqual(check.worktree?.differentPaths, ["untracked.txt"]);
  assert.deepEqual(check.worktree?.matchingPaths, [":ignored.txt", "tracked.txt"]);
  assert.deepEqual(await readFile(join(local, ".git", "index")), index);
  assert.equal((await service.applyUpdate()).phase, "conflict");
  assert.equal(git(local, ["rev-parse", "HEAD"]), originalHead);
  assert.equal(await readFile(join(local, "untracked.txt"), "utf8"), "private draft\n");

  // Staging the identical tracked version is safe in the fixture, but an
  // occupied ignored path must still prevent the real fast-forward.
  git(local, ["add", "tracked.txt"]);
  await rm(join(local, "untracked.txt"));
  assert.equal((await service.applyUpdate()).phase, "conflict");
  assert.equal(await readFile(join(local, ":ignored.txt"), "utf8"), "same ignored bytes\n");
  await rm(join(local, ":ignored.txt"));
  const recovered = await service.checkNow();
  assert.equal(recovered.remoteHead, remoteHead);
  assert.equal(recovered.phase, "available");
  assert.equal(git(local, ["rev-parse", "HEAD"]), originalHead);
  assert.equal((await service.applyUpdate()).phase, "updated");
  assert.equal(git(local, ["rev-parse", "HEAD"]), remoteHead);
  assert.equal(await readFile(join(local, ".gitignore"), "utf8"), ":ignored.txt\n");
});

test("a worktree change after check still blocks explicit fast-forward even with autostash configured", async t => {
  const { local, peer, cleanup } = await createRemoteFixture();
  t.after(cleanup);
  await writeFile(join(peer, "tracked.txt"), "incoming\n");
  git(peer, ["commit", "-am", "incoming"]);
  git(peer, ["push"]);
  git(local, ["config", "merge.autostash", "true"]);
  const originalHead = git(local, ["rev-parse", "HEAD"]);
  let cancelled = false;
  const service = new GitAutoUpdateService({
    sourceRoot: local, intervalMinutes: 10,
    scheduleUpdateFinalize: async () => {
      await writeFile(join(local, "tracked.txt"), "late edit\n");
      return () => { cancelled = true; };
    },
  });
  assert.equal((await service.checkNow()).phase, "available");
  assert.equal((await service.applyUpdate()).phase, "conflict");
  assert.equal(cancelled, true);
  assert.equal(git(local, ["rev-parse", "HEAD"]), originalHead);
  assert.equal(git(local, ["stash", "list"]), "");
  assert.equal(await readFile(join(local, "tracked.txt"), "utf8"), "late edit\n");
});

test("coalesces concurrent checks into one Git operation", async () => {
  let runs = 0;
  let release: (() => void) | undefined;
  const operation = new Promise<void>((resolve) => {
    release = resolve;
  });
  const service = new GitAutoUpdateService({
    sourceRoot: "/repo",
    intervalMinutes: 10,
    checkRunner: async () => {
      runs += 1;
      await operation;
      return {
        phase: "idle",
        branch: "main",
        remoteHead: "abc",
        conflictReason: null,
        message: null,
        updated: false,
      };
    },
  });

  const first = service.checkNow();
  const second = service.checkNow();
  release?.();

  assert.deepEqual(await first, await second);
  assert.equal(runs, 1);
});

test("queues a user-confirmed apply behind an in-progress background check", async () => {
  let checkRuns = 0;
  let applyRuns = 0;
  let releaseCheck: (() => void) | undefined;
  const checkOperation = new Promise<void>((resolve) => {
    releaseCheck = resolve;
  });
  const service = new GitAutoUpdateService({
    sourceRoot: "/repo",
    intervalMinutes: 10,
    checkRunner: async () => {
      checkRuns += 1;
      await checkOperation;
      return {
        phase: "available",
        branch: "main",
        remoteHead: "abc",
        conflictReason: null,
        message: "available",
        updated: false,
      };
    },
    applyRunner: async () => {
      applyRuns += 1;
      return {
        phase: "updated",
        branch: "main",
        remoteHead: "abc",
        conflictReason: null,
        message: "updated",
        updated: true,
      };
    },
  });

  const check = service.checkNow();
  const firstApply = service.applyUpdate();
  const secondApply = service.applyUpdate();

  assert.equal(applyRuns, 0);
  releaseCheck?.();

  assert.equal((await check).phase, "available");
  assert.equal((await firstApply).phase, "updated");
  assert.equal((await secondApply).phase, "updated");
  assert.equal(checkRuns, 1);
  assert.equal(applyRuns, 1);
});

test("returns a bounded generic error without exposing the source path", async () => {
  const sourceRoot = "/private/machine/path/that-does-not-exist";
  const service = new GitAutoUpdateService({
    sourceRoot,
    intervalMinutes: 10,
  });

  const status = await service.checkNow();

  assert.equal(status.phase, "error");
  assert.match(status.message ?? "", /Git 上游分支、网络或凭证配置/);
  assert.doesNotMatch(status.message ?? "", /private|machine|path/);
});

test("distinguishes a confirmed pull failure from a background check failure", async () => {
  const service = new GitAutoUpdateService({
    sourceRoot: "/repo",
    intervalMinutes: 10,
    applyRunner: async () => {
      throw new Error("sensitive machine details");
    },
  });

  const status = await service.applyUpdate();

  assert.equal(status.phase, "error");
  assert.match(status.message ?? "", /拉取远程版本失败/);
  assert.doesNotMatch(status.message ?? "", /sensitive|machine/);
});

test("starts an immediate check and an unref-ed 15-minute interval", async () => {
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  let scheduledDelay = 0;
  let unrefCalled = false;
  let cleared = false;
  const fakeTimer = {
    unref() {
      unrefCalled = true;
      return this;
    },
  } as unknown as NodeJS.Timeout;

  globalThis.setInterval = ((_callback: () => void, delay?: number) => {
    scheduledDelay = Number(delay ?? 0);
    return fakeTimer;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((timer: NodeJS.Timeout) => {
    assert.equal(timer, fakeTimer);
    cleared = true;
  }) as typeof clearInterval;

  let checks = 0;
  let applies = 0;
  try {
    const service = new GitAutoUpdateService({
      sourceRoot: "/repo",
      intervalMinutes: 15,
      checkRunner: async () => {
        checks += 1;
        return {
          phase: "idle",
          branch: "main",
          remoteHead: "abc",
          conflictReason: null,
          message: null,
          updated: false,
        };
      },
      applyRunner: async () => {
        applies += 1;
        throw new Error("the background timer must never apply an update");
      },
    });

    service.start();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(checks, 1);
    assert.equal(applies, 0);
    assert.equal(scheduledDelay, 15 * 60_000);
    assert.equal(unrefCalled, true);
    service.stop();
    assert.equal(cleared, true);
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});
