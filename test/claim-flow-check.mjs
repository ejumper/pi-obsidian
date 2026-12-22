// PHASE-21 regression check — session claim (terminal handoff):
//  1. terminal owner + Yes + runWasCut → terminal claimed, session opens,
//     "continue working" auto-sends (the cut run keeps its momentum);
//  2. Yes + NOT runWasCut (idle terminal) → opens, NO auto message;
//  3. No (or dismiss) → nothing opens — the terminal keeps the session;
//  4. the claim fails → nothing opens (the one-owner invariant);
//  5. no owner → opens with no modal and no claim;
//  6. send backstop: the bridge's spawn gate refuses (claimRequired) → modal →
//     claim → the send RETRIES and lands; declined → the draft comes back.
//  7. every step is visible: the "finishing turn" loader is up during the
//     claim and gone after.
// Drives the REAL built bundle against the stub.
//
// Usage: npm run check           (builds first)
//        node test/claim-flow-check.mjs   (uses existing dist/main.js)

import { createRequire, Module } from "node:module";

const stub = await import("./obsidian-stub.mjs");
const origLoad = Module._load;
Module._load = (id, parent, isMain) => (id === "obsidian" ? stub : origLoad(id, parent, isMain));
const require = createRequire(import.meta.url);
let failures = 0;
const ok = (cond, label) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) failures++;
};

const bundle = require("../dist/main.js");
const PiPlugin = bundle.default ?? bundle;
const appStub = {
  vault: { adapter: { read: async () => { throw new Error("stub: no vault files"); } } },
  workspace: {
    on: () => ({}),
    getLeavesOfType: () => [],
    iterateRootLeaves: () => {},
    getLeaf: () => ({}),
    activeLeaf: null,
    revealLeaf: () => {},
  },
};
const plugin = new PiPlugin(appStub, { version: "test", id: "pi-obsidian" });
await plugin.onload();
plugin.settings.includeMentions = false;

// Mutable fake client — each scenario points the impls where it needs them.
const sessionDetail = {
  live: false,
  filePath: "/tmp/claim.jsonl",
  leafId: null,
  tree: null,
  context: { entryIds: [], messages: [] },
  info: { cwd: "/tmp", name: "claimed", firstMessage: "" },
};
let ownerImpl = async () => ({ state: "none" });
let claimImpl = async () => ({ killed: true, runWasCut: false });
let sendImpl = async () => ({ data: null });
const openCalls = [];
const claimCalls = [];
const sendCalls = [];
const client = {
  baseUrl: "http://machine.test",
  getModels: async () => ({ models: {}, modelList: [], defaultModel: null, thinkingLevels: {}, thinkingLevelMaps: {} }),
  getSession: async (id) => {
    openCalls.push(id);
    return sessionDetail;
  },
  getSessionOwner: async (id) => {
    openCalls.push(`owner:${id}`);
    return ownerImpl(id);
  },
  claimSession: async (id) => {
    claimCalls.push(id);
    return claimImpl(id);
  },
  getState: async () => ({ running: false }),
  sendCommand: async (...args) => {
    sendCalls.push(args);
    return sendImpl(...args);
  },
};
plugin.getClient = () => client;

const makeView = () => plugin.__views["pi-chat"]({ app: appStub, updateHeader() {} });
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const promptsSent = () =>
  sendCalls.filter(([, cmd]) => cmd?.type === "prompt").map(([, cmd]) => cmd.message);
const reset = () => {
  openCalls.length = 0;
  claimCalls.length = 0;
  sendCalls.length = 0;
  ownerImpl = async () => ({ state: "none" });
  claimImpl = async () => ({ killed: true, runWasCut: false });
  sendImpl = async () => ({ data: null });
};

// 1 — owner + Yes + runWasCut: claim, open, auto-resume.
{
  reset();
  const v = makeView();
  await v.open();
  v.getStore().ensureConnected = async () => {}; // no SSE in the stub
  v.askClaimTerminal = async () => true;
  ownerImpl = async () => ({ state: "live", pid: 4242 });
  claimImpl = async () => ({ killed: true, runWasCut: true });
  v.openSessionById("ses_claim1");
  await tick(60);
  ok(claimCalls.includes("ses_claim1"), "runWasCut: terminal claimed");
  ok(openCalls.some((c) => c === "ses_claim1"), "runWasCut: session opened");
  ok(promptsSent().includes("continue working"), "runWasCut: \"continue working\" auto-sent");
  await v.close();
}

// 2 — owner + Yes + NOT runWasCut (idle terminal): open, no auto message.
{
  reset();
  const v = makeView();
  await v.open();
  v.getStore().ensureConnected = async () => {}; // no SSE in the stub
  v.askClaimTerminal = async () => true;
  ownerImpl = async () => ({ state: "live", pid: 4242 });
  claimImpl = async () => ({ killed: true, runWasCut: false });
  v.openSessionById("ses_claim2");
  await tick(60);
  ok(claimCalls.includes("ses_claim2"), "idle terminal: claimed");
  ok(openCalls.some((c) => c === "ses_claim2"), "idle terminal: session opened");
  ok(!promptsSent().includes("continue working"), "idle terminal: NO confusing auto message");
  await v.close();
}

// 3 — No: nothing opens, nothing claims.
{
  reset();
  const v = makeView();
  await v.open();
  v.askClaimTerminal = async () => false;
  ownerImpl = async () => ({ state: "live", pid: 4242 });
  v.openSessionById("ses_claim3");
  await tick(60);
  ok(claimCalls.length === 0, "declined: terminal not touched");
  ok(!openCalls.some((c) => c === "ses_claim3"), "declined: session NOT opened");
  await v.close();
}

// 4 — claim fails: nothing opens (invariant).
{
  reset();
  const v = makeView();
  await v.open();
  v.askClaimTerminal = async () => true;
  ownerImpl = async () => ({ state: "live", pid: 4242 });
  claimImpl = async () => { throw new Error("could not kill terminal process 4242"); };
  v.openSessionById("ses_claim4");
  await tick(60);
  ok(claimCalls.includes("ses_claim4"), "claim failure: claim attempted");
  ok(!openCalls.some((c) => c === "ses_claim4"), "claim failure: session NOT opened");
  await v.close();
}

// 5 — no owner: opens with no modal and no claim.
{
  reset();
  const v = makeView();
  await v.open();
  let modalCalls = 0;
  v.askClaimTerminal = async () => { modalCalls++; return true; };
  ownerImpl = async () => ({ state: "none" });
  v.openSessionById("ses_claim5");
  await tick(60);
  ok(modalCalls === 0, "no owner: no modal");
  ok(claimCalls.length === 0, "no owner: no claim");
  ok(openCalls.some((c) => c === "ses_claim5"), "no owner: session opened");
  await v.close();
}

// 6a — send backstop: claimRequired → modal → claim → retry lands.
{
  reset();
  const v = makeView();
  await v.open();
  const store = v.getStore();
  store.ensureConnected = async () => {};
  store.update({ sessionId: "ses_send", cwd: "/home/test", loading: false });
  v.askClaimTerminal = async () => true;
  claimImpl = async () => ({ killed: true, runWasCut: true });
  let attempts = 0;
  sendImpl = async () => {
    attempts++;
    if (attempts === 1) throw Object.assign(new Error("Session is live in a terminal"), { claimRequired: true });
    return { data: null };
  };
  const sent = await store.sendPrompt("hello from the phone");
  await tick();
  ok(sent === true, "send backstop: retried send lands");
  ok(attempts === 2, "send backstop: exactly one retry after the claim");
  ok(claimCalls.includes("ses_send"), "send backstop: terminal claimed");
  ok(!promptsSent().includes("continue working"),
    "send backstop: the user's message is the continuation (no auto message)");
  await v.close();
}

// 6b — send backstop declined: the draft returns to the composer.
{
  reset();
  const v = makeView();
  await v.open();
  const store = v.getStore();
  store.ensureConnected = async () => {};
  store.update({ sessionId: "ses_send2", cwd: "/home/test", loading: false });
  v.askClaimTerminal = async () => false;
  sendImpl = async () => {
    throw Object.assign(new Error("Session is live in a terminal"), { claimRequired: true });
  };
  v.inputEl.value = "keep me, I am precious";
  await v.sendCurrent();
  await tick();
  ok(v.inputEl.value === "keep me, I am precious",
    `send backstop declined: draft restored (got ${JSON.stringify(v.inputEl.value)})`);
  ok(claimCalls.length === 0, "send backstop declined: terminal untouched");
  await v.close();
}

// 7 — visibility: the "finishing turn" loader is up during the claim, gone after.
{
  reset();
  const v = makeView();
  await v.open();
  v.askClaimTerminal = async () => true;
  ownerImpl = async () => ({ state: "live", pid: 4242 });
  claimImpl = () => new Promise((r) => setTimeout(() => r({ killed: true, runWasCut: false }), 80));
  v.openSessionById("ses_claim7");
  await tick(15);
  ok(v.loaderTextEl.textContent === "finishing turn",
    `loader during claim reads "finishing turn" (got ${JSON.stringify(v.loaderTextEl.textContent)})`);
  ok(v.loaderEl.style.display === "", "loader visible during the claim");
  await tick(150);
  ok(v.loaderTextEl.textContent === "loading", "loader text restored after the claim");
  ok(v.loaderEl.style.display === "none", "loader hidden after the claim settles");
  await v.close();
}

// 8 — compact() routes through sendWithClaimRetry on 409 claimRequired.
{
  reset();
  const v = makeView();
  await v.open();
  const store = v.getStore();
  store.update({ sessionId: "ses_compact_claim", cwd: "/home/test", loading: false });
  v.askClaimTerminal = async () => true;
  claimImpl = async () => ({ killed: true, runWasCut: false });
  let compactAttempts = 0;
  sendImpl = async (_sid, cmd) => {
    if (cmd.type === "compact") {
      compactAttempts++;
      if (compactAttempts === 1) {
        throw Object.assign(new Error("Session is live in a terminal"), { claimRequired: true });
      }
      return { data: { tokensBefore: 1000, estimatedTokensAfter: 200 } };
    }
    return { data: null };
  };
  await store.compact();
  ok(compactAttempts === 2 && claimCalls.includes("ses_compact_claim"),
    "compact() claims terminal and retries once on claimRequired");
  await v.close();
}

// 9 — late message_end commits final reply in a single update without reviving waiting_model.
{
  reset();
  const v = makeView();
  await v.open();
  const store = v.getStore();
  store.update({ sessionId: "ses_late", agentRunning: false, live: false, agentPhase: null, messages: [] });
  let listenerFires = 0;
  const unsub = store.subscribe(() => { listenerFires++; });
  store.handleFrame({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "late final" }] },
  });
  unsub();
  ok(listenerFires === 1, `late message_end fires subscribers once (got ${listenerFires})`);
  ok(store.state.agentPhase === null, `late message_end keeps agentPhase null (got ${JSON.stringify(store.state.agentPhase)})`);
  ok(store.state.messages.length === 1, "late message_end still commits the assistant message");
  await v.close();
}

console.log(failures ? `\n${failures} FAILURES` : "ALL PASS");
process.exit(failures ? 1 : 0);
