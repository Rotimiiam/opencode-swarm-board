import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { parseMentions, redactSecrets, validateMemberName, matchGlob } from "../src/parser.js";
import { BoardStore, resolveCanonicalRepoRoot } from "../src/store.js";
import { HttpBoardServer } from "../src/http.js";
import { SessionClient, SwarmManager } from "../src/manager.js";
import { detectSpannerCG } from "../src/spannercg.js";

test("parser: fence-aware mentions and channels", () => {
  const body = [
    "Hey @alice and @bob, check #backend.",
    "```ts",
    "// @ignored and @all and #fake",
    "```",
    "Also ignore `@inline` but ping @all.",
  ].join("\n");

  const parsed = parseMentions(body);
  assert.deepEqual(parsed.mentions, ["alice", "bob"]);
  assert.deepEqual(parsed.channelMentions, ["#backend"]);
  assert.equal(parsed.isAll, true);
});

test("parser: secret redaction", () => {
  const raw = "key=sk-1234567890abcdefghijklmnop token=ghp_1234567890abcdefghij1234";
  const clean = redactSecrets(raw);
  assert.ok(!clean.includes("sk-1234"));
  assert.ok(!clean.includes("ghp_1234"));
  assert.ok(clean.includes("[REDACTED_API_KEY]"));
  assert.ok(clean.includes("[REDACTED_GH_TOKEN]"));
});

test("parser: member name validation and glob matching", () => {
  assert.equal(validateMemberName("worker-1").ok, true);
  assert.equal(validateMemberName("coordinator").ok, false);
  assert.equal(validateMemberName("all").ok, false);
  assert.equal(validateMemberName("BadName").ok, false);

  assert.equal(matchGlob("src/auth/**", "src/auth/login.ts"), true);
  assert.equal(matchGlob("src/auth/**", "src/ui/button.ts"), false);
  assert.equal(matchGlob("*.md", "README.md"), true);
});

test("store: board, posts, claims, and verifier gate", () => {
  const store = new BoardStore(":memory:");
  try {
    const board = store.getOrCreateBoard("ses_coord", "Test Swarm", "Ship feature");
    const w1 = store.addMember({ boardId: board.id, name: "alice", role: "worker", sessionId: "ses_a" });
    const v1 = store.addMember({ boardId: board.id, name: "check", role: "verifier", sessionId: "ses_v" });
    assert.equal(w1.state, "waiting");
    assert.equal(v1.role, "verifier");

    const p1 = store.createPost({ boardId: board.id, authorName: "coordinator", body: "@alice please build auth" });
    assert.equal(p1.boardSeq, 1);
    assert.deepEqual(p1.mentions, ["alice"]);

    const task = store.createTask(board.id, "Implement auth", "alice");
    assert.equal(task.status, "assigned");

    assert.throws(() => {
      store.updateTask({ boardId: board.id, seq: task.seq, status: "done", actorRole: "worker" });
    }, /Verifier gate/);

    const closed = store.updateTask({
      boardId: board.id,
      seq: task.seq,
      status: "done",
      actorRole: "verifier",
      actorSessionId: "ses_v",
    });
    assert.equal(closed.status, "done");
    assert.equal(closed.verdictSessionId, "ses_v");

    store.claimGlob(board.id, "src/auth/**", "alice", "ses_a");
    assert.equal(store.findClaimConflicts(board.id, "src/auth/jwt.ts", "bob").length, 1);
    assert.equal(store.findClaimConflicts(board.id, "src/auth/jwt.ts", "alice").length, 0);
  } finally {
    store.close();
  }
});

test("manager: spawn worker, @mention wakeup, and kill", async () => {
  const store = new BoardStore(":memory:");
  const prompts: Array<{ id: string; text: string }> = [];
  const aborted: string[] = [];
  let seq = 1;

  const mockClient: SessionClient = {
    session: {
      async create() {
        return { data: { id: `ses_worker_${seq++}` } };
      },
      async promptAsync(input) {
        prompts.push({ id: input.path.id, text: input.body.parts[0].text });
      },
      async abort(input) {
        aborted.push(input.path.id);
      },
    },
  };

  try {
    const mgr = new SwarmManager(store, mockClient, "/tmp");
    const { board } = mgr.ensureBoard("ses_coord", "Demo");
    const { member } = await mgr.spawnWorker({
      boardId: board.id,
      coordinatorSessionId: "ses_coord",
      name: "alice",
      role: "worker",
      brief: "Build the parser",
    });
    assert.equal(member.sessionId, "ses_worker_1");
    assert.equal(prompts.length, 1);

    mgr.onSessionIdle("ses_worker_1");
    assert.equal(store.getMemberByName(board.id, "alice")?.state, "waiting");

    const { woken } = await mgr.postAndNotify({
      sessionId: "ses_coord",
      body: "@alice also add tests",
      kind: "handoff",
    });
    assert.deepEqual(woken, ["alice"]);
    assert.equal(prompts.length, 2);

    await mgr.killWorker(board.id, "alice");
    assert.deepEqual(aborted, ["ses_worker_1"]);
    assert.equal(store.getMemberByName(board.id, "alice")?.state, "killed");
  } finally {
    store.close();
  }
});

test("store: non-string worktree (V2 ctx object) does not crash", () => {
  const store = new BoardStore({ directory: "/tmp/swarm-board-test-wt" } as any);
  try {
    assert.ok(store.getLatestBoard() === null);
  } finally {
    store.close();
  }
  const store2 = new BoardStore(undefined as any);
  try {
    assert.ok(store2.getLatestBoard() === null);
  } finally {
    store2.close();
  }
});

test("http: token auth and snapshot endpoint", async () => {
  const store = new BoardStore(":memory:");
  const board = store.getOrCreateBoard("ses_coord", "HTTP Test");
  const server = new HttpBoardServer(store, () => board.id);
  try {
    const authedUrl = await server.start(0);
    const baseUrl = server.getBaseUrl();

    const unauth = await fetch(`${baseUrl}/api/snapshot`);
    assert.equal(unauth.status, 401);

    const exchange = await fetch(authedUrl, { redirect: "manual" });
    assert.equal(exchange.status, 302);
    const cookie = exchange.headers.get("set-cookie");
    assert.ok(cookie && cookie.includes("HttpOnly"));

    const snapRes = await fetch(`${baseUrl}/api/snapshot`, {
      headers: { Cookie: cookie.split(";")[0] },
    });
    assert.equal(snapRes.status, 200);
    const snap = (await snapRes.json()) as any;
    assert.equal(snap.board.title, "HTTP Test");

    // GUI discovery endpoint: no auth required (loopback bind only)
    const guiInfoRes = await fetch(`${baseUrl}/api/gui-info`);
    assert.equal(guiInfoRes.status, 200);
    const guiInfo = (await guiInfoRes.json()) as any;
    assert.equal(guiInfo.ok, true);
    assert.equal(guiInfo.board.title, "HTTP Test");
    assert.ok(guiInfo.url.includes("token="));

    // Embedded (sidebar) access: ?embedded=1 exchanges for auth cookie
    const embeddedRes = await fetch(`${baseUrl}/?embedded=1`, { redirect: "manual" });
    assert.equal(embeddedRes.status, 302);
    const embeddedCookie = embeddedRes.headers.get("set-cookie");
    assert.ok(embeddedCookie && embeddedCookie.includes("HttpOnly"));
  } finally {
    await server.stop();
    store.close();
  }
});

test("manager: forwards OpenCode agent name for role and explicit override", async () => {
  const store = new BoardStore(":memory:");
  const createdBodies: Array<{ title?: string; agent?: string }> = [];
  const promptAgents: Array<string | undefined> = [];
  let seq = 1;

  const mockClient: SessionClient = {
    session: {
      async create(input) {
        createdBodies.push({ title: input.body?.title, agent: input.body?.agent });
        return { data: { id: `ses_agent_${seq++}` } };
      },
      async promptAsync(input) {
        promptAgents.push(input.body.agent);
      },
    },
  };

  try {
    const mgr = new SwarmManager(store, mockClient, "/tmp");
    const { board } = mgr.ensureBoard("ses_coord", "Agents Demo");

    // Non-worker role defaults agent to role.
    await mgr.spawnWorker({
      boardId: board.id,
      coordinatorSessionId: "ses_coord",
      name: "fix1",
      role: "fixer",
      brief: "Fix the bug",
    });
    // Explicit agent override wins over role.
    await mgr.spawnWorker({
      boardId: board.id,
      coordinatorSessionId: "ses_coord",
      name: "scout1",
      role: "worker",
      agent: "explore",
      brief: "Explore the codebase",
    });
    // Plain worker without override omits agent.
    await mgr.spawnWorker({
      boardId: board.id,
      coordinatorSessionId: "ses_coord",
      name: "gen1",
      role: "worker",
      brief: "General task",
    });
    // A role TITLE passed as the explicit agent is not an agent id -> omit it.
    await mgr.spawnWorker({
      boardId: board.id,
      coordinatorSessionId: "ses_coord",
      name: "pr-studio",
      role: "PR Reviewer (emberstage-studio)",
      agent: "PR Reviewer (emberstage-studio)",
      brief: "Review the open PRs",
    });

    assert.equal(createdBodies[0].agent, "fixer");
    assert.equal(createdBodies[1].agent, "explore");
    assert.equal(createdBodies[2].agent, undefined);
    assert.equal(createdBodies[3].agent, undefined, "role title as explicit agent falls back to the default agent");
    assert.equal(promptAgents[0], "fixer");
    assert.equal(promptAgents[1], undefined);
    assert.equal(promptAgents[2], undefined);
  } finally {
    store.close();
  }
});

test("manager: ensureBoard posts a start brief exactly once", () => {
  const store = new BoardStore(":memory:");
  const mockClient: SessionClient = {
    session: {
      async create() {
        return { data: { id: "ses_unused" } };
      },
      async promptAsync() {},
    },
  };
  try {
    const mgr = new SwarmManager(store, mockClient, "/tmp");
    const { board } = mgr.ensureBoard("ses_coord", "Start Demo", "Ship the thing");
    let snap = store.getSnapshot(board.id, 10);
    assert.equal(snap?.posts.length, 1);
    assert.equal(snap?.posts[0].kind, "brief");
    assert.match(snap?.posts[0].body ?? "", /Ship the thing/);

    // Re-ensuring with an objective must not spam another brief.
    mgr.ensureBoard("ses_coord", "Start Demo", "Ship the thing");
    snap = store.getSnapshot(board.id, 10);
    assert.equal(snap?.posts.length, 1);
  } finally {
    store.close();
  }
});

test("manager: spawnWorker creates an assigned task and killWorker marks it blocked", async () => {
  const store = new BoardStore(":memory:");
  let seq = 1;
  const mockClient: SessionClient = {
    session: {
      async create() {
        return { data: { id: `ses_w_${seq++}` } };
      },
      async promptAsync() {},
    },
  };
  try {
    const mgr = new SwarmManager(store, mockClient, "/tmp");
    const { board } = mgr.ensureBoard("ses_coord", "Tasks Demo", "Build board");
    const { task } = await mgr.spawnWorker({
      boardId: board.id,
      coordinatorSessionId: "ses_coord",
      name: "alpha",
      role: "fixer",
      brief: "Fix the broken task counter\nAdditional details on line two.",
    });

    assert.equal(task.seq, 1);
    assert.equal(task.label, "Fix the broken task counter");
    assert.equal(task.assigneeName, "alpha");
    assert.equal(task.status, "assigned");

    let snap = store.getSnapshot(board.id, 10);
    assert.equal(snap?.tasks.length, 1);

    await mgr.killWorker(board.id, "alpha");
    snap = store.getSnapshot(board.id, 10);
    assert.equal(snap?.tasks[0].status, "blocked");
  } finally {
    store.close();
  }
});

test("manager: ensureBoard records plan/tasks and spawnWorker links matching open task", async () => {
  const store = new BoardStore(":memory:");
  const mockClient: SessionClient = {
    session: {
      async create() {
        return { data: { id: "ses_linked" } };
      },
      async promptAsync() {},
    },
  };
  try {
    const mgr = new SwarmManager(store, mockClient, "/tmp");
    const { board, tasks } = mgr.ensureBoard("ses_coord", "Plan Test", "Ship feature", {
      plan: "1. Build API\n2. Verify",
      tasks: ["Build API", "Verify API", "Build API"],
    });
    assert.equal(tasks.length, 2, "duplicate task label deduplicated");
    assert.equal(tasks[0].status, "open");
    assert.match(store.getSnapshot(board.id, 5)?.posts[0].body ?? "", /Plan:\n1\. Build API/);

    const { task } = await mgr.spawnWorker({
      boardId: board.id,
      coordinatorSessionId: "ses_coord",
      name: "builder",
      role: "fixer",
      brief: "Build API\nExpose /api/health endpoint.",
    });
    assert.equal(task.seq, tasks[0].seq, "reused existing open task instead of duplicating");
    assert.equal(task.assigneeName, "builder");
    assert.equal(task.status, "assigned");
    assert.equal(store.listTasks(board.id).length, 2);
  } finally {
    store.close();
  }
});

test("manager: smart wake policy avoids flooding coordinator and respects notify=false and cooldown", async () => {
  const store = new BoardStore(":memory:");
  const prompts: Array<{ id: string; text: string }> = [];
  let seq = 1;
  const mockClient: SessionClient = {
    session: {
      async create() {
        return { data: { id: `ses_w_${seq++}` } };
      },
      async promptAsync(input) {
        prompts.push({ id: input.path.id, text: input.body.parts[0].text });
      },
    },
  };
  try {
    const mgr = new SwarmManager(store, mockClient, "/tmp");
    const { board } = mgr.ensureBoard("ses_coord", "Wake Test");
    await mgr.spawnWorker({
      boardId: board.id,
      coordinatorSessionId: "ses_coord",
      name: "w1",
      role: "fixer",
      brief: "Work on task",
    });
    const w1 = store.getMemberByName(board.id, "w1")!;
    const afterSpawn = prompts.length;

    // Routine progress mentioning @coordinator must NOT queue a wake.
    const r1 = await mgr.postAndNotify({
      sessionId: w1.sessionId!,
      kind: "progress",
      body: "@coordinator still working on step 1",
    });
    assert.deepEqual(r1.woken, []);
    assert.ok(r1.skipped.includes("coordinator:non_actionable_kind"));
    assert.equal(prompts.length, afterSpawn);

    // notify=false suppresses all wakeups.
    const r2 = await mgr.postAndNotify({
      sessionId: w1.sessionId!,
      kind: "done",
      body: "@coordinator quiet completion",
      notify: false,
    });
    assert.deepEqual(r2.woken, []);
    assert.deepEqual(r2.skipped, ["notify_disabled"]);
    assert.equal(prompts.length, afterSpawn);

    // Actionable done DOES wake coordinator.
    const r3 = await mgr.postAndNotify({
      sessionId: w1.sessionId!,
      kind: "done",
      body: "@coordinator finished task",
    });
    assert.deepEqual(r3.woken, ["coordinator"]);
    assert.equal(prompts.length, afterSpawn + 1);

    // Immediate second non-alert wake hits cooldown while coordinator is fresh-working.
    const r4 = await mgr.postAndNotify({
      sessionId: w1.sessionId!,
      kind: "handoff",
      body: "@coordinator extra handoff",
    });
    assert.deepEqual(r4.woken, []);
    assert.ok(r4.skipped.includes("coordinator:cooldown"));
    assert.equal(prompts.length, afterSpawn + 1);

    // Alert bypasses cooldown.
    const r5 = await mgr.postAndNotify({
      sessionId: w1.sessionId!,
      kind: "alert",
      body: "@coordinator urgent failure",
    });
    assert.deepEqual(r5.woken, ["coordinator"]);
    assert.equal(prompts.length, afterSpawn + 2);
  } finally {
    store.close();
  }
});

test("worktree: canonical repo root, share/branch isolation, cleanup, and non-git error", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-wt-test-"));
  const repoDir = path.join(tmpRoot, "repo");
  const nonGitDir = path.join(tmpRoot, "nongit");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });

  const mockClient: SessionClient = {
    session: {
      async create() {
        return { data: { id: "ses_wt_" + Math.random().toString(36).slice(2, 8) } };
      },
      async promptAsync() {},
    },
  };

  try {
    // Non-git dir rejects branch/share explicitly instead of crashing cryptically.
    const nonGitStore = new BoardStore(":memory:");
    try {
      const nonGitMgr = new SwarmManager(nonGitStore, mockClient, nonGitDir);
      const { board } = nonGitMgr.ensureBoard("ses_ng", "NonGit");
      await assert.rejects(
        () =>
          nonGitMgr.spawnWorker({
            boardId: board.id,
            coordinatorSessionId: "ses_ng",
            name: "w1",
            role: "fixer",
            brief: "Try worktree",
            workspaceMode: "branch",
          }),
        /not a git repository/,
      );
    } finally {
      nonGitStore.close();
    }

    // Init real git repo.
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    const dataDir = path.join(tmpRoot, "data");
    const storeMain = new BoardStore(repoDir, dataDir);
    try {
      const mgr = new SwarmManager(storeMain, mockClient, repoDir);
      const { board } = mgr.ensureBoard("ses_git", "Git Swarm");

      // share creates a detached linked worktree that resolves to the SAME board.db hash.
      const { member: shared } = await mgr.spawnWorker({
        boardId: board.id,
        coordinatorSessionId: "ses_git",
        name: "s1",
        role: "explorer",
        brief: "Read repo",
        workspaceMode: "share",
      });
      assert.ok(shared.workspaceDir && fs.existsSync(shared.workspaceDir));
      assert.equal(
        resolveCanonicalRepoRoot(shared.workspaceDir),
        resolveCanonicalRepoRoot(repoDir),
        "linked worktree maps to main repo canonical root",
      );
      const storeFromWt = new BoardStore(shared.workspaceDir, dataDir);
      try {
        assert.equal(storeFromWt.dbPath, storeMain.dbPath, "worktree opens exact same board.db");
      } finally {
        storeFromWt.close();
      }
      await mgr.killWorker(board.id, "s1");
      assert.ok(!fs.existsSync(shared.workspaceDir), "share worktree cleaned up");

      // branch creates an isolated branch worktree and tolerates re-creation cleanly.
      const { member: b1 } = await mgr.spawnWorker({
        boardId: board.id,
        coordinatorSessionId: "ses_git",
        name: "b1",
        role: "fixer",
        brief: "Edit on branch",
        workspaceMode: "branch",
      });
      assert.ok(b1.workspaceDir && fs.existsSync(b1.workspaceDir));
      const branchName = execFileSync("git", ["-C", b1.workspaceDir, "rev-parse", "--abbrev-ref", "HEAD"], {
        encoding: "utf8",
      }).trim();
      assert.match(branchName, /^swarm\//);
      await mgr.killWorker(board.id, "b1");
      assert.ok(!fs.existsSync(b1.workspaceDir), "branch worktree cleaned up");
    } finally {
      storeMain.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("http: /api/health and cross-store resolveRuntime via sessionID", async () => {
  const storeA = new BoardStore(":memory:");
  const storeB = new BoardStore(":memory:");
  const boardB = storeB.getOrCreateBoard("ses_b", "Remote Board");
  const server = new HttpBoardServer(
    storeA,
    () => null,
    (opts) => {
      if (opts?.sessionID === "ses_b") {
        return { store: storeB, activeBoardId: boardB.id };
      }
      return { store: storeA, activeBoardId: null };
    },
  );
  try {
    await server.start(0);
    const base = server.getBaseUrl();
    const health = await fetch(`${base}/api/health`).then((r) => r.json() as Promise<any>);
    assert.equal(health.ok, true);
    const guiInfo = await fetch(`${base}/api/gui-info?sessionID=ses_b`).then((r) => r.json() as Promise<any>);
    assert.equal(guiInfo.board.title, "Remote Board");
  } finally {
    await server.stop();
    storeA.close();
    storeB.close();
  }
});

test("spannercg: detects repoId without throwing when unconfigured", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-scg-"));
  try {
    fs.writeFileSync(path.join(tmp, "spannercg.json"), JSON.stringify({ repoId: "demo-repo" }));
    const status = detectSpannerCG(tmp);
    assert.equal(status.repoId, "demo-repo");
    assert.ok(status.repoConfigPath?.endsWith("spannercg.json"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("store: getSnapshot returns newest posts within byte cap and exact postCount", () => {
  const store = new BoardStore(":memory:");
  try {
    const board = store.getOrCreateBoard("ses_big", "Large Board");
    const bigBody = "x".repeat(4000);
    for (let i = 1; i <= 20; i++) {
      store.createPost({
        boardId: board.id,
        authorName: "coordinator",
        kind: "progress",
        body: `post-${i} ${bigBody}`,
      });
    }
    const snap = store.getSnapshot(board.id, 50);
    assert.ok(snap);
    assert.equal(snap.postCount, 20, "exact total post count preserved");
    assert.ok(snap.posts.length < 20, "byte cap trimmed oldest posts");
    assert.equal(snap.posts[snap.posts.length - 1].boardSeq, 20, "newest post always included");
    assert.ok(snap.posts[0].boardSeq < snap.posts[snap.posts.length - 1].boardSeq, "ordered ascending");
  } finally {
    store.close();
  }
});

test("manager: posting done closes the worker's tasks and retires it", async () => {
  const store = new BoardStore(":memory:");
  let seq = 1;
  const mockClient: SessionClient = {
    session: {
      async create() {
        return { data: { id: `ses_w_${seq++}` } };
      },
      async promptAsync() {},
    },
  };
  try {
    const mgr = new SwarmManager(store, mockClient, "/tmp");
    const { board } = mgr.ensureBoard("ses_coord", "Retire Demo", "Ship it");
    const { member, task } = await mgr.spawnWorker({
      boardId: board.id,
      coordinatorSessionId: "ses_coord",
      name: "alpha",
      role: "fixer",
      brief: "Finish the thing",
    });
    assert.equal(task.status, "assigned");

    const res = await mgr.postAndNotify({
      sessionId: member.sessionId!,
      kind: "done",
      body: "@coordinator finished the thing",
    });
    assert.ok(res.woken.includes("coordinator"));
    assert.equal(store.getTask(board.id, task.seq)!.status, "done");
    assert.equal(store.getMemberByName(board.id, "alpha")!.state, "stopped");
  } finally {
    store.close();
  }
});

test("manager: sweepIdleWorkers retires idle workers after the window (never the coordinator)", async () => {
  const store = new BoardStore(":memory:");
  let seq = 1;
  const mockClient: SessionClient = {
    session: {
      async create() {
        return { data: { id: `ses_w_${seq++}` } };
      },
      async promptAsync() {},
    },
  };
  try {
    const mgr = new SwarmManager(store, mockClient, "/tmp");
    const { board } = mgr.ensureBoard("ses_coord", "Sweep Demo", "Ship it");
    const { member } = await mgr.spawnWorker({
      boardId: board.id,
      coordinatorSessionId: "ses_coord",
      name: "beta",
      role: "fixer",
      brief: "Do the work",
    });
    mgr.onSessionIdle(member.sessionId!);
    assert.equal(store.getMemberByName(board.id, "beta")!.state, "waiting");

    await new Promise((r) => setTimeout(r, 25));
    const retired = mgr.sweepIdleWorkers(10);
    assert.ok(retired.includes("beta"), "idle worker retired");
    assert.equal(store.getMemberByName(board.id, "beta")!.state, "stopped");

    // Coordinator is never swept even when idle past the window.
    mgr.onSessionIdle("ses_coord");
    await new Promise((r) => setTimeout(r, 15));
    const retired2 = mgr.sweepIdleWorkers(5);
    assert.ok(!retired2.includes("coordinator"));
    assert.equal(store.getMemberByName(board.id, "coordinator")!.state, "waiting");
  } finally {
    store.close();
  }
});

test("manager: sweepIdleWorkers retires waiting workers after 2m while keeping working workers until 10m", async () => {
  const store = new BoardStore(":memory:");
  let seq = 1;
  const mockClient: SessionClient = {
    session: {
      async create() {
        return { data: { id: `ses_wt_${seq++}` } };
      },
      async promptAsync() {},
    },
  };
  try {
    const mgr = new SwarmManager(store, mockClient, "/tmp");
    const { board } = mgr.ensureBoard("ses_coord", "Waiting Sweep", "Test shorter waiting TTL");
    const { member: wWait } = await mgr.spawnWorker({
      boardId: board.id,
      coordinatorSessionId: "ses_coord",
      name: "idle-one",
      role: "fixer",
      brief: "Finish quickly",
    });
    const { member: wWork } = await mgr.spawnWorker({
      boardId: board.id,
      coordinatorSessionId: "ses_coord",
      name: "busy-one",
      role: "fixer",
      brief: "Run long CI",
    });
    mgr.onSessionIdle(wWait.sessionId!);
    const threeMinAgo = Date.now() - 3 * 60 * 1000;
    (store as any).db.prepare("UPDATE members SET last_active_at = ? WHERE board_id = ? AND name IN (?, ?)").run(threeMinAgo, board.id, "idle-one", "busy-one");
    const retired = mgr.sweepIdleWorkers();
    assert.ok(retired.includes("idle-one"), "waiting worker retired after 2m");
    assert.ok(!retired.includes("busy-one"), "working worker kept until 10m");
  } finally {
    store.close();
  }
});
