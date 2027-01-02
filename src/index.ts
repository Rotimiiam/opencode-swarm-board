import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { BoardStore } from "./store.js";
import { HttpBoardServer, HttpResolveResult } from "./http.js";
import { SessionClient, SwarmManager } from "./manager.js";
import { detectSpannerCG } from "./spannercg.js";
import { SwarmBoardConfig } from "./types.js";

export * from "./types.js";
export * from "./parser.js";
export * from "./store.js";
export * from "./http.js";
export * from "./manager.js";
export * from "./spannercg.js";

interface PluginInputLike {
  client: SessionClient;
  directory: string;
  worktree: string;
}

interface ToolContextLike {
  sessionID: string;
  agent: string;
  directory: string;
  worktree: string;
}

export async function swarmBoardPlugin(input: PluginInputLike, options?: SwarmBoardConfig) {
  const config: SwarmBoardConfig = options ?? {};
  const worktree = input.worktree || input.directory;
  const store = new BoardStore(worktree, config.dataDir);
  const manager = new SwarmManager(store, input.client, worktree, config);
  publishSharedRuntime(store, manager);

  let boardUrl: string | null = null;
  let holdsHttp = false;
  if (config.httpEnabled !== false) {
    boardUrl = await acquireSharedHttpServer(config.httpPort ?? 6199, store, manager);
    holdsHttp = boardUrl !== null;
  }

  let holdsRpc = false;
  try {
    holdsRpc = await acquireSharedRpc((input as any)?.rpc);
  } catch {
    // RPC registration is optional; GUI falls back to HTTP gui-info.
  }

  return {
    tool: {
      swarm_start: {
        description: "Initialize or update the swarm board for the current session (optionally recording a plan and task list).",
        args: {
          title: z.string().min(1).max(120).optional().describe("Short title for the swarm"),
          objective: z.string().max(4000).optional().describe("High-level goal of the swarm"),
          plan: z.string().max(8000).optional().describe("Concise execution plan posted with the opening brief"),
          tasks: z.array(z.string().min(1).max(200)).max(40).optional().describe("Initial tasks to create on the board"),
        },
        async execute(
          args: { title?: string; objective?: string; plan?: string; tasks?: string[] },
          ctx: ToolContextLike,
        ) {
          const { board, tasks } = manager.ensureBoard(ctx.sessionID, args.title, args.objective, {
            plan: args.plan,
            tasks: args.tasks,
          });
          return JSON.stringify(
            {
              boardId: board.id,
              title: board.title,
              objective: board.objective,
              tasks: tasks.map((t) => ({ seq: t.seq, label: t.label, assignee: t.assigneeName, status: t.status })),
              spannercg: detectSpannerCG(worktree),
              url: boardUrl ?? sharedBoardUrl,
            },
            null,
            2,
          );
        },
      },

      swarm_add: {
        description:
          "Spawn a persistent swarm worker session with a roster name, role, and brief. Workers sleep at zero tokens when idle and wake automatically on @name or @all board mentions.",
        args: {
          name: z.string().describe("Lowercase roster name (1-24 chars: a-z, 0-9, -, _)"),
          role: z.string().default("worker").describe("Worker role / OpenCode agent name (e.g. fixer, explorer, explore, designer, oracle, librarian, reviewer, verifier, worker)"),
          agent: z.string().optional().describe("Optional explicit OpenCode agent name to run as (defaults to role when role is not 'worker')"),
          brief: z.string().min(1).describe("Assignment: what the worker owns and what done looks like"),
          workspace: z
            .enum(["inherit", "share", "branch"])
            .optional()
            .describe("Workspace mode: inherit (default), share/branch (isolated git worktree)"),
          providerID: z.string().optional().describe("Optional model provider override"),
          modelID: z.string().optional().describe("Optional model ID override"),
        },
        async execute(
          args: {
            name: string;
            role?: string;
            agent?: string;
            brief: string;
            workspace?: "inherit" | "share" | "branch";
            providerID?: string;
            modelID?: string;
          },
          ctx: ToolContextLike,
        ) {
          const { board } = manager.ensureBoard(ctx.sessionID);
          const model =
            args.providerID && args.modelID ? { providerID: args.providerID, modelID: args.modelID } : undefined;
          const { member, post, task } = await manager.spawnWorker({
            boardId: board.id,
            coordinatorSessionId: board.coordinatorSessionId,
            name: args.name,
            role: args.role ?? "worker",
            agent: args.agent,
            brief: args.brief,
            workspaceMode: args.workspace,
            model,
          });
          return JSON.stringify(
            {
              member: {
                name: member.name,
                role: member.role,
                sessionId: member.sessionId,
                state: member.state,
                workspaceDir: member.workspaceDir,
              },
              task: {
                seq: task.seq,
                label: task.label,
                assignee: task.assigneeName,
                status: task.status,
              },
              briefPostSeq: post.boardSeq,
              url: boardUrl,
            },
            null,
            2,
          );
        },
      },

      swarm_status: {
        description: "Show current swarm board status, members, tasks, recent posts, and HTTP board URL.",
        args: {
          limit: z.number().int().min(1).max(100).optional().describe("Number of recent posts to include"),
        },
        async execute(args: { limit?: number }, ctx: ToolContextLike) {
          const { board } = manager.ensureBoard(ctx.sessionID);
          sweepIdleWorkersQuietly(manager);
          const snapshot = store.getSnapshot(board.id, args.limit ?? 20);
          return JSON.stringify(
            { url: boardUrl ?? sharedBoardUrl, spannercg: detectSpannerCG(worktree), ...snapshot },
            null,
            2,
          );
        },
      },

      swarm_kill: {
        description: "Terminate a swarm worker session and remove its isolated worktree if any.",
        args: {
          name: z.string().describe("Roster name of the worker to kill"),
        },
        async execute(args: { name: string }, ctx: ToolContextLike) {
          const { board } = manager.ensureBoard(ctx.sessionID);
          const member = await manager.killWorker(board.id, args.name);
          return JSON.stringify({ killed: member.name, state: member.state }, null, 2);
        },
      },

      board_post: {
        description:
          "Post a message to the shared swarm board. Actionable mentions (@name/@all) wake idle workers; routine progress posts stay quiet for the coordinator unless notify=true.",
        args: {
          body: z.string().min(1).describe("Post body (max 64 KiB; secrets are automatically redacted)"),
          kind: z
            .enum(["brief", "progress", "handoff", "question", "verdict", "done", "alert", "system"])
            .optional()
            .describe("Post kind (default: progress)"),
          channel: z.string().optional().describe("Channel name (default: #general)"),
          notify: z.boolean().optional().describe("Set false to post without queueing wakeup prompts"),
        },
        async execute(
          args: {
            body: string;
            kind?: "brief" | "progress" | "handoff" | "question" | "verdict" | "done" | "alert" | "system";
            channel?: string;
            notify?: boolean;
          },
          ctx: ToolContextLike,
        ) {
          const { post, woken, skipped } = await manager.postAndNotify({
            sessionId: ctx.sessionID,
            body: args.body,
            kind: args.kind,
            channel: args.channel,
            notify: args.notify,
          });
          return JSON.stringify(
            {
              seq: post.boardSeq,
              channel: post.channel,
              author: post.authorName,
              mentions: post.mentions,
              woken,
              skipped,
            },
            null,
            2,
          );
        },
      },

      board_read: {
        description: "Read posts from the shared swarm board (capped at 48 KiB per read).",
        args: {
          since: z.number().int().min(0).optional().describe("Return posts with boardSeq > since"),
          limit: z.number().int().min(1).max(200).optional().describe("Max posts to return"),
          channel: z.string().optional().describe("Filter by channel (e.g. #general)"),
          seqs: z.array(z.number().int().min(1)).optional().describe("Specific post sequence numbers to fetch"),
        },
        async execute(
          args: { since?: number; limit?: number; channel?: string; seqs?: number[] },
          ctx: ToolContextLike,
        ) {
          const { board } = manager.ensureBoard(ctx.sessionID);
          const result = store.readPosts({
            boardId: board.id,
            since: args.since,
            limit: args.limit,
            channel: args.channel,
            seqs: args.seqs,
          });
          return JSON.stringify(result, null, 2);
        },
      },

      board_claim: {
        description: "Claim or release an advisory file-glob write scope on the swarm board.",
        args: {
          action: z.enum(["claim", "release", "list"]).describe("Action to perform"),
          glob: z.string().optional().describe("Glob pattern (e.g. src/auth/**), required for claim/release"),
        },
        async execute(args: { action: "claim" | "release" | "list"; glob?: string }, ctx: ToolContextLike) {
          const { board, member } = manager.ensureBoard(ctx.sessionID);
          if (args.action === "list") {
            return JSON.stringify({ claims: store.listClaims(board.id) }, null, 2);
          }
          if (!args.glob) throw new Error("glob is required for claim/release.");
          if (args.action === "claim") {
            const claim = store.claimGlob(board.id, args.glob, member.name, ctx.sessionID);
            return JSON.stringify({ claimed: claim }, null, 2);
          }
          const released = store.releaseGlob(board.id, args.glob, member.name);
          return JSON.stringify({ released, glob: args.glob }, null, 2);
        },
      },

      board_task: {
        description: "Create, assign, list, or update tasks on the swarm board. Closing a task requires verifier/reviewer role.",
        args: {
          action: z.enum(["create", "update", "list"]).describe("Task action"),
          label: z.string().optional().describe("Task description (for create)"),
          seq: z.number().int().min(1).optional().describe("Task #seq (for update)"),
          assignee: z.string().optional().describe("Member name to assign"),
          status: z.enum(["open", "assigned", "done", "blocked"]).optional().describe("New status (for update)"),
        },
        async execute(
          args: {
            action: "create" | "update" | "list";
            label?: string;
            seq?: number;
            assignee?: string;
            status?: "open" | "assigned" | "done" | "blocked";
          },
          ctx: ToolContextLike,
        ) {
          const { board, member } = manager.ensureBoard(ctx.sessionID);
          if (args.action === "list") {
            return JSON.stringify({ tasks: store.listTasks(board.id) }, null, 2);
          }
          if (args.action === "create") {
            if (!args.label) throw new Error("label is required for create.");
            const task = store.createTask(board.id, args.label, args.assignee ?? null);
            return JSON.stringify({ task }, null, 2);
          }
          if (!args.seq) throw new Error("seq is required for update.");
          const task = store.updateTask({
            boardId: board.id,
            seq: args.seq,
            status: args.status,
            assigneeName: args.assignee,
            actorRole: member.role,
            actorSessionId: ctx.sessionID,
          });
          return JSON.stringify({ task }, null, 2);
        },
      },
    },

    event: async ({ event }: { event: { type?: string; properties?: Record<string, any> } }) => {
      handleRuntimeEvent(manager, event);
    },

    "chat.headers": async (
      input: { sessionID?: string; agent?: string },
      output: { headers: Record<string, string> },
    ) => {
      if (!output.headers) output.headers = {};
      applyCommonChatHeaders(output.headers, input?.sessionID, input?.agent);
    },

    "tool.execute.after": async (input: { tool: string; sessionID: string }) => {
      if (input.tool.startsWith("board_") || input.tool.startsWith("swarm_")) return;
      manager.onToolActivity(input.sessionID, input.tool);
    },

    "permission.ask": async (
      input: { sessionID?: string; type?: string; pattern?: string | string[] },
      output: { status: "ask" | "deny" | "allow" },
    ) => {
      if (!config.enforceClaims) return;
      denyOnClaimConflict(store, input, output);
    },

    dispose: async () => {
      if (holdsRpc) await releaseSharedRpc();
      if (holdsHttp) await releaseSharedHttpServer();
      unpublishSharedRuntime(store, manager);
      closeStoreQuietly(store);
    },
  };
}

export const server = swarmBoardPlugin;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function standardSchema<T>(validate: (value: unknown) => string | null) {
  return {
    "~standard": {
      version: 1 as const,
      vendor: "opencode-mote",
      validate(value: unknown): { value: T } | { issues: readonly { message: string }[] } {
        const issue = validate(value);
        return issue ? { issues: [{ message: issue }] } : { value: value as T };
      },
    },
  };
}

export const SWARM_RPC_DEF = {
  id: "local.opencode-mote",
  events: {},
  methods: {
    getSnapshot: {
      input: standardSchema<Record<string, unknown>>((v) => (isPlainObject(v) ? null : "input must be an object")),
      output: standardSchema<Record<string, unknown>>((v) => (isPlainObject(v) ? null : "output must be an object")),
    },
    getBoardInfo: {
      input: standardSchema<Record<string, unknown>>((v) => (isPlainObject(v) ? null : "input must be an object")),
      output: standardSchema<Record<string, unknown>>((v) => (isPlainObject(v) ? null : "output must be an object")),
    },
  },
};

interface SharedRuntime {
  store: BoardStore;
  manager: SwarmManager;
}

const sharedRuntimes: SharedRuntime[] = [];
let sharedStore: BoardStore | null = null;
let sharedManager: SwarmManager | null = null;
let sharedBoardUrl: string | null = null;
let sharedHttpServer: HttpBoardServer | null = null;
let sharedHttpRefs = 0;
let sharedHttpInit: Promise<string | null> | null = null;
let sharedRpcCleanup: (() => void | Promise<void>) | null = null;
let sharedRpcRefs = 0;
let sharedRpcRegistered = false;
let sharedRpcInit: Promise<boolean> | null = null;

function resolveHttpTarget(opts?: { boardId?: string | null; sessionID?: string | null }): HttpResolveResult {
  if (opts?.boardId) {
    scanDiskRuntimes();
    for (const rt of sharedRuntimes) {
      try {
        if (rt.store.getBoard(opts.boardId)) {
          return { store: rt.store, activeBoardId: opts.boardId };
        }
      } catch {
        // skip closed/unreadable store
      }
    }
  }
  const picked = pickBestRuntime(opts?.sessionID ?? null);
  return { store: picked.store, activeBoardId: picked.boardId };
}

async function acquireSharedHttpServer(
  preferredPort: number,
  fallbackStore: BoardStore,
  fallbackManager: SwarmManager,
): Promise<string | null> {
  sharedHttpRefs += 1;
  if (sharedHttpServer && sharedBoardUrl) return sharedBoardUrl;
  if (sharedHttpInit) return sharedHttpInit;
  sharedHttpInit = (async () => {
    try {
      const srv = new HttpBoardServer(
        fallbackStore,
        () => fallbackManager.getActiveBoardId(),
        resolveHttpTarget,
      );
      const url = await srv.start(preferredPort);
      sharedHttpServer = srv;
      sharedBoardUrl = url;
      return url;
    } catch {
      return null;
    } finally {
      sharedHttpInit = null;
    }
  })();
  const url = await sharedHttpInit;
  if (!url) sharedHttpRefs = Math.max(0, sharedHttpRefs - 1);
  return url;
}

async function releaseSharedHttpServer(): Promise<void> {
  sharedHttpRefs = Math.max(0, sharedHttpRefs - 1);
  if (sharedHttpRefs > 0 || !sharedHttpServer) return;
  const srv = sharedHttpServer;
  sharedHttpServer = null;
  sharedBoardUrl = null;
  try {
    await srv.stop();
  } catch {
    // ignore stop errors
  }
}

function isDisposableRegistration(value: unknown): value is { dispose: () => void | Promise<void> } {
  if (!value || typeof value !== "object") return false;
  return typeof (value as { dispose?: unknown }).dispose === "function";
}

async function registerSharedRpc(rpcApi: any): Promise<boolean> {
  try {
    const rpcReg = await rpcApi.register(SWARM_RPC_DEF, rpcHandlers);
    sharedRpcRegistered = true;
    if (isDisposableRegistration(rpcReg)) {
      sharedRpcCleanup = () => rpcReg.dispose();
    }
    return true;
  } catch {
    return false;
  }
}

function beginSharedRpcInit(rpcApi: any): Promise<boolean> {
  const init = (async () => {
    try {
      return await registerSharedRpc(rpcApi);
    } finally {
      sharedRpcInit = null;
    }
  })();
  sharedRpcInit = init;
  return init;
}

async function acquireSharedRpc(rpcApi: any): Promise<boolean> {
  if (!rpcApi || typeof rpcApi.register !== "function") return false;
  if (sharedRpcRegistered) {
    sharedRpcRefs += 1;
    return true;
  }
  const pending = sharedRpcInit ?? beginSharedRpcInit(rpcApi);
  const ok = await pending;
  if (ok) sharedRpcRefs += 1;
  return ok;
}

async function releaseSharedRpc(): Promise<void> {
  sharedRpcRefs = Math.max(0, sharedRpcRefs - 1);
  if (sharedRpcRefs > 0) return;
  sharedRpcRegistered = false;
  await runSharedRpcCleanup();
}

async function runSharedRpcCleanup(): Promise<void> {
  const cleanup = sharedRpcCleanup;
  sharedRpcCleanup = null;
  if (!cleanup) return;
  try {
    await cleanup();
  } catch {
    // ignore RPC cleanup errors
  }
}

function removeSharedRuntimeEntry(store: BoardStore, manager: SwarmManager) {
  for (let i = sharedRuntimes.length - 1; i >= 0; i--) {
    const rt = sharedRuntimes[i]!;
    if (rt.store === store && rt.manager === manager) {
      sharedRuntimes.splice(i, 1);
    }
  }
}

function forgetScannedDbPath(store: BoardStore) {
  if (store.dbPath && store.dbPath !== ":memory:") {
    scannedDbPaths.delete(store.dbPath);
  }
}

function refreshSharedRuntimePointers(store: BoardStore) {
  if (sharedStore !== store) return;
  const next = sharedRuntimes[sharedRuntimes.length - 1] ?? null;
  sharedStore = next?.store ?? null;
  sharedManager = next?.manager ?? null;
}

function unpublishSharedRuntime(store: BoardStore, manager: SwarmManager) {
  removeSharedRuntimeEntry(store, manager);
  forgetScannedDbPath(store);
  refreshSharedRuntimePointers(store);
}

function rpcRuntimeSessionClient(): SessionClient {
  return {
    session: {
      async create() {
        throw new Error("session client unavailable in RPC runtime");
      },
    },
  } as SessionClient;
}

function resolveRuntimeHint(worktreeHint?: string): string {
  if (typeof worktreeHint === "string" && worktreeHint) return worktreeHint;
  return process.cwd();
}

function bootstrapSharedRuntime(worktreeHint?: string) {
  const hint = resolveRuntimeHint(worktreeHint);
  const store = new BoardStore(hint);
  const manager = new SwarmManager(store, rpcRuntimeSessionClient(), hint);
  sharedStore = store;
  sharedManager = manager;
  sharedRuntimes.push({ store, manager });
}

function attachExistingSharedRuntime() {
  if (!sharedStore) return;
  if (!sharedManager) return;
  if (sharedRuntimes.length > 0) return;
  sharedRuntimes.push({ store: sharedStore, manager: sharedManager });
}

function ensureSharedRuntime(worktreeHint?: string): SharedRuntime {
  if (sharedRuntimes.length === 0 && !sharedStore) {
    bootstrapSharedRuntime(worktreeHint);
  } else if (sharedRuntimes.length === 0) {
    attachExistingSharedRuntime();
  }
  return sharedRuntimes[sharedRuntimes.length - 1]!;
}

/**
 * Picks the runtime that owns the most recently updated board (preferring
 * an active board), so an empty location booting later never shadows a
 * populated board DB.
 */
const scannedDbPaths = new Set<string>();

/**
 * Registers runtimes for every on-disk store under ~/.opencode-mote (and legacy
 * ~/.opencode-swarm-board so existing boards keep resolving seamlessly).
 * not just stores booted in this process. A board created from a session in
 * one worktree (home dir, repo dir, …) must be visible to the panel of a
 * session booted under a different worktree hash.
 */
const RUNTIME_DIR_ENTRY = /^[0-9a-f]{16}$/;

function collectRuntimeScanBases(): Set<string> {
  const bases = new Set<string>([
    path.join(os.homedir(), ".opencode-mote"),
    path.join(os.homedir(), ".opencode-swarm-board"),
  ]);
  for (const rt of sharedRuntimes) {
    const p = rt.store.dbPath;
    if (p && p !== ":memory:") bases.add(path.dirname(path.dirname(p)));
  }
  return bases;
}

function listRuntimeBaseEntries(base: string): string[] {
  try {
    return fs.readdirSync(base);
  } catch {
    return [];
  }
}

function isTrackedRuntimeDbPath(dbPath: string): boolean {
  if (scannedDbPaths.has(dbPath)) return true;
  if (!sharedRuntimes.some((r) => r.store.dbPath === dbPath)) return false;
  scannedDbPaths.add(dbPath);
  return true;
}

function scannedRuntimeSessionClient(): SessionClient {
  return {
    session: {
      async create() {
        throw new Error("session client unavailable in scanned runtime");
      },
    },
  } as SessionClient;
}

function registerScannedRuntime(dbPath: string, base: string) {
  scannedDbPaths.add(dbPath);
  try {
    const store = new BoardStore(dbPath);
    const manager = new SwarmManager(store, scannedRuntimeSessionClient(), base);
    sharedRuntimes.push({ store, manager });
  } catch {
    // skip unreadable store
  }
}

function scanRuntimeBase(base: string) {
  for (const entry of listRuntimeBaseEntries(base).sort()) {
    if (!RUNTIME_DIR_ENTRY.test(entry)) continue;
    const dbPath = path.join(base, entry, "board.db");
    if (isTrackedRuntimeDbPath(dbPath)) continue;
    if (!fs.existsSync(dbPath)) continue;
    registerScannedRuntime(dbPath, base);
  }
}

function scanDiskRuntimes(): void {
  for (const base of collectRuntimeScanBases()) {
    scanRuntimeBase(base);
  }
}

interface RuntimePick {
  store: BoardStore;
  manager: SwarmManager;
  boardId: string | null;
}

interface BoardCandidate {
  store: BoardStore;
  manager: SwarmManager;
  boardId: string;
  updatedAt: number;
  active: boolean;
}

function fallbackRuntimePick(): RuntimePick {
  const fallback = sharedRuntimes[0]!;
  return { store: fallback.store, manager: fallback.manager, boardId: null };
}

function resolveSessionInRuntime(rt: SharedRuntime, sessionId: string, wantCoordinator: boolean): RuntimePick | null {
  try {
    const resolved = rt.store.resolveBoardForSession(sessionId);
    if (!resolved) return null;
    if (wantCoordinator && resolved.member.role !== "coordinator") return null;
    return { store: rt.store, manager: rt.manager, boardId: resolved.board.id };
  } catch {
    // skip unreadable runtime
    return null;
  }
}

function findSessionRuntime(sessionId: string, wantCoordinator: boolean): RuntimePick | null {
  for (const rt of sharedRuntimes) {
    const pick = resolveSessionInRuntime(rt, sessionId, wantCoordinator);
    if (pick) return pick;
  }
  return null;
}

function pickRuntimeForSession(sessionId: string): RuntimePick | null {
  // Session-locked lookup: coordinator match first, then any member.
  return findSessionRuntime(sessionId, true) ?? findSessionRuntime(sessionId, false);
}

function runtimeBoardCandidate(rt: SharedRuntime): BoardCandidate | null {
  try {
    const activeId = rt.manager.getActiveBoardId();
    const board = activeId ? rt.store.getBoard(activeId) : rt.store.getLatestBoard();
    if (!board) return null;
    return {
      store: rt.store,
      manager: rt.manager,
      boardId: board.id,
      updatedAt: board.updatedAt ?? 0,
      active: Boolean(activeId && board.id === activeId),
    };
  } catch {
    // skip unreadable runtime
    return null;
  }
}

function isBetterCandidate(best: BoardCandidate | null, candidate: BoardCandidate): boolean {
  if (!best) return true;
  if (candidate.active !== best.active) return candidate.active;
  return candidate.updatedAt > best.updatedAt;
}

function pickBestBoardRuntime(): RuntimePick | null {
  let best: BoardCandidate | null = null;
  for (const rt of sharedRuntimes) {
    const candidate = runtimeBoardCandidate(rt);
    if (candidate && isBetterCandidate(best, candidate)) best = candidate;
  }
  if (!best) return null;
  return { store: best.store, manager: best.manager, boardId: best.boardId };
}

export function pickBestRuntime(sessionId?: string | null): {
  store: BoardStore;
  manager: SwarmManager;
  boardId: string | null;
} {
  ensureSharedRuntime();
  scanDiskRuntimes();
  if (sessionId) {
    return pickRuntimeForSession(sessionId) ?? fallbackRuntimePick();
  }
  return pickBestBoardRuntime() ?? fallbackRuntimePick();
}

/**
 * Publishes a live server runtime (created during setup with the real
 * worktree path and session client) so RPC handlers — which run without
 * setup context — can find the populated board DB across all booted locations.
 */
function publishSharedRuntime(store: BoardStore, manager: SwarmManager) {
  if (!sharedRuntimes.some((r) => r.store === store && r.manager === manager)) {
    sharedRuntimes.push({ store, manager });
  }
  sharedStore = store;
  sharedManager = manager;
}

function sessionIdFromRpcInput(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const o = input as Record<string, unknown>;
  const v = o.sessionID ?? o.sessionId ?? o.session_id;
  return typeof v === "string" && v ? v : null;
}

function emptyRpcSnapshot() {
  return { board: null, empty: true, boardUrl: sharedBoardUrl ?? "", members: [], posts: [], tasks: [], claims: [], graph: [] };
}

const rpcHandlers = {
  getSnapshot: async (input: unknown) => {
    try {
      const { store, manager, boardId } = pickBestRuntime(sessionIdFromRpcInput(input));
      sweepIdleWorkersQuietly(manager);
      if (!boardId) return emptyRpcSnapshot();
      const snap = store.getSnapshot(boardId, 50);
      return { ...(snap ?? {}), boardUrl: sharedBoardUrl ?? "" };
    } catch {
      return emptyRpcSnapshot();
    }
  },
  getBoardInfo: async (input: unknown) => {
    try {
      const { store, boardId } = pickBestRuntime(sessionIdFromRpcInput(input));
      const latest = boardId ? store.getBoard(boardId) : store.getLatestBoard();
      return {
        url: sharedBoardUrl ?? "",
        token: "",
        boardId: latest?.id ?? "",
        title: latest?.title ?? "",
        status: latest?.status ?? "",
      };
    } catch {
      return { url: sharedBoardUrl ?? "", token: "", boardId: "", title: "", status: "" };
    }
  },
};

const KNOWN_ROLES = new Set([
  "explorer",
  "librarian",
  "fixer",
  "designer",
  "observer",
  "oracle",
  "reviewer",
  "orchestrator",
  "council",
]);

function normalizeRole(agentName: unknown): string | null {
  if (!agentName || typeof agentName !== "string") return null;
  const cleaned = agentName.trim().toLowerCase().replace(/^@/, "");
  if (cleaned === "swarm") return "orchestrator";
  if (KNOWN_ROLES.has(cleaned)) return cleaned;
  for (const role of KNOWN_ROLES) {
    if (cleaned.includes(role)) return role;
  }
  return null;
}

const KIND_ENUM = ["brief", "progress", "handoff", "question", "verdict", "done", "alert", "system"];

function nonBlankString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.trim() === "") return null;
  return value;
}

/** Extracts a usable absolute directory string from a V2 ctx.worktree object or string. */
function normalizeWorktreePath(value: any): string {
  const direct = nonBlankString(value);
  if (direct) return direct;
  if (value && typeof value === "object") {
    return nonBlankString(value.directory) ?? nonBlankString(value.path) ?? process.cwd();
  }
  return process.cwd();
}

function buildV2CreateBody(input: any, fallbackDir: string) {
  const body = input?.body ?? {};
  return {
    ...(body.parentID ? { parentID: body.parentID } : {}),
    ...(body.title ? { title: body.title } : {}),
    ...(body.agent ? { agent: body.agent } : {}),
    location: { directory: input?.query?.directory ?? fallbackDir },
    ...(body.model ? { model: { providerID: body.model.providerID, id: body.model.modelID } } : {}),
  };
}

function findV2TextPart(input: any): any {
  const parts: any[] = input?.body?.parts ?? [];
  return parts.find((p) => p?.type === "text");
}

function buildV2PromptArgs(input: any, textPart: any) {
  const agent = input?.body?.agent;
  return {
    sessionID: input.path.id,
    text: textPart?.text ?? "",
    ...(agent ? { agent } : {}),
    delivery: "queue",
  };
}

/**
 * Adapts the V2 runtime's native `ctx.session` API (Colony-shaped:
 * create/prompt/interrupt with flat args) into the SDK-shaped SessionClient
 * that SwarmManager expects, so worker spawning works on desktop V2.
 */
function hasV2SessionMethods(s: any): boolean {
  const methods = [s.create, s.prompt, s.promptAsync, s.interrupt];
  return methods.some((fn) => typeof fn === "function");
}

function buildV2CreateMethod(s: any, fallbackDir: string) {
  return async (input: any) => {
    if (typeof s.create !== "function") throw new Error("ctx.session.create unavailable in this runtime.");
    const created = await s.create(buildV2CreateBody(input, fallbackDir));
    const id = created?.id ?? created?.data?.id;
    return { data: id ? { id } : undefined, id };
  };
}

function buildV2PromptAsyncMethod(s: any) {
  return async (input: any) => {
    if (typeof s.prompt !== "function") throw new Error("ctx.session.prompt unavailable in this runtime.");
    return s.prompt(buildV2PromptArgs(input, findV2TextPart(input)));
  };
}

function buildV2AbortMethod(s: any) {
  return async (input: any) => {
    if (typeof s.interrupt !== "function") return undefined;
    return s.interrupt({ sessionID: input.path.id });
  };
}

function buildV2SessionClient(s: any, fallbackDir: string): SessionClient {
  return {
    session: {
      create: buildV2CreateMethod(s, fallbackDir),
      promptAsync: buildV2PromptAsyncMethod(s),
      abort: buildV2AbortMethod(s),
    },
  };
}

function createV2SessionClient(ctx: any, fallbackDir: string): SessionClient | null {
  const s = ctx?.session;
  if (!s) return null;
  if (typeof s !== "object") return null;
  if (!hasV2SessionMethods(s)) return null;
  return buildV2SessionClient(s, fallbackDir);
}

function applyCommonChatHeaders(headers: Record<string, string>, sessionId: string | undefined, rawAgent: unknown) {
  if (sessionId) headers["X-Session-Id"] = String(sessionId);
  const role = normalizeRole(rawAgent);
  if (role) headers["X-Swarm-Agent"] = role;
  if (process.env.OPENCODE_SWARM_FREE_ONLY === "1") {
    headers["X-Swarm-Free-Only"] = "1";
  }
}

function sweepIdleWorkersQuietly(manager: SwarmManager) {
  try {
    manager.sweepIdleWorkers();
  } catch {
    // best-effort sweep
  }
}

function closeStoreQuietly(store: BoardStore) {
  try {
    store.close();
  } catch {
    // ignore close errors
  }
}

const EDIT_PERMISSION_TYPES = new Set(["edit", "write"]);

function normalizeClaimPatterns(pattern: string | string[] | undefined): string[] {
  if (Array.isArray(pattern)) return pattern;
  if (!pattern) return [];
  return [pattern];
}

function hasClaimConflict(store: BoardStore, boardId: string, memberName: string, patterns: string[]): boolean {
  return patterns.some((p) => store.findClaimConflicts(boardId, p, memberName).length > 0);
}

function denyOnClaimConflict(
  store: BoardStore,
  input: { sessionID?: string; type?: string; pattern?: string | string[] },
  output: { status: "ask" | "deny" | "allow" },
) {
  if (!input.sessionID) return;
  if (!EDIT_PERMISSION_TYPES.has(String(input.type))) return;
  const resolved = store.resolveBoardForSession(input.sessionID);
  if (!resolved) return;
  const patterns = normalizeClaimPatterns(input.pattern);
  if (hasClaimConflict(store, resolved.board.id, resolved.member.name, patterns)) {
    output.status = "deny";
  }
}

interface V2ToolDeps {
  store: BoardStore;
  manager: SwarmManager;
  worktree: string;
  boardUrl: string | null;
}

type V2ToolHandler = (sessionId: string, input: any) => Promise<string>;

function resolveToolSessionId(tctx: any, input: any): string {
  return String(tctx?.sessionID ?? tctx?.sessionId ?? input?.sessionID ?? "");
}

function notifyToolActivity(manager: SwarmManager, sessionId: string, name: string) {
  try {
    manager.onToolActivity(sessionId, name);
  } catch {
    // best-effort heartbeat
  }
}

function toolSpawnModel(input: any) {
  if (input.providerID && input.modelID) {
    return { providerID: input.providerID, modelID: input.modelID };
  }
  return undefined;
}

function createV2ToolHandlers(deps: V2ToolDeps): Map<string, V2ToolHandler> {
  const { store, manager, worktree, boardUrl } = deps;
  return new Map<string, V2ToolHandler>([
    [
      "swarm_start",
      async (sessionId, input) => {
        const { board, tasks } = manager.ensureBoard(sessionId, input?.title, input?.objective, {
          plan: input?.plan,
          tasks: Array.isArray(input?.tasks) ? input.tasks : undefined,
        });
        return JSON.stringify(
          {
            boardId: board.id,
            title: board.title,
            objective: board.objective,
            tasks: tasks.map((t) => ({ seq: t.seq, label: t.label, assignee: t.assigneeName, status: t.status })),
            spannercg: detectSpannerCG(worktree),
            url: boardUrl ?? sharedBoardUrl,
          },
          null,
          2,
        );
      },
    ],
    [
      "swarm_add",
      async (sessionId, input) => {
        const { board } = manager.ensureBoard(sessionId);
        const { member, post, task } = await manager.spawnWorker({
          boardId: board.id,
          coordinatorSessionId: board.coordinatorSessionId,
          name: input.name,
          role: input.role ?? "worker",
          agent: input.agent,
          brief: input.brief,
          workspaceMode: input.workspace,
          model: toolSpawnModel(input),
        });
        return JSON.stringify(
          {
            member: { name: member.name, role: member.role, sessionId: member.sessionId, state: member.state },
            task: { seq: task.seq, label: task.label, assignee: task.assigneeName, status: task.status },
            briefPostSeq: post.boardSeq,
            url: boardUrl,
          },
          null,
          2,
        );
      },
    ],
    [
      "swarm_status",
      async (sessionId, input) => {
        const { board } = manager.ensureBoard(sessionId);
        sweepIdleWorkersQuietly(manager);
        return JSON.stringify(
          { url: boardUrl ?? sharedBoardUrl, spannercg: detectSpannerCG(worktree), ...store.getSnapshot(board.id, input?.limit ?? 20) },
          null,
          2,
        );
      },
    ],
    [
      "swarm_kill",
      async (sessionId, input) => {
        const { board } = manager.ensureBoard(sessionId);
        const member = await manager.killWorker(board.id, input.name);
        return JSON.stringify({ killed: member.name, state: member.state }, null, 2);
      },
    ],
    [
      "board_post",
      async (sessionId, input) => {
        const { post, woken, skipped } = await manager.postAndNotify({
          sessionId,
          body: input.body,
          kind: input.kind,
          channel: input.channel,
          notify: input.notify,
        });
        return JSON.stringify(
          { seq: post.boardSeq, channel: post.channel, author: post.authorName, mentions: post.mentions, woken, skipped },
          null,
          2,
        );
      },
    ],
    [
      "board_read",
      async (sessionId, input) => {
        const { board } = manager.ensureBoard(sessionId);
        return JSON.stringify(
          store.readPosts({ boardId: board.id, since: input?.since, limit: input?.limit, channel: input?.channel, seqs: input?.seqs }),
          null,
          2,
        );
      },
    ],
    [
      "board_claim",
      async (sessionId, input) => {
        const { board, member } = manager.ensureBoard(sessionId);
        if (input.action === "list") return JSON.stringify({ claims: store.listClaims(board.id) }, null, 2);
        if (!input.glob) throw new Error("glob is required for claim/release.");
        if (input.action === "claim") {
          return JSON.stringify({ claimed: store.claimGlob(board.id, input.glob, member.name, sessionId) }, null, 2);
        }
        return JSON.stringify({ released: store.releaseGlob(board.id, input.glob, member.name), glob: input.glob }, null, 2);
      },
    ],
    [
      "board_task",
      async (sessionId, input) => {
        const { board, member } = manager.ensureBoard(sessionId);
        if (input.action === "list") return JSON.stringify({ tasks: store.listTasks(board.id) }, null, 2);
        if (input.action === "create") {
          if (!input.label) throw new Error("label is required for create.");
          return JSON.stringify({ task: store.createTask(board.id, input.label, input.assignee ?? null) }, null, 2);
        }
        if (!input.seq) throw new Error("seq is required for update.");
        return JSON.stringify(
          {
            task: store.updateTask({
              boardId: board.id,
              seq: input.seq,
              status: input.status,
              assigneeName: input.assignee,
              actorRole: member.role,
              actorSessionId: sessionId,
            }),
          },
          null,
          2,
        );
      },
    ],
  ]);
}

function createV2RunTool(manager: SwarmManager, handlers: Map<string, V2ToolHandler>) {
  return async (name: string, input: any, tctx: any): Promise<string> => {
    const sessionId = resolveToolSessionId(tctx, input);
    if (!sessionId) throw new Error(`Tool ${name} requires a sessionID in context.`);
    if (name !== "swarm_start") notifyToolActivity(manager, sessionId, name);
    const handler = handlers.get(name);
    if (!handler) throw new Error(`Unknown tool: ${name}`);
    return handler(sessionId, input);
  };
}

const V2_TOOL_DEFS: Array<{ name: string; description: string; input: Record<string, any> }> = [
  {
    name: "swarm_start",
    description: "Initialize or update the swarm board for the current session (optionally recording a plan and task list).",
    input: {
      type: "object",
      properties: {
        title: { type: "string" },
        objective: { type: "string" },
        plan: { type: "string" },
        tasks: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "swarm_add",
    description: "Spawn a persistent swarm worker session with a roster name, role, and brief.",
    input: {
      type: "object",
      properties: {
        name: { type: "string" },
        role: { type: "string", default: "worker" },
        agent: { type: "string" },
        brief: { type: "string" },
        workspace: { type: "string", enum: ["inherit", "share", "branch"] },
        providerID: { type: "string" },
        modelID: { type: "string" },
      },
      required: ["name", "brief"],
    },
  },
  {
    name: "swarm_status",
    description: "Show current swarm board status, members, tasks, recent posts, and HTTP board URL.",
    input: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100 } } },
  },
  {
    name: "swarm_kill",
    description: "Terminate a swarm worker session and clean up its isolated workspace.",
    input: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
  {
    name: "board_post",
    description: "Post to the shared swarm board; actionable @mentions wake idle workers without flooding the coordinator on progress posts.",
    input: {
      type: "object",
      properties: {
        body: { type: "string" },
        kind: { type: "string", enum: KIND_ENUM },
        channel: { type: "string" },
        notify: { type: "boolean" },
      },
      required: ["body"],
    },
  },
  {
    name: "board_read",
    description: "Read posts from the shared swarm board (48 KiB cap).",
    input: {
      type: "object",
      properties: {
        since: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        channel: { type: "string" },
        seqs: { type: "array", items: { type: "integer", minimum: 1 } },
      },
    },
  },
  {
    name: "board_claim",
    description: "Claim or release an advisory file-glob write scope.",
    input: {
      type: "object",
      properties: { action: { type: "string", enum: ["claim", "release", "list"] }, glob: { type: "string" } },
      required: ["action"],
    },
  },
  {
    name: "board_task",
    description: "Create, assign, list, or update board tasks (closing requires verifier/reviewer).",
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "update", "list"] },
        label: { type: "string" },
        seq: { type: "integer", minimum: 1 },
        assignee: { type: "string" },
        status: { type: "string", enum: ["open", "assigned", "done", "blocked"] },
      },
      required: ["action"],
    },
  },
];

interface DisposableRegistration {
  dispose?: () => void;
}

function disposeRegistrations(registrations: DisposableRegistration[]) {
  for (const reg of registrations) {
    try {
      reg?.dispose?.();
    } catch {
      // ignore cleanup errors
    }
  }
}

async function registerV2ToolTransform(
  ctx: any,
  runTool: (name: string, input: any, tctx: any) => Promise<string>,
  registrations: DisposableRegistration[],
) {
  if (!ctx?.tool?.transform) return;
  const registration = await ctx.tool.transform((editor: any) => {
    for (const def of V2_TOOL_DEFS) {
      editor.add({
        name: def.name,
        description: def.description,
        input: def.input,
        options: { codemode: false },
        execute: async (input: any, tctx: any) => ({ content: await runTool(def.name, input, tctx) }),
      });
    }
  });
  registrations.push(registration);
}

function recordSessionAgent(sessionAgents: Map<string, string>, event: any) {
  const sid = event?.sessionID;
  const agent = typeof event?.agent === "string" ? event.agent.trim() : "";
  if (!sid) return;
  if (!agent) return;
  sessionAgents.set(String(sid), agent);
  if (sessionAgents.size > 2000) {
    const firstKey = sessionAgents.keys().next().value;
    if (firstKey !== undefined) sessionAgents.delete(firstKey);
  }
}

function isBrainModelProvider(event: any): boolean {
  const providerID = String(event?.model?.providerID || "").toLowerCase();
  return !providerID || providerID === "brain";
}

function createModelRequestHook(sessionAgents: Map<string, string>) {
  return async (event: any) => {
    if (!event?.headers) return;
    if (!isBrainModelProvider(event)) return;
    const sid = event?.sessionID;
    const mapped = sid ? sessionAgents.get(String(sid)) : undefined;
    applyCommonChatHeaders(event.headers, sid, mapped || event?.agent);
  };
}

const IDLE_SWEEP_INTERVAL_MS = 30 * 1000;
// Only types the host's event bus actually knows about. "session.error" is not a
// registered type (the host warns "ignoring unknown event types"), so worker errors
// are detected from session.status instead.
const SUBSCRIBED_SESSION_EVENTS = ["session.idle", "session.status"];

function eventSessionId(event: any): string | null {
  const props = event?.properties ?? event ?? {};
  const id = props.sessionID ?? props.sessionId ?? props.info?.id ?? event?.sessionID ?? event?.sessionId;
  return typeof id === "string" && id ? id : null;
}

function handleRuntimeEvent(manager: SwarmManager, event: any): void {
  const type = event?.type;
  const sessionId = eventSessionId(event);
  if (!type || !sessionId) return;
  const props = event?.properties ?? event ?? {};
  if (type === "session.idle") {
    manager.onSessionIdle(sessionId);
    return;
  }
  if (type === "session.status") {
    const statusType = String(props.status?.type || "").toLowerCase();
    if (statusType === "idle") manager.onSessionIdle(sessionId);
    else if (statusType === "busy") manager.onToolActivity(sessionId, "busy");
    else if (statusType === "error") {
      const errMsg = props.status?.message ?? props.error?.message ?? props.message ?? "session error";
      manager.onSessionError(sessionId, String(errMsg));
    }
    return;
  }
  if (type === "session.error") {
    const errMsg = props.error?.message ?? props.message ?? "Unknown session error";
    manager.onSessionError(sessionId, String(errMsg));
  }
}

function isAsyncIterable(value: unknown): value is AsyncIterable<any> {
  return !!value && typeof (value as any)[Symbol.asyncIterator] === "function";
}

function runEventSubscriptionLoop(
  stream: AsyncIterable<any>,
  signal: AbortSignal,
  manager: SwarmManager,
): void {
  void (async () => {
    try {
      for await (const event of stream) {
        if (signal.aborted) break;
        handleRuntimeEvent(manager, event);
      }
    } catch (err) {
      if (!signal.aborted) {
        console.warn("[swarm-board] event stream ended", String((err as any)?.message ?? err));
      }
    }
  })();
}

function registerV2EventSubscription(
  ctx: any,
  manager: SwarmManager,
  registrations: DisposableRegistration[],
): void {
  if (typeof ctx?.event?.subscribe !== "function") return;
  const controller = new AbortController();
  registrations.push({ dispose: () => controller.abort() });
  try {
    const stream = ctx.event.subscribe({ types: SUBSCRIBED_SESSION_EVENTS, signal: controller.signal });
    if (isAsyncIterable(stream)) {
      runEventSubscriptionLoop(stream, controller.signal, manager);
    }
  } catch (err) {
    console.warn("[swarm-board] event subscribe failed", String((err as any)?.message ?? err));
  }
}

function registerIdleSweepTimer(
  manager: SwarmManager,
  registrations: DisposableRegistration[],
): void {
  const timer = setInterval(() => sweepIdleWorkersQuietly(manager), IDLE_SWEEP_INTERVAL_MS);
  if (typeof timer?.unref === "function") timer.unref();
  registrations.push({ dispose: () => clearInterval(timer) });
}

async function registerV2SessionHooks(
  ctx: any,
  sessionAgents: Map<string, string>,
  registrations: DisposableRegistration[],
) {
  if (!ctx?.session?.hook) return;
  registrations.push(
    await ctx.session.hook("context", async (event: any) => {
      recordSessionAgent(sessionAgents, event);
    }),
  );
  registrations.push(await ctx.session.hook("model.request", createModelRequestHook(sessionAgents)));
}

function createV2Dispose(deps: {
  registrations: DisposableRegistration[];
  store: BoardStore;
  manager: SwarmManager;
  holdsRpc: boolean;
  holdsHttp: boolean;
}) {
  return () => {
    disposeRegistrations(deps.registrations);
    if (deps.holdsRpc) void releaseSharedRpc();
    if (deps.holdsHttp) void releaseSharedHttpServer();
    unpublishSharedRuntime(deps.store, deps.manager);
    closeStoreQuietly(deps.store);
  };
}

async function acquireV2SharedRpc(rpc: any): Promise<boolean> {
  try {
    return await acquireSharedRpc(rpc);
  } catch (err) {
    console.warn("[swarm-board] rpc register failed", String((err as any)?.message ?? err));
    return false;
  }
}

function resolveV2SessionClient(ctx: any, worktree: string): SessionClient {
  const native = createV2SessionClient(ctx, worktree);
  if (native) return native;
  const provided = ctx?.client as SessionClient | undefined;
  if (provided) return provided;
  return {
    session: {
      async create() {
        throw new Error("swarm_add requires a session client (available on V1 server runtime)");
      },
    },
  };
}

async function setupV2(ctx: any) {
  const registrations: DisposableRegistration[] = [];
  const sessionAgents = new Map<string, string>();
  const worktree: string = normalizeWorktreePath(ctx?.worktree ?? ctx?.directory);
  const config: SwarmBoardConfig = {};
  const store = new BoardStore(worktree, config.dataDir);
  const client = resolveV2SessionClient(ctx, worktree);
  const manager = new SwarmManager(store, client, worktree, config);
  publishSharedRuntime(store, manager);
  const boardUrl = await acquireSharedHttpServer(6199, store, manager);
  const holdsHttp = boardUrl !== null;
  const holdsRpc = await acquireV2SharedRpc(ctx?.rpc);
  const handlers = createV2ToolHandlers({ store, manager, worktree, boardUrl });
  const runTool = createV2RunTool(manager, handlers);
  await registerV2ToolTransform(ctx, runTool, registrations);
  await registerV2SessionHooks(ctx, sessionAgents, registrations);
  registerV2EventSubscription(ctx, manager, registrations);
  registerIdleSweepTimer(manager, registrations);
  return createV2Dispose({ registrations, store, manager, holdsRpc, holdsHttp });
}

const plugin = {
  id: "opencode-mote",
  setup: (context: any) => setupV2(context),
  server: (input: any, options: any) => swarmBoardPlugin(input, options),
  rpc: rpcHandlers,
};

export default plugin;
