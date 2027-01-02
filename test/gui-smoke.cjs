// Smoke test for the native Blobs AMOLED Psychoscript panel (gui/init.js).
// Stubs @opencode/plugin and @opencode/ui, drives poll + render cycles for
// working / completed / error / idle states, blob hit targets, and the embedded web view toggle.
"use strict";

const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

const calls = { canvas: [] };

function node(kind, props, children) {
  return { kind, props: props || {}, children: children || [] };
}

const fakeUi = {
  text: (text, props) => node("text", props || {}, [text]),
  row: (props, children) => node("row", props, children),
  col: (props, children) => node("col", props, children),
  box: (props, children) => node("box", props, children),
  button: (props) => node("button", props),
  loader: (props) => node("loader", props),
  canvas: (props, children) => {
    calls.canvas.push(props);
    return node("canvas", props, children || []);
  },
  embed: (props) => node("embed", props),
  divider: (props) => node("divider", props),
  badge: (props) => node("badge", props),
  icon: (name, props) => node("icon", { name, ...(props || {}) }),
  image: (props, fallback) => node("image", props || {}, fallback ? (Array.isArray(fallback) ? fallback : [fallback]) : []),
  spacer: (props) => node("spacer", props || {}),
};

const origLoad = Module._load;
Module._load = function (request) {
  if (request === "@opencode/plugin") {
    return { defineWindow: (fn) => fn };
  }
  if (request === "@opencode/ui") return fakeUi;
  return origLoad.apply(this, arguments);
};

const setup = require(path.join(__dirname, "..", "gui", "init.js"));

function walk(n, pred, out) {
  out = out || [];
  if (!n || typeof n !== "object") return out;
  if (pred(n)) out.push(n);
  for (const c of n.children || []) walk(c, pred, out);
  return out;
}

function textOf(n) {
  return (n.children || []).map((c) => (typeof c === "string" ? c : "")).join("");
}

function shapesOf(tree) {
  return walk(tree, (n) => n.kind === "canvas")
    .filter((n) => String(n.props.key || "").includes("overlay"))
    .flatMap((n) => n.props.shapes || []);
}

const baseMembers = [
  { name: "coordinator", role: "coordinator", state: "working", activity: "planning" },
  { name: "alice", role: "worker", state: "working" },
  { name: "bob", role: "verifier", state: "waiting" },
];

let snapshot = {
  board: { id: "b1", title: "Hive test", objective: "Build the hive", status: "active" },
  members: baseMembers,
  posts: [
    { boardSeq: 1, authorName: "coordinator", mentions: ["alice"], kind: "brief", body: "@alice start on the graph", createdAt: 1750000000000 },
  ],
  tasks: [{ seq: 1, label: "Build graph", assigneeName: "alice", status: "assigned" }],
  claims: [],
  graph: [{ from: "coordinator", to: "alice", count: 1 }],
  boardUrl: "http://127.0.0.1:6199/",
};

let refreshCount = 0;
let spec = null;
let globalSlot = null;

let embedState = { status: "ready", loading: false, url: "http://127.0.0.1:6199/" };
const EmbedsMock = {
  Available: () => true,
  CreateAsync: async () => "embed-42",
  State: () => embedState,
  Navigate() {},
  Close() {},
  PostMessage() {},
  Changed: { Connect() {} },
};

const ctx = {
  GetService(name) {
    if (name === "Server") {
      return {
        RpcAsync: async () => ({ ok: true, json: snapshot }),
      };
    }
    if (name === "System") return { OpenExternal() {} };
    if (name === "Store") return { Value: () => ({ Get: () => ({ sidebarShow: true }) }) };
    if (name === "Embeds") return EmbedsMock;
    if (name === "Browser") return { Engine: () => ({ state: "ok" }), Prepare() {} };
    if (name === "Theme") return { IsDark: () => true, Resolve: () => "#000", Font: () => "sans" };
    if (name === "Layout") return { SideWidth: () => 480, ResizeSide() {} };
    return {};
  },
  AddPanel(s) {
    spec = s;
    return {
      Refresh() {
        refreshCount += 1;
      },
    };
  },
  AddSlot(s) {
    globalSlot = s;
    return { Refresh() {} };
  },
  Disposing: { Connect() {} },
};

setup(ctx);
assert.ok(spec, "AddPanel was called");

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function findRefreshButton(tree) {
  return walk(tree, (n) => n.kind === "row" && n.props.key === "sb-amo-primary-btn")[0];
}

(async () => {
  await wait(60);

  // 1. Default native Blobs AMOLED panel (working).
  const treeWorking = spec.render({ reducedMotion: false }, { width: 400, height: 760 });
  const layers = walk(treeWorking, (n) => n.kind === "canvas" && ["sb-amo-overlay-back", "sb-amo-overlay-front"].includes(n.props.key));
  assert.equal(layers.length, 2, "back and front blob canvases rendered");
  assert.deepEqual(layers[1].props.viewBox, [400, 760], "blob canvas viewBox matches panel width/height");
  const shapes = shapesOf(treeWorking);
  assert.ok(Array.isArray(shapes) && shapes.length >= 40, "canvas has motes and slime blobs");
  assert.ok(shapes.some((s) => s.kind === "path" && typeof s.d === "string" && s.d.includes("C")), "slime blob path rendered");
  assert.ok(shapes.some((s) => s.kind === "circle" && s.stroke && s.radius > 20), "working aura ring rendered");
  const headBg = walk(treeWorking, (n) => n.kind === "canvas" && n.props.key === "sb-amo-head-bg")[0];
  assert.ok(headBg && headBg.props.shapes.length > 8, "animated title bar background rendered");
  const logo = walk(treeWorking, (n) => n.kind === "image" && n.props.key === "sb-amo-logo-img")[0];
  assert.ok(logo && String(logo.props.src || "").includes("mote-logo.svg"), "framed Mote logo image rendered");
  const statusPing = walk(treeWorking, (n) => n.kind === "canvas" && n.props.key === "sb-amo-status-ping")[0];
  assert.ok(statusPing && statusPing.props.shapes.length === 2, "status ping ring rendered");
  assert.equal(walk(treeWorking, (n) => n.kind === "text" && textOf(n) === "Mote").length, 1, "single Mote title");
  assert.equal(walk(treeWorking, (n) => n.kind === "text" && textOf(n) === "running").length, 1, "running status pill rendered");
  assert.ok(walk(treeWorking, (n) => n.kind === "text" && textOf(n) === "BLOBS.CREW // ACTIVE").length === 1, "active hub eyebrow");
  assert.equal(walk(treeWorking, (n) => n.kind === "text" && /Open Full Board/i.test(textOf(n))).length, 0, "Open Full Board removed");
  assert.equal(walk(treeWorking, (n) => n.props && n.props.key === "sb-amo-web-btn").length, 0, "Web toggle removed");

  // Pointer hit targets are real interactive boxes (not canvas handlers which would block buttons).
  const hitTargets = walk(treeWorking, (n) => n.kind === "box" && String(n.props.key || "").startsWith("sb-blob-hit-"));
  assert.equal(hitTargets.length, 2, "one hit target per sidebar-local blob");
  assert.ok(hitTargets.every((h) => typeof h.props.onPress === "function"), "blob hit targets handle click");
  const memStatNodes = walk(treeWorking, (n) => n.kind === "text" && String(n.props.key || "").includes("stat-R.members"));
  assert.ok(memStatNodes.some((n) => textOf(n) === "2"), "MEMBERS stat excludes coordinator to match subagent count");

  // Member chips label the member NAME (not the role title) and badge its own initials.
  const nameNodes = walk(treeWorking, (n) => n.kind === "text" && String(n.props.key || "").startsWith("sb-amo-member-name-"));
  assert.ok(nameNodes.some((n) => textOf(n) === "alice"), "member chip shows the member name");
  assert.ok(!nameNodes.some((n) => textOf(n) === "Worker"), "member chip does not show the role title as the name");
  const initialsNodes = walk(treeWorking, (n) => n.kind === "text" && String(n.props.key || "").startsWith("sb-amo-member-initials-"));
  assert.ok(initialsNodes.some((n) => textOf(n) === "AL"), "member avatar uses name initials (alice -> AL)");

  // 2. Completed state.
  snapshot = {
    ...snapshot,
    board: { ...snapshot.board, status: "completed" },
    members: snapshot.members.map((m) => ({ ...m, state: "done" })),
    tasks: [{ seq: 1, label: "Build graph", status: "done" }],
  };
  findRefreshButton(treeWorking).props.onPress();
  await wait(60);
  const treeDone = spec.render({ reducedMotion: false }, { width: 400, height: 760 });
  assert.equal(walk(treeDone, (n) => n.kind === "text" && textOf(n) === "completed").length, 1, "completed status pill");
  const doneShapes = shapesOf(treeDone);
  assert.ok(doneShapes.some((s) => s.kind === "polygon" && s.fill === "#FDE68A"), "celebrating sparkle stars rendered");
  assert.ok(walk(treeDone, (n) => n.kind === "text" && textOf(n) === "BLOBS.CREW // COMPLETED").length === 1, "completed hub eyebrow");

  // 3. Blocked (no active workers) state — truthful copy, never calls blocked "FAILED".
  snapshot = {
    ...snapshot,
    board: { ...snapshot.board, status: "active" },
    members: snapshot.members.map((m, i) => ({ ...m, state: i === 1 ? "killed" : "waiting" })),
    tasks: [{ seq: 15, label: "Patch application", status: "blocked" }],
  };
  findRefreshButton(treeDone).props.onPress();
  await wait(60);
  const treeError = spec.render({ reducedMotion: false }, { width: 400, height: 760 });
  assert.equal(walk(treeError, (n) => n.kind === "text" && textOf(n) === "error").length, 1, "error status pill");
  assert.equal(walk(treeError, (n) => n.kind === "text" && textOf(n) === "Reconnect").length, 1, "Reconnect primary text present");
  assert.ok(walk(treeError, (n) => n.kind === "text" && textOf(n) === "BLK_TASK_15").length === 1, "blocked badge shows BLK_TASK_15");
  assert.equal(walk(treeError, (n) => n.kind === "text" && /FAILED/.test(textOf(n))).length, 0, "blocked task must not say FAILED");
  const errorSimBtn = walk(treeError, (n) => n.props && n.props.key === "sb-amo-sim")[0];
  assert.ok(errorSimBtn && typeof errorSimBtn.props.onPress === "function", "sim/action button present in error mode");
  errorSimBtn.props.onPress();
  await wait(30);

  // 3b. Active board with retired/killed workers and blocked tasks stays running (not error).
  const freshAt = Date.now() - 30 * 1000;
  snapshot = {
    ...snapshot,
    board: { ...snapshot.board, status: "running", objective: "Active merge train" },
    members: [
      { name: "coordinator", role: "coordinator", state: "working", lastActiveAt: freshAt },
      { name: "old-worker", role: "worker", state: "killed", lastActiveAt: freshAt - 600000 },
      { name: "fading-worker", role: "worker", state: "stopped", lastActiveAt: Date.now() - 5000 },
      { name: "new-worker", role: "worker", state: "working", lastActiveAt: freshAt },
    ],
    tasks: [
      { seq: 4, label: "Replaced worker task", status: "blocked" },
      { seq: 12, label: "Active task", status: "assigned" },
    ],
  };
  findRefreshButton(treeError).props.onPress();
  await wait(60);
  const treeActiveWithKilled = spec.render({ reducedMotion: false }, { width: 400, height: 760 });
  assert.equal(walk(treeActiveWithKilled, (n) => n.kind === "text" && textOf(n) === "running").length, 1, "active board with killed/blocked renders running");
  assert.ok(walk(treeActiveWithKilled, (n) => n.kind === "text" && textOf(n) === "BLOBS.CREW // ACTIVE").length === 1, "active hub eyebrow despite killed worker");
  assert.equal(walk(treeActiveWithKilled, (n) => n.kind === "text" && /FAILED/.test(textOf(n))).length, 0, "active board never shows FAILED");

  // 4. Idle / hibernating (no board) still renders the crew with sleeping blobs.
  snapshot = { board: null, empty: true, members: [], posts: [], tasks: [], claims: [], graph: [], boardUrl: "" };
  findRefreshButton(treeError).props.onPress();
  await wait(60);
  const treeIdle = spec.render({ reducedMotion: false }, { width: 400, height: 760 });
  assert.equal(walk(treeIdle, (n) => n.kind === "text" && textOf(n) === "idle").length, 1, "idle status pill");
  assert.ok(shapesOf(treeIdle).length > 20, "idle crew canvas rendered");
  assert.ok(walk(treeIdle, (n) => n.kind === "text" && textOf(n) === "BLOBS.CREW // HIBERNATING").length === 1, "hibernating hub eyebrow");

  // 4b. Board whose "working" members are stale (>20m old) settles to idle instead of fake-working.
  const staleAt = Date.now() - 25 * 60 * 1000;
  snapshot = {
    board: { id: "stale-board", title: "Old Hive", objective: "Old work", status: "running" },
    members: [
      { name: "coordinator", role: "coordinator", state: "working", lastActiveAt: staleAt },
      { name: "alice", role: "worker", state: "working", lastActiveAt: staleAt },
    ],
    posts: [{ boardSeq: 1, authorName: "coordinator", kind: "brief", body: "old" }],
    tasks: [],
    claims: [],
    graph: [],
    boardUrl: "",
  };
  findRefreshButton(treeIdle).props.onPress();
  await wait(60);
  const treeStale = spec.render({ reducedMotion: false }, { width: 400, height: 760 });
  assert.equal(walk(treeStale, (n) => n.kind === "text" && textOf(n) === "idle").length, 1, "stale working board renders idle");
  assert.ok(walk(treeStale, (n) => n.kind === "text" && textOf(n) === "BLOBS.CREW // HIBERNATING").length === 1, "stale working board hibernates");

  // Reset to empty idle before hit-target click check.
  snapshot = { board: null, empty: true, members: [], posts: [], tasks: [], claims: [], graph: [], boardUrl: "" };
  findRefreshButton(treeStale).props.onPress();
  await wait(60);
  spec.render({ reducedMotion: false }, { width: 400, height: 760 });

  // 5. Blob hit target wakes a blob and shows a speech bubble.
  const idleHits = walk(treeIdle, (n) => n.kind === "box" && String(n.props.key || "").startsWith("sb-blob-hit-"));
  assert.ok(idleHits.length >= 1, "idle blob hit targets present");
  idleHits[0].props.onPress();
  const treeAfterClick = spec.render({ reducedMotion: false }, { width: 400, height: 760 });
  assert.ok(
    walk(treeAfterClick, (n) => n.kind === "text" && String(n.props.key || "").includes("bubble-text")).length === 1,
    "blob click triggers speech bubble",
  );
  const clickShapes = shapesOf(treeAfterClick);
  assert.ok(clickShapes.some((s) => s.kind === "polygon" && s.fill === "#FDE68A"), "woke blob shows sparkle stars");

  // Reduced motion freezes animation (identical overlay shapes across renders).
  const treeReduced = spec.render({ reducedMotion: true }, { width: 400, height: 760 });
  const reducedShapes = shapesOf(treeReduced);
  await wait(120);
  const treeReduced2 = spec.render({ reducedMotion: true }, { width: 400, height: 760 });
  assert.deepEqual(reducedShapes, shapesOf(treeReduced2), "reduced motion freezes blob animation");

  // 6. Verify Open Full Board / Web controls stay removed and native overlay renders cleanly.
  assert.equal(walk(treeReduced, (n) => n.kind === "text" && /Open Full Board|Open in Browser/i.test(textOf(n))).length, 0, "no full board / browser links");
  assert.equal(walk(treeReduced, (n) => n.props && n.props.key === "sb-amo-web-btn").length, 0, "no Web button");

  assert.ok(globalSlot && globalSlot.at === "window.overlay", "window.overlay slot registered");
  const globalTree = globalSlot.render({ reducedMotion: false }, { width: 1200, height: 800 });
  const globalCanvases = walk(globalTree, (n) => n.kind === "canvas");
  assert.equal(globalCanvases.length, 1, "global overlay canvas rendered");
  assert.deepEqual(globalCanvases[0].props.viewBox, [1200, 800], "global overlay viewBox matches window size");
  assert.ok((globalCanvases[0].props.shapes || []).some((sh) => sh.kind === "path" && typeof sh.d === "string" && sh.d.includes("C")), "global overlay draws blobs");

  assert.ok(refreshCount >= 2, "contrib.Refresh called after polls");
  console.log("GUI_SMOKE_OK canvases=" + calls.canvas.length + " shapes=" + shapes.length + "/" + doneShapes.length);
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
