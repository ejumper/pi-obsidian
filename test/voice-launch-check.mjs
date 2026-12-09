// 0.5.39 regression check — the voice-session launcher: the "Open voice
// session" command and the obsidian://pi-obsidian?action=voice deep link both
// open a FRESH tab with a new session on the default machine in its default
// dir and arm voice mode. Drives the REAL built bundle against the stub; the
// voice subsystem itself is covered by voice-mode-check, so the view seam
// (armVoice) is spied here.
//
// Usage: npm run check                      (builds first)
//        node test/voice-launch-check.mjs   (uses existing dist/main.js)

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

const calls = [];
const appStub = {
  vault: {
    adapter: { read: async () => { throw new Error("stub: no vault files"); } },
    configDir: ".obsidian",
  },
  workspace: {
    on: () => ({}),
    getLeavesOfType: () => [],
    iterateRootLeaves: () => {},
    activeLeaf: null,
    revealLeaf: () => {},
    onLayoutReady: (fn) => fn(),
    getLeaf: (mode) => {
      calls.push(["getLeaf", mode]);
      return leaf;
    },
  },
};
const leaf = {
  view: null,
  setViewState: async (state) => {
    calls.push(["setViewState", state.type]);
    leaf.view = plugin.__views["pi-chat"](leaf);
  },
};
const plugin = new PiPlugin(appStub, { version: "test", id: "pi-obsidian" });
await plugin.onload();
plugin.getClient = () => ({
  baseUrl: "http://machine.test",
  getHome: async () => ({ home: "/home/test", jumperpediaHome: "/home/test/HalfaCloud/Jumperpedia" }),
  getModels: async () => ({ models: {}, modelList: [], defaultModel: null, thinkingLevels: {}, thinkingLevelMaps: {} }),
});

// Spy seam: the launcher drives view lifecycle methods — record instead of
// booting the voice subsystem (covered by voice-mode-check).
const realFactory = plugin.__views["pi-chat"];
plugin.__views["pi-chat"] = (leafArg) => {
  const v = realFactory(leafArg);
  v.setInstance = (id) => calls.push(["setInstance", id]);
  v.prepareNewSession = (cwd) => calls.push(["prepare", cwd]);
  v.armVoice = async () => calls.push(["armVoice"]);
  return v;
};

const shape = (from) => calls.slice(from).map((c) => c[0]);

// 1 — the command exists and launches the full chain.
{
  const cmd = (plugin._commands ?? []).find((c) => c.id === "open-voice-session");
  ok(!!cmd && cmd.name === "Open voice session",
    `"Open voice session" command registered (got ${JSON.stringify(cmd?.name ?? null)})`);
  const from = calls.length;
  await cmd.callback();
  await new Promise((r) => setTimeout(r, 20));
  const seq = shape(from);
  ok(seq.includes("getLeaf") && calls.slice(from).some((c) => c[0] === "getLeaf" && c[1] === "tab"),
    "launches in a FRESH tab (getLeaf('tab'))");
  ok(seq.includes("setViewState"), "the new tab gets the pi chat view");
  const inst = calls.slice(from).find((c) => c[0] === "setInstance");
  ok(inst?.[1] === "instance-1", `binds the DEFAULT machine (got ${inst?.[1]})`);
  const prep = calls.slice(from).find((c) => c[0] === "prepare");
  ok(typeof prep?.[1] === "string" && prep[1].length > 0,
    `prepares a new session in the default cwd (got ${prep?.[1]})`);
  ok(seq.includes("armVoice"), "arms voice mode after the session is staged");
}

// 2 — the deep link runs the chain for ANY params shape: Obsidian reserves
// params.action for the URI action itself ("pi-obsidian"), so a same-named
// query key can never carry meaning (the 0.5.40 lesson) — the action name IS
// the payload.
{
  const handler = plugin._protocolHandlers?.["pi-obsidian"];
  ok(typeof handler === "function", "obsidian://pi-obsidian handler registered");
  for (const params of [{ action: "pi-obsidian" }, { action: "voice" }, { do: "voice" }, {}]) {
    const from = calls.length;
    await handler(params);
    await new Promise((r) => setTimeout(r, 20));
    const seq = shape(from);
    ok(seq.includes("getLeaf") && seq.includes("armVoice"),
      `dispatches for params ${JSON.stringify(params)} (got ${JSON.stringify(seq)})`);
  }
}

console.log(failures === 0 ? "voice-launch checks: all green" : `voice-launch checks: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
