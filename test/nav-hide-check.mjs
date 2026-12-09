// 0.5.38 regression check — the mobile navbar hide (`is-hidden-nav`): claimed
// while a pi tab is on screen, re-asserted against the app's own nav-state
// toggles, released when the last view goes away, and never stolen from a
// hide that pre-existed. Drives the REAL built bundle against the stub.
//
// Usage: npm run check                      (builds first)
//        node test/nav-hide-check.mjs      (uses existing dist/main.js)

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
plugin.getClient = () => ({
  baseUrl: "http://machine.test",
  getModels: async () => ({ models: {}, modelList: [], defaultModel: null, thinkingLevels: {}, thinkingLevelMaps: {} }),
});

const makeView = () => plugin.__views["pi-chat"]({ app: appStub, updateHeader() {} });
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const has = () => document.body.classList.contains("is-hidden-nav");

// 1 — open claims the hide; the last close releases it.
{
  const v = makeView();
  await v.open();
  await tick(300); // the first geometry tick claims
  ok(has(), "pi tab on screen hides the mobile navbar");
  await v.close();
  ok(!has(), "the pi tab closing brings the navbar back");
}

// 2 — the loop re-asserts against the app's own nav-state toggles.
{
  const v = makeView();
  await v.open();
  await tick(300);
  document.body.classList.remove("is-hidden-nav"); // the app re-shows the bar
  await tick(300);
  ok(has(), "the geometry loop re-asserts the hide mid-session");
  await v.close();
}

// 3 — a hide that pre-existed is not ours to remove.
{
  document.body.classList.add("is-hidden-nav"); // the app hid it first (immersive)
  const v = makeView();
  await v.open();
  await tick(300);
  await v.close();
  ok(has(), "a pre-existing hide survives our release");
  document.body.classList.remove("is-hidden-nav");
}

// 4 — claims are counted across pi tabs.
{
  const a = makeView();
  const b = makeView();
  await a.open();
  await b.open();
  await tick(300);
  ok(has(), "both pi tabs claim the hide");
  await a.close();
  await tick(300);
  ok(has(), "one tab closing keeps the hide while another is on screen");
  await b.close();
  ok(!has(), "the last tab closing releases the hide");
}

console.log(failures === 0 ? "nav-hide checks: all green" : `nav-hide checks: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
