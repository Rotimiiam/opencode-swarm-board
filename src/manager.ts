import * as path from "node:path";
import * as os from "node:os";
import * as fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { BoardStore } from "./store.js";
import { detectSpannerCG, spannerCGBriefHint } from "./spannercg.js";
import { Board, BoardPost, BoardTask, Member, ModelRef, PostKind, SwarmBoardConfig, WorkspaceMode } from "./types.js";

const execFileAsync = promisify(execFile);

const COORDINATOR_WAKE_KINDS = new Set<PostKind>(["handoff", "question", "verdict", "done", "alert", "brief"]);
const FINISH_KINDS = new Set<PostKind>(["done", "verdict"]);
const WAKE_COOLDOWN_MS = 15_000;
const FRESH_WORKING_MS = 5 * 60 * 1000;
const DEFAULT_IDLE_RETIRE_MS = 10 * 60 * 1000;
const DEFAULT_WAITING_RETIRE_MS = 2 * 60 * 1000;
const MAX_TASK_LABEL_LEN = 120;

type WakeDecision = "wake" | "silent" | "disabled" | "non_actionable_kind" | "cooldown";

interface WakeContext {
  boardId: string;
  member: Member;
  post: BoardPost;
  now: number;
  wakeCoordinator: boolean;
}

interface ResolvedBoard {
  board: Board;
  member: Member;
}

type PromptPayload = Parameters<NonNullable<SessionClient["session"]["promptAsync"]>>[0];

/** Minimal subset of OpenCode's session client used by SwarmManager. */
export interface SessionClient {
  session: {
    create(input: {
      body?: {
        parentID?: string;
        title?: string;
        agent?: string;
        model?: { providerID: string; modelID: string };
      };
      query?: { directory?: string };
    }): Promise<{
      data?: { id: string };
      id?: string;
    }>;
    promptAsync?(input: {
      path: { id: string };
      body: { parts: Array<{ type: "text"; text: string }>; agent?: string; model?: ModelRef; system?: string };
      query?: { directory?: string };
    }): Promise<unknown>;
    prompt?(input: {
      path: { id: string };
      body: { parts: Array<{ type: "text"; text: string }>; agent?: string; model?: ModelRef; system?: string };
      query?: { directory?: string };
    }): Promise<unknown>;
    abort?(input: { path: { id: string }; query?: { directory?: string } }): Promise<unknown>;
  };
}

export interface SpawnWorkerInput {
  boardId: string;
  coordinatorSessionId: string;
  name: string;
  role: string;
  /** Optional explicit OpenCode agent name (defaults to role when role is not "worker"). */
  agent?: string;
  brief: string;
  workspaceMode?: WorkspaceMode;
  model?: ModelRef;
}

function clipLabel(raw: string): string {
  const label = raw.trim();
  if (label.length <= MAX_TASK_LABEL_LEN) return label;
  return label.slice(0, MAX_TASK_LABEL_LEN - 3).trimEnd() + "...";
}

function sameLabel(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function isOpenUnassignedTask(task: BoardTask, label: string): boolean {
  if (task.status !== "open") return false;
  if (task.assigneeName) return false;
  return sameLabel(task.label, label);
}

function taskLabelFor(input: SpawnWorkerInput): string {
  const firstLine = (input.brief || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  const rawLabel = firstLine || `${input.name} (${input.role})`;
  return clipLabel(rawLabel);
}

function isOpenOrAssignedTo(task: BoardTask, name: string): boolean {
  if (task.assigneeName !== name) return false;
  return task.status === "open" || task.status === "assigned";
}

function isIdleWorker(member: Member, now: number, maxIdleMs: number): boolean {
  if (member.name === "coordinator") return false;
  const state = String(member.state || "").toLowerCase();
  if (state !== "waiting" && state !== "working") return false;
  const limit = state === "waiting" ? Math.min(maxIdleMs, DEFAULT_WAITING_RETIRE_MS) : maxIdleMs;
  return now - (member.lastActiveAt || 0) > limit;
}

function isFreshWorking(member: Member, now: number): boolean {
  if (member.state !== "working") return false;
  if (member.lastActiveAt <= 0) return false;
  return now - member.lastActiveAt < FRESH_WORKING_MS;
}

function swarmBranchFromAbbrev(stdout: string): string | null {
  const branch = stdout.trim();
  if (!branch) return null;
  if (branch === "HEAD") return null;
  if (!branch.startsWith("swarm/")) return null;
  return branch;
}

function roleGuidanceLine(role: string): string {
  if (role === "reviewer" || role === "verifier") {
    return `After verifying work, call board_task(action="update", seq=<n>, status="done") so the board tracks completed tasks.`;
  }
  return `When your work is ready for verification, mention @reviewer with the task seq so they can close it via board_task.`;
}

function buildInitialPrompt(member: Member, post: BoardPost, workspaceDir: string): string {
  const spannerHint = spannerCGBriefHint(detectSpannerCG(workspaceDir));
  return [
    `You are swarm worker "${member.name}" (role: ${member.role}) on board ${member.boardId}.`,
    `Workspace: ${workspaceDir}`,
    `Use board_post / board_read / board_claim / board_task to coordinate with peers and the coordinator.`,
    `Post routine progress with kind="progress" (or notify=false) so you don't queue interruptions.`,
    roleGuidanceLine(member.role),
    ...(spannerHint ? [spannerHint] : []),
    `When finished or blocked, post a summary (kind="done" or kind="alert") mentioning @coordinator and stop (you will sleep at zero tokens until @mentioned again).`,
    ``,
    `Brief (#${post.boardSeq}):`,
    member.brief,
  ].join("\n");
}

function buildFollowupPrompt(post: BoardPost): string {
  return [
    `[Mote #${post.boardSeq} in ${post.channel} from @${post.authorName} (${post.kind})]`,
    post.body,
    ``,
    `Use board_read for earlier context and board_post to reply (use kind="progress" for silent updates).`,
  ].join("\n");
}

function memberModelRef(member: Member): ModelRef | undefined {
  if (!member.modelProvider || !member.modelId) return undefined;
  return { providerID: member.modelProvider, modelID: member.modelId };
}

function workerAgentName(role: string): string | undefined {
  if (!role) return undefined;
  const r = role.trim();
  if (r === "worker" || r === "coordinator") return undefined;
  // Agent ids are lowercase slugs. Human-readable role titles such as
  // "Codebase Investigator" are never agent names and would fail the child
  // session with AgentNotFoundError, so they fall back to the default agent.
  if (!/^[a-z][a-z0-9_-]{0,40}$/.test(r)) return undefined;
  return r;
}

function buildPromptPayload(member: Member, promptText: string, workspaceDir: string): PromptPayload {
  const model = memberModelRef(member);
  const agent = workerAgentName(member.role);
  return {
    path: { id: member.sessionId ?? "" },
    body: {
      parts: [{ type: "text" as const, text: promptText }],
      ...(agent ? { agent } : {}),
      ...(model ? { model } : {}),
    },
    query: { directory: workspaceDir },
  };
}

export class SwarmManager {
  private store: BoardStore;
  private client: SessionClient;
  private worktree: string;
  private config: SwarmBoardConfig;
  private activeBoardId: string | null = null;
  private lastWakeAt = new Map<string, number>();

  constructor(store: BoardStore, client: SessionClient, worktree: string, config: SwarmBoardConfig = {}) {
    this.store = store;
    this.client = client;
    this.worktree = worktree;
    this.config = config;
  }

  getActiveBoardId(): string | null {
    return this.activeBoardId;
  }

  ensureBoard(
    sessionId: string,
    title?: string,
    objective?: string,
    options?: { plan?: string; tasks?: string[] },
  ): { board: Board; member: Member; tasks: BoardTask[] } {
    const { board, member } = this.resolveOrCreateBoard(sessionId, title, objective, options?.plan);
    this.ensureTaskLabels(board.id, options?.tasks);
    return { board, member, tasks: this.store.listTasks(board.id) };
  }

  private resolveOrCreateBoard(sessionId: string, title?: string, objective?: string, plan?: string): ResolvedBoard {
    const resolved = this.store.resolveBoardForSession(sessionId);
    if (resolved) return this.refreshResolvedBoard(resolved, title, objective, plan);
    const board = this.store.getOrCreateBoard(sessionId, title, objective);
    this.activeBoardId = board.id;
    const member = this.store.getMemberByName(board.id, "coordinator")!;
    this.maybePostStartBrief(board, plan);
    return { board, member };
  }

  private refreshResolvedBoard(
    resolved: NonNullable<ReturnType<BoardStore["resolveBoardForSession"]>>,
    title?: string,
    objective?: string,
    plan?: string,
  ): ResolvedBoard {
    this.activeBoardId = resolved.board.id;
    if (!title && !objective) {
      return { board: resolved.board, member: resolved.member };
    }
    const board = this.store.getOrCreateBoard(resolved.board.coordinatorSessionId, title, objective);
    this.maybePostStartBrief(board, plan);
    return { board, member: resolved.member };
  }

  private ensureTaskLabels(boardId: string, tasks?: string[]): void {
    if (!tasks || tasks.length === 0) return;
    const existing = new Set(this.store.listTasks(boardId).map((t) => t.label.trim().toLowerCase()));
    for (const raw of tasks) {
      this.addTaskLabel(boardId, clipLabel(String(raw || "")), existing);
    }
  }

  private addTaskLabel(boardId: string, label: string, existing: Set<string>): void {
    if (!label) return;
    const key = label.toLowerCase();
    if (existing.has(key)) return;
    existing.add(key);
    this.store.createTask(boardId, label, null);
  }

  /** Post a visible `brief` the first time a board starts, so `swarm_start`
   *  never leaves an apparently-empty board (0 posts) behind. */
  private maybePostStartBrief(board: Board, plan?: string): void {
    try {
      const snap = this.store.getSnapshot(board.id, 1);
      if (snap && snap.posts.length > 0) return;
      const lines = [
        board.objective
          ? `Swarm started: ${board.title}. ${board.objective}`
          : `Swarm board "${board.title}" started. Coordinator ready — spawn workers with swarm_add.`,
      ];
      if (plan && plan.trim()) {
        lines.push("", "Plan:", plan.trim());
      }
      this.store.createPost({ boardId: board.id, authorName: "coordinator", kind: "brief", body: lines.join("\n") });
    } catch {
      // A start-brief is best-effort; never fail ensureBoard because of it.
    }
  }

  async spawnWorker(input: SpawnWorkerInput): Promise<{ member: Member; post: BoardPost; task: BoardTask }> {
    const workspaceMode: WorkspaceMode = input.workspaceMode ?? "inherit";
    const workspaceDir = await this.resolveWorkspaceDir(input, workspaceMode);
    const model = input.model ?? this.config.roleModels?.[input.role] ?? this.config.defaultModel;
    const childSessionId = await this.createWorkerSession(input, workspaceDir, model);

    const member = this.store.addMember({
      boardId: input.boardId,
      name: input.name,
      role: input.role,
      sessionId: childSessionId,
      modelProvider: model?.providerID ?? null,
      modelId: model?.modelID ?? null,
      workspaceDir,
      workspaceMode,
      brief: input.brief,
    });

    const post = this.store.createPost({
      boardId: input.boardId,
      authorName: "coordinator",
      kind: "brief",
      body: `@${input.name} (${input.role}): ${input.brief}`,
    });

    const task = this.linkTaskForBrief(input);
    await this.wakeMember(member, post, true);
    return { member, post, task };
  }

  private async resolveWorkspaceDir(input: SpawnWorkerInput, mode: WorkspaceMode): Promise<string> {
    if (mode === "share" || mode === "branch") {
      return this.createWorktree(input.boardId, input.name, mode);
    }
    return this.worktree;
  }

  private resolveAgentName(input: SpawnWorkerInput): string | undefined {
    // Guard the explicit agent too: a human-readable role title passed as `agent`
    // (e.g. "PR Reviewer (emberstage-studio)") is not an OpenCode agent id and would
    // fail the child session with AgentNotFoundError, so it falls back to the default.
    const explicit = input.agent?.trim();
    if (explicit) return workerAgentName(explicit);
    return workerAgentName(input.role);
  }

  private async createWorkerSession(
    input: SpawnWorkerInput,
    workspaceDir: string,
    model?: ModelRef,
  ): Promise<string> {
    const explicitAgent = this.resolveAgentName(input);
    const created = await this.client.session.create({
      body: {
        parentID: input.coordinatorSessionId,
        title: `swarm:${input.name} (${input.role})`,
        ...(explicitAgent ? { agent: explicitAgent } : {}),
        ...(model ? { model: { providerID: model.providerID, modelID: model.modelID } } : {}),
      },
      query: { directory: workspaceDir },
    });

    const childSessionId = created.data?.id ?? created.id;
    if (!childSessionId) {
      throw new Error(`Failed to create OpenCode session for worker "${input.name}".`);
    }
    return childSessionId;
  }

  private linkTaskForBrief(input: SpawnWorkerInput): BoardTask {
    const taskLabel = taskLabelFor(input);
    // Reuse an existing open unassigned task matching this worker's brief to avoid duplicates.
    const existingOpen = this.store.listTasks(input.boardId).find((t) => isOpenUnassignedTask(t, taskLabel));
    if (existingOpen) {
      return this.store.updateTask({
        boardId: input.boardId,
        seq: existingOpen.seq,
        status: "assigned",
        assigneeName: input.name,
        actorRole: "coordinator",
      });
    }
    return this.store.createTask(input.boardId, taskLabel, input.name);
  }

  async postAndNotify(input: {
    sessionId: string;
    body: string;
    kind?: PostKind;
    channel?: string;
    notify?: boolean;
  }): Promise<{ post: BoardPost; woken: string[]; skipped: string[] }> {
    const { board, member } = this.ensureBoard(input.sessionId);
    const post = this.createMemberPost(board.id, member, input);
    this.markPostingActivity(board.id, member, post);
    this.retireIfFinished(board.id, member, post);

    if (input.notify === false) {
      return { post, woken: [], skipped: ["notify_disabled"] };
    }

    const { woken, skipped } = await this.dispatchWakeTargets(board.id, member, post);
    return { post, woken, skipped };
  }

  private createMemberPost(
    boardId: string,
    member: Member,
    input: { body: string; kind?: PostKind; channel?: string },
  ): BoardPost {
    return this.store.createPost({
      boardId,
      authorName: member.name,
      body: input.body,
      kind: input.kind,
      channel: input.channel,
    });
  }

  private markPostingActivity(boardId: string, member: Member, post: BoardPost): void {
    if (member.state === "killed") return;
    this.store.updateMemberState(boardId, member.name, "working", {
      activity: `posted #${post.boardSeq} (${post.kind})`,
    });
  }

  private retireIfFinished(boardId: string, member: Member, post: BoardPost): void {
    if (member.role === "coordinator") return;
    if (!FINISH_KINDS.has(post.kind)) return;
    // A worker that posts done/verdict has finished: close its open tasks and retire it.
    const closed = this.store.closeTasksForAssignee(boardId, member.name, member.sessionId);
    const activity = closed.length > 0 ? `finished · closed ${closed.length} task(s)` : "finished";
    this.store.updateMemberState(boardId, member.name, "stopped", { activity });
  }

  private async dispatchWakeTargets(
    boardId: string,
    member: Member,
    post: BoardPost,
  ): Promise<{ woken: string[]; skipped: string[] }> {
    const woken: string[] = [];
    const skipped: string[] = [];
    const targets = this.resolveWakeTargets(boardId, post);
    const ctx: WakeContext = {
      boardId,
      member,
      post,
      now: Date.now(),
      wakeCoordinator: process.env.OPENCODE_SWARM_WAKE_COORDINATOR !== "0",
    };

    for (const target of targets) {
      const decision = this.decideWake(target, ctx);
      if (decision === "wake") {
        await this.wakeMember(target, post, false);
        woken.push(target.name);
        continue;
      }
      if (decision !== "silent") {
        skipped.push(`${target.name}:${decision}`);
      }
    }
    return { woken, skipped };
  }

  private decideWake(target: Member, ctx: WakeContext): WakeDecision {
    if (target.name === ctx.member.name) return "silent";
    if (target.state === "killed") return "silent";
    const gate = target.role === "coordinator" ? this.coordinatorGate(ctx) : null;
    if (gate) return gate;
    return this.cooldownGate(target, ctx) ?? "wake";
  }

  private coordinatorGate(ctx: WakeContext): WakeDecision | null {
    if (!ctx.wakeCoordinator) return "disabled";
    if (!COORDINATOR_WAKE_KINDS.has(ctx.post.kind)) return "non_actionable_kind";
    return null;
  }

  private cooldownGate(target: Member, ctx: WakeContext): WakeDecision | null {
    const lastWake = this.lastWakeAt.get(`${ctx.boardId}:${target.name}`) ?? 0;
    if (lastWake <= 0) return null;
    if (ctx.now - lastWake >= WAKE_COOLDOWN_MS) return null;
    if (ctx.post.kind === "alert") return null;
    return isFreshWorking(target, ctx.now) ? "cooldown" : null;
  }

  async killWorker(boardId: string, name: string): Promise<Member> {
    const member = this.requireKillableMember(boardId, name);
    await this.abortMemberSession(member);
    await this.maybeRemoveWorktree(member);

    this.store.updateMemberState(boardId, name, "killed", { activity: null });
    this.blockAssignedTasks(boardId, name);
    this.store.createPost({
      boardId,
      authorName: "coordinator",
      kind: "system",
      body: `Worker @${name} terminated.`,
    });
    return this.store.getMemberByName(boardId, name)!;
  }

  private requireKillableMember(boardId: string, name: string): Member {
    const member = this.store.getMemberByName(boardId, name);
    if (!member) throw new Error(`Worker "${name}" not found on board ${boardId}.`);
    if (member.name === "coordinator") throw new Error("Cannot kill the coordinator.");
    return member;
  }

  private async abortMemberSession(member: Member): Promise<void> {
    if (!member.sessionId) return;
    if (!this.client.session.abort) return;
    try {
      await this.client.session.abort({
        path: { id: member.sessionId },
        query: { directory: member.workspaceDir ?? this.worktree },
      });
    } catch {
      // Best-effort abort
    }
  }

  private async maybeRemoveWorktree(member: Member): Promise<void> {
    const dir = member.workspaceDir;
    if (!dir) return;
    if (!this.isIsolatedWorktree(member, dir)) return;
    await this.removeWorktree(dir);
  }

  private isIsolatedWorktree(member: Member, dir: string): boolean {
    if (member.workspaceMode !== "share" && member.workspaceMode !== "branch") return false;
    return dir !== this.worktree;
  }

  private blockAssignedTasks(boardId: string, name: string): void {
    const assigned = this.store.listTasks(boardId).filter((t) => isOpenOrAssignedTo(t, name));
    for (const t of assigned) {
      this.store.updateTask({
        boardId,
        seq: t.seq,
        status: "blocked",
        actorRole: "coordinator",
      });
    }
  }

  onSessionIdle(sessionId: string): void {
    const resolved = this.store.resolveBoardForSession(sessionId);
    if (!resolved || resolved.member.state === "killed") return;
    this.store.updateMemberState(resolved.board.id, resolved.member.name, "waiting", { activity: null });
  }

  onSessionError(sessionId: string, errorMessage: string): void {
    const resolved = this.store.resolveBoardForSession(sessionId);
    if (!resolved || resolved.member.state === "killed") return;
    this.store.updateMemberState(resolved.board.id, resolved.member.name, "stopped", {
      lastError: errorMessage,
      activity: null,
    });
    this.store.createPost({
      boardId: resolved.board.id,
      authorName: resolved.member.name,
      kind: "alert",
      body: `Session error: ${errorMessage}`,
    });
  }

  onToolActivity(sessionId: string, toolName: string): void {
    const resolved = this.store.resolveBoardForSession(sessionId);
    if (!resolved || resolved.member.state === "killed") return;
    this.store.updateMemberState(resolved.board.id, resolved.member.name, "working", {
      activity: `tool:${toolName}`,
    });
  }

  /** Retire non-coordinator members that have sat idle (waiting/stale working) beyond the idle window. */
  sweepIdleWorkers(maxIdleMs: number = DEFAULT_IDLE_RETIRE_MS): string[] {
    const now = Date.now();
    return this.listBoardsSafe().flatMap((board) => this.sweepBoard(board, now, maxIdleMs));
  }

  private listBoardsSafe(): Board[] {
    try {
      return this.store.listBoards();
    } catch {
      return [];
    }
  }

  private sweepBoard(board: Board, now: number, maxIdleMs: number): string[] {
    const retired: string[] = [];
    for (const member of this.store.listMembers(board.id)) {
      if (!isIdleWorker(member, now, maxIdleMs)) continue;
      this.store.updateMemberState(board.id, member.name, "stopped", { activity: null });
      retired.push(member.name);
    }
    return retired;
  }

  private resolveWakeTargets(boardId: string, post: BoardPost): Member[] {
    const all = this.store.listMembers(boardId);
    if (post.isAll) {
      return all.filter((m) => m.name !== "coordinator" && m.state !== "killed");
    }
    const mentioned = new Set(post.mentions);
    return all.filter((m) => mentioned.has(m.name) && m.state !== "killed");
  }

  private async wakeMember(member: Member, post: BoardPost, isInitial: boolean): Promise<void> {
    const sessionId = member.sessionId;
    if (!sessionId) return;
    this.lastWakeAt.set(`${member.boardId}:${member.name}`, Date.now());
    this.store.updateMemberState(member.boardId, member.name, "working", {
      activity: isInitial ? "starting brief" : `reading #${post.boardSeq}`,
    });

    const workspaceDir = member.workspaceDir ?? this.worktree;
    const promptText = isInitial
      ? buildInitialPrompt(member, post, workspaceDir)
      : buildFollowupPrompt(post);
    const payload = buildPromptPayload(member, promptText, workspaceDir);
    await this.sendPrompt(sessionId, payload);
  }

  private async sendPrompt(sessionId: string, payload: PromptPayload): Promise<void> {
    const session = this.client.session;
    if (session.promptAsync) {
      await session.promptAsync(payload);
      return;
    }
    if (!session.prompt) return;
    // Fire-and-forget fallback if promptAsync is unavailable
    void session.prompt(payload).catch((err) => {
      this.onSessionError(sessionId, String(err));
    });
  }

  private async getGitRoot(dir: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync("git", ["-C", dir, "rev-parse", "--show-toplevel"]);
      const root = stdout.trim();
      return root ? path.resolve(root) : null;
    } catch {
      return null;
    }
  }

  private async branchExists(repoRoot: string, branch: string): Promise<boolean> {
    try {
      await execFileAsync("git", ["-C", repoRoot, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
      return true;
    } catch {
      return false;
    }
  }

  private async requireGitRoot(mode: "share" | "branch"): Promise<string> {
    const repoRoot = await this.getGitRoot(this.worktree);
    if (!repoRoot) {
      throw new Error(
        `Cannot create git worktree for workspace="${mode}" because "${this.worktree}" is not a git repository. Use workspace="inherit" or run inside a git repo.`,
      );
    }
    return repoRoot;
  }

  private async nextAvailableBranch(repoRoot: string, baseBranch: string): Promise<string> {
    let branch = baseBranch;
    for (let n = 2; n <= 50 && (await this.branchExists(repoRoot, branch)); n++) {
      branch = `${baseBranch}-${n}`;
    }
    return branch;
  }

  private async createWorktree(boardId: string, workerName: string, mode: "share" | "branch"): Promise<string> {
    const repoRoot = await this.requireGitRoot(mode);
    const base = path.join(os.tmpdir(), "opencode-swarm-worktrees", boardId, workerName);
    fs.mkdirSync(path.dirname(base), { recursive: true });
    await this.pruneWorktrees(repoRoot);
    if (fs.existsSync(base)) {
      await this.removeWorktree(base);
    }

    if (mode === "share") {
      await execFileAsync("git", ["-C", repoRoot, "worktree", "add", "--detach", base, "HEAD"]);
      return base;
    }

    const branch = await this.nextAvailableBranch(repoRoot, `swarm/${boardId}/${workerName}`);
    await execFileAsync("git", ["-C", repoRoot, "worktree", "add", "-b", branch, base, "HEAD"]);
    return base;
  }

  private async detectCheckedOutSwarmBranch(dir: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"]);
      return swarmBranchFromAbbrev(stdout);
    } catch {
      // directory may already be gone or detached
      return null;
    }
  }

  private async pruneWorktrees(repoRoot: string): Promise<void> {
    try {
      await execFileAsync("git", ["-C", repoRoot, "worktree", "prune"]);
    } catch {
      // best-effort prune
    }
  }

  private async deleteMergedBranch(repoRoot: string, branch: string): Promise<void> {
    // Only delete if cleanly merged (-d, never -D) so unmerged worker commits are preserved.
    try {
      await execFileAsync("git", ["-C", repoRoot, "branch", "-d", branch]);
    } catch {
      // branch has unmerged commits; keep it intentionally
    }
  }

  private async removeWorktree(dir: string): Promise<void> {
    const repoRoot = (await this.getGitRoot(this.worktree)) ?? this.worktree;
    const checkedOutBranch = await this.detectCheckedOutSwarmBranch(dir);
    try {
      await execFileAsync("git", ["-C", repoRoot, "worktree", "remove", "--force", dir]);
    } catch {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    await this.pruneWorktrees(repoRoot);
    if (checkedOutBranch) {
      await this.deleteMergedBranch(repoRoot, checkedOutBranch);
    }
  }
}
