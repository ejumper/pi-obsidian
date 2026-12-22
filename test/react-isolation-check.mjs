// Phase 2 regression check — React Context isolation across concurrent tabs,
// MarkdownBody Component lifecycle + streaming throttle, and user-bubble CSS
// containment reset (the terminal.halfab.net 1-letter-per-line collapse fix).

import fs from "node:fs";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });

const { createRequire, Module } = await import("node:module");
const stub = await import("./obsidian-stub.mjs");

globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.MutationObserver = dom.window.MutationObserver;
globalThis.ResizeObserver = dom.window.ResizeObserver ?? globalThis.ResizeObserver;
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame?.bind(dom.window) ?? ((fn) => setTimeout(fn, 16));
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame?.bind(dom.window) ?? clearTimeout;

const proto = dom.window.HTMLElement.prototype;
const tokens = (cs) => cs.flatMap((c) => String(c).split(/\s+/)).filter(Boolean);
proto.createEl = function (tag, o = {}) {
  const el = document.createElement(tag);
  if (typeof o === "string") el.textContent = o;
  else {
    if (o.cls) tokens(Array.isArray(o.cls) ? o.cls : [o.cls]).forEach((c) => el.classList.add(c));
    if (o.text !== undefined) el.textContent = o.text;
    if (o.type) el.setAttribute("type", o.type);
    if (o.value !== undefined) el.value = o.value;
    if (o.placeholder) el.setAttribute("placeholder", o.placeholder);
    if (o.attr) for (const [k, v] of Object.entries(o.attr)) el.setAttribute(k, v);
  }
  this.appendChild(el);
  return el;
};
proto.createDiv = function (o) { return this.createEl("div", o); };
proto.createSpan = function (o) { return this.createEl("span", o); };
proto.empty = function () { this.replaceChildren(); };
proto.addClass = function (...cs) { this.classList.add(...tokens(cs)); };
proto.removeClass = function (...cs) { this.classList.remove(...tokens(cs)); };
proto.toggleClass = function (c, on) { this.classList.toggle(c, on); };
proto.setText = function (v) { this.textContent = String(v); };
proto.getText = function () { return this.textContent; };
proto.setAttr = function (k, v) { this.setAttribute(k, v); };
proto.isShown = function () { return true; };
Object.defineProperty(proto, "attrs", {
  get() {
    if (!this._attrs) this._attrs = {};
    return this._attrs;
  },
});

const makeEl = proto.createEl;
stub.FakeElement.prototype.createEl = function (tag, o) {
  return makeEl.call({ appendChild: (n) => { this.children.push(n); return n; } }, tag, o);
};
stub.FakeElement.prototype.createDiv = function (o) { return this.createEl("div", o); };
stub.FakeElement.prototype.createSpan = function (o) { return this.createEl("span", o); };

// Instrument Component load/unload and MarkdownRenderer.render.
let compLoads = 0;
let compUnloads = 0;
let markdownRenders = 0;
const origLoadMethod = stub.Component.prototype.load;
const origUnloadMethod = stub.Component.prototype.unload;
stub.Component.prototype.load = function () {
  if (!(this instanceof stub.View) && !(this instanceof stub.Plugin) && !(this instanceof stub.Modal)) {
    compLoads++;
  }
  return origLoadMethod.call(this);
};
stub.Component.prototype.unload = function () {
  const wasLoaded = this._loaded;
  const res = origUnloadMethod.call(this);
  if (wasLoaded && !(this instanceof stub.View) && !(this instanceof stub.Plugin) && !(this instanceof stub.Modal)) {
    compUnloads++;
  }
  return res;
};
stub.MarkdownRenderer.render = async (_app, md, el) => {
  markdownRenders++;
  el.textContent = md;
};

// Intercept fetch for deferred ThinkingBlock checks.
const fetchedUrls = [];
globalThis.fetch = async (url) => {
  const u = String(url);
  fetchedUrls.push(u);
  return {
    ok: true,
    status: 200,
    json: async () => ({ thinking: `thought-from-${u.split("/api/")[0]}` }),
  };
};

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
  vault: { adapter: { read: async () => { throw new Error("stub"); } } },
  workspace: {
    on: () => ({}),
    getLeavesOfType: () => [],
    iterateRootLeaves: () => {},
    activeLeaf: null,
    revealLeaf: () => {},
  },
};
const plugin = new PiPlugin(appStub, { version: "test", id: "pi-obsidian" });
await plugin.onload();
plugin.getClient = () => ({ baseUrl: "http://machine.test", getModels: async () => ({ models: {} }) });

const view = plugin.__views["pi-chat"]({ app: appStub, updateHeader() {} });
await view.open();
const Renderer = Object.getPrototypeOf(view.transcript).constructor;
await view.close();

const flush = (ms = 40) => new Promise((r) => setTimeout(r, ms));

const makeSpeak = (tag) => {
  const calls = [];
  return {
    calls,
    speak(id, text) { calls.push({ tag, id, text }); },
    stop() { calls.push({ tag, stop: true }); },
    subscribe() { return () => {}; },
  };
};

const makeUnits = (text) => [
  {
    kind: "message",
    tag: "plain",
    key: "u1",
    entryId: "e-user",
    message: {
      role: "user",
      content: [{ type: "text", text: `User says ${text}` }],
      timestamp: 1,
    },
  },
  {
    kind: "message",
    tag: "plain",
    key: "a1",
    entryId: "e-asst",
    message: {
      role: "assistant",
      provider: "anthropic",
      model: "claude",
      content: [
        { type: "thinking", thinking: "", deferred: true },
        { type: "text", text: `Reply ${text}` },
      ],
      timestamp: 2,
    },
  },
];

// 1 & 2 — Two concurrent roots on different machines + different SpeakControllers.
{
  const hostA = document.createElement("div");
  const hostB = document.createElement("div");
  document.body.append(hostA, hostB);

  const speakA = makeSpeak("A");
  const speakB = makeSpeak("B");

  const rA = new Renderer(hostA, { app: appStub, sourcePath: "/a" });
  const rB = new Renderer(hostB, { app: appStub, sourcePath: "/b" });

  // Render A first, then B second (historically B overwrote all module globals).
  await Promise.all([
    new Promise((resolve) =>
      rA.update({
        units: makeUnits("alpha"),
        streaming: null,
        modelNames: {},
        cwd: "/tmp",
        sessionId: "shared-sess",
        apiBase: "http://machine-a.test",
        speak: speakA,
        onRendered: resolve,
      }),
    ),
    new Promise((resolve) =>
      rB.update({
        units: makeUnits("beta"),
        streaming: null,
        modelNames: {},
        cwd: "/tmp",
        sessionId: "shared-sess",
        apiBase: "http://machine-b.test",
        speak: speakB,
        onRendered: resolve,
      }),
    ),
  ]);
  await flush(20);

  // Click "Read" on Root A even though Root B rendered more recently.
  const readBtnA = Array.from(hostA.querySelectorAll("button")).find((b) =>
    (b.textContent ?? "").includes("Read"),
  );
  ok(Boolean(readBtnA), "Root A rendered a Read button");
  readBtnA?.click();
  ok(speakA.calls.length === 1 && speakA.calls[0].id === "e-asst", "clicking Read on Root A invokes Root A's SpeakController");
  ok(speakB.calls.length === 0, "Root B's SpeakController was not invoked");

  // Click deferred "Thinking" on Root A and Root B (with identical sessionId/entryId/blockIndex).
  const thinkBtnA = Array.from(hostA.querySelectorAll("button")).find((b) =>
    (b.textContent ?? "").includes("Thinking"),
  );
  const thinkBtnB = Array.from(hostB.querySelectorAll("button")).find((b) =>
    (b.textContent ?? "").includes("Thinking"),
  );
  thinkBtnA?.click();
  await flush(30);
  ok(
    fetchedUrls.length === 1 && fetchedUrls[0].startsWith("http://machine-a.test/api/sessions/shared-sess/"),
    `Root A deferred thinking fetched from machine A (got ${fetchedUrls[0]})`,
  );
  ok((hostA.textContent ?? "").includes("thought-from-http://machine-a.test"), "Root A rendered machine A's thinking text");

  ok(Boolean(thinkBtnB), "Root B rendered a Thinking button");
  thinkBtnB?.click();
  await flush(30);
  ok(
    fetchedUrls.length === 2 && fetchedUrls[1].startsWith("http://machine-b.test/api/sessions/shared-sess/"),
    `Root B deferred thinking fetched from machine B without cross-machine cache collision (got ${fetchedUrls[1]})`,
  );

  // Check user-bubble class list (no .markdown-preview-view).
  const userMd = hostA.querySelector(".markdown-body.markdown-user-message");
  ok(Boolean(userMd), "user bubble renders .markdown-body.markdown-user-message");
  ok(
    userMd && !userMd.classList.contains("markdown-preview-view"),
    "user bubble does not carry .markdown-preview-view",
  );
  ok(
    userMd?.parentElement?.style.color === "var(--pi-user-text)",
    `user bubble sets theme-safe text color var(--pi-user-text) (got ${userMd?.parentElement?.style.color})`,
  );

  rA.unmount();
  rB.unmount();
  hostA.remove();
  hostB.remove();
}

// 3 — MarkdownBody Component lifecycle & streaming throttle.
{
  await flush(30);
  const loadsBefore = compLoads;
  const unloadsBefore = compUnloads;
  const rendersBefore = markdownRenders;

  const host = document.createElement("div");
  document.body.appendChild(host);
  const r = new Renderer(host, { app: appStub, sourcePath: "/s" });

  // Stream 10 rapid token updates within ~20ms.
  for (let i = 1; i <= 10; i++) {
    r.update({
      units: [],
      streaming: {
        role: "assistant",
        provider: "anthropic",
        model: "claude",
        content: [{ type: "text", text: "token ".repeat(i) }],
      },
      modelNames: {},
      cwd: "/tmp",
      sessionId: "s-stream",
      apiBase: "http://machine-a.test",
    });
  }
  await flush(25);
  const midRenders = markdownRenders - rendersBefore;
  ok(
    midRenders >= 1 && midRenders <= 2,
    `rapid streaming tokens are throttled (10 updates produced ${midRenders} MarkdownRenderer call(s) in 25ms)`,
  );

  // Flip streaming off with final message — flushes immediately.
  r.update({
    units: [
      {
        kind: "message",
        tag: "plain",
        key: "done",
        entryId: "e-done",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude",
          content: [{ type: "text", text: "final complete text" }],
        },
      },
    ],
    streaming: null,
    modelNames: {},
    cwd: "/tmp",
    sessionId: "s-stream",
    apiBase: "http://machine-a.test",
  });
  await flush(30);
  ok((host.textContent ?? "").includes("final complete text"), "stream end flushes final markdown immediately");

  // Update completed text once more, then unmount: every loaded Component must be unloaded.
  r.update({
    units: [
      {
        kind: "message",
        tag: "plain",
        key: "done2",
        entryId: "e-done",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude",
          content: [{ type: "text", text: "updated complete text" }],
        },
      },
    ],
    streaming: null,
    modelNames: {},
    cwd: "/tmp",
    sessionId: "s-stream",
    apiBase: "http://machine-a.test",
  });
  await flush(30);
  ok(compUnloads > unloadsBefore, "updating MarkdownBody unloads previous child Component");

  r.unmount();
  await flush(20);
  const totalLoaded = compLoads - loadsBefore;
  const totalUnloaded = compUnloads - unloadsBefore;
  ok(
    totalLoaded > 0 && totalLoaded === totalUnloaded,
    `every MarkdownBody Component was unloaded on update/unmount (loaded=${totalLoaded}, unloaded=${totalUnloaded})`,
  );
  host.remove();
}

// 4 — CSS containment reset on .pi-transcript-react .markdown-body.
{
  const css = fs.readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  const blockMatch = css.match(/\.pi-transcript-react\s+\.markdown-body\s*\{([^}]*)\}/);
  const body = blockMatch ? blockMatch[1] : "";
  ok(
    /container-type\s*:\s*normal\s*!important/.test(body),
    "styles.css resets container-type: normal !important on .pi-transcript-react .markdown-body",
  );
  ok(
    /body\.theme-dark\s*\{[\s\S]*?--pi-surface:\s*#343434/.test(css) &&
      /body\.theme-light\s*\{[\s\S]*?--pi-surface:\s*#e6e6e8/.test(css),
    "styles.css defines --pi-* theme tokens for both .theme-dark and .theme-light",
  );
}

console.log(failures === 0 ? "react-isolation-check: all green" : `react-isolation-check: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
