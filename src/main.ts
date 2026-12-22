import { MarkdownView, Menu, Notice, Plugin, type WorkspaceLeaf } from "obsidian";
import { PiClient } from "./api/client";
import { DEFAULT_SETTINGS, PiSettingTab, type PiInstance, type PiSettings } from "./settings";
import type { AgentStore } from "./state/agent-store";
import { resolveNewSessionCwd as resolveCwdChain } from "./state/paths";
import { ChatView, VIEW_TYPE_PI_CHAT } from "./views/ChatView";
import { PanelView, VIEW_TYPE_PI_PANEL } from "./views/PanelView";

// Injected at build time (esbuild define) — short git hash.
declare const __BUILD_ID__: string;
export const BUILD_ID: string = typeof __BUILD_ID__ !== "undefined" ? __BUILD_ID__ : "dev";

// Convention layout (see PLAN/OVERVIEW.md):
//   src/api/     transport (REST client, SSE reader)
//   src/state/   protocol state store (ported useAgentSession logic)
//   src/views/   Obsidian views
//   src/settings.ts  plugin settings tab

const STORAGE_LAST_INSTANCE_KEY = "pi-obsidian:lastUsedInstanceId";
const STORAGE_LAST_CWD_KEY = "pi-obsidian:lastCwd";

export default class PiPlugin extends Plugin {
  settings: PiSettings = DEFAULT_SETTINGS;
  client: PiClient = new PiClient(DEFAULT_SETTINGS.instances[0].baseUrl);
  /** Per-instance client cache, keyed by instance id (rebuilt lazily). */
  private clients = new Map<string, PiClient>();
  /** The most recently active chat view (T41) — panel/ribbon/commands target it. */
  private activeChatView: ChatView | null = null;
  /** In-memory fallback for transient device-local state when localStorage is unavailable. */
  private localState = new Map<string, string>();

  async onload(): Promise<void> {
    try {
      await this.loadSettings();
      this.clients.clear();
      this.client = this.getClient(null);

    this.registerView(VIEW_TYPE_PI_CHAT, (leaf) => this.createChatView(leaf));
    this.registerView(VIEW_TYPE_PI_PANEL, (leaf) => new PanelView(leaf, this));
    this.addSettingTab(new PiSettingTab(this.app, this));

    // Track the most recently active chat view — the panel and the commands
    // act through it instead of a singleton (T41).
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        const view = leaf?.view;
        if (
          view instanceof ChatView &&
          view.getViewType() === VIEW_TYPE_PI_CHAT &&
          "store" in view
        ) {
          this.activeChatView = view;
        }
      })
    );

    // Deep link (0.5.39/0.5.40): obsidian://pi-obsidian — Key Mapper's volume
    // long-press target. The launcher icon sends MAIN/LAUNCHER and never
    // reaches the handler, so a plain open stays plain. The action NAME is the
    // payload: ObsidianProtocolData.action is RESERVED for the URI action and
    // clobbers a same-named query key — a ?action=voice guard never matches
    // (0.5.40, verified on Android 1.15.1). Future deep-link actions must
    // branch on a non-reserved key (e.g. ?do=). onLayoutReady defers past
    // cold-start URI dispatch and runs immediately when ready.
    this.registerObsidianProtocolHandler("pi-obsidian", () => {
      this.app.workspace.onLayoutReady(() => void this.openVoiceSession());
    });

    this.addCommand({
      id: "open-pi",
      name: "Open pi",
      callback: () => void this.activateChatView(),
    });
    this.addCommand({
      id: "open-pi-new-tab",
      name: "Open pi in new tab",
      callback: () => void this.activateChatViewInNewTab(),
    });
    this.addCommand({
      id: "open-pi-panel",
      name: "Open pi panel",
      callback: () => void this.activatePanelView(),
    });
    this.addCommand({
      id: "new-pi-session",
      name: "New session",
      callback: () => void this.prepareNewSession(),
    });
    this.addCommand({
      id: "new-pi-session-on-default",
      name: "New session on default machine (its default dir)",
      callback: () => void this.prepareNewSessionOnDefault(),
    });
    this.addCommand({
      id: "open-voice-session",
      name: "Open voice session",
      callback: () => void this.openVoiceSession(),
    });
    this.addCommand({
      id: "pi-abort-run",
      name: "Abort run",
      callback: () => this.withChatView((view) => view.abortRun()),
    });
    this.addCommand({
      id: "pi-compact",
      name: "Compact session",
      callback: () => this.withChatView((view) => view.compactNow()),
    });
    this.addCommand({
      id: "pi-send-prompt",
      name: "Send prompt",
      // Hotkey entry (0.5.8, user spec): bind it in Obsidian's Hotkeys
      // (e.g. Ctrl+Enter for a bluetooth keyboard — the OSK's Enter keeps
      // inserting newlines). Targets the pi tab IN FOCUS only: with several
      // sessions open a press must never fire into another tab, so no
      // withChatView fallback — no-op unless a pi tab is the active one.
      callback: () => {
        this.attachedActiveChatView()?.sendPrompt();
      },
    });
    this.addCommand({
      id: "pi-cycle-thinking",
      name: "Cycle thinking level",
      callback: () => this.withChatView((view) => view.cycleThinking()),
    });


    // Validation-matrix probe (Phase-0 row 11): groundwork for open-file mentions.
    this.addCommand({
      id: "debug-open-tabs",
      name: "Debug: log open tabs",
      callback: () => {
        const lines: string[] = [];
        this.app.workspace.iterateAllLeaves((leaf) => {
          const view = leaf.view;
          const file = view instanceof MarkdownView ? view.file : null;
          lines.push(`${view.getViewType()} → ${file?.path ?? "(no file)"}`);
        });
        console.log(`pi-obsidian open tabs:\n${lines.join("\n")}`);
        new Notice("Open tabs logged to console");
      },
    });

    // Ribbon button opens the secondary-actions menu (PLAN/OVERVIEW §3).
    this.addRibbonIcon("message-square", "pi", (ev) => this.showRibbonMenu(ev));

    console.log(`pi-obsidian loaded ${this.manifest.version} (${BUILD_ID})`);
    } catch (e) {
      // Never die silently: a load failure would otherwise leave restored
      // workspace leaves blank with no explanation.
      const msg = e instanceof Error ? (e.stack ?? e.message) : String(e);
      console.error("pi-obsidian failed to load:", msg);
      new Notice(`pi-obsidian failed to load: ${e instanceof Error ? e.message : String(e)}`, 10000);
    }
  }

  onunload(): void {}

  /** The pi ribbon menu — navigation-only (PLAN/OVERVIEW §3), opened by the
   *  ribbon icon. Session actions live in the right sidebar panel (New
   *  session / Compact there) and in the composer (Stop, model menu). */
  showRibbonMenu(ev: MouseEvent): void {
    const menu = new Menu();
    menu.addItem((item) =>
      item.setTitle("Open pi").setIcon("message-square").onClick(() => void this.openPiHere())
    );
    menu.addItem((item) =>
      item.setTitle("Open pi in new tab").setIcon("plus").onClick(() => void this.activateChatViewInNewTab())
    );
    menu.showAtMouseEvent(ev);
  }

  /** Refresh composer tab-button faces (the settings toggle can flip live).
   *  All open chat views — twin tabs on different machines keep their own
   *  views but share the setting (0.5.17). */
  refreshTabButtons(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_PI_CHAT)) {
      (leaf.view as ChatView).updateTabCount();
    }
  }

  /** Open pi IN the current tab (ribbon "Open pi"): replaces the active
   *  tab's view with pi unless it is already pi. Two guards: a sidebar leaf
   *  is never the target (the ribbon is invoked from sidebar drawers on
   *  mobile — that case opens a tab instead), and main-area membership is
   *  checked via iterateRootLeaves (the documented main-area traversal). */
  async openPiHere(): Promise<void> {
    const leaf = this.app.workspace.activeLeaf;
    if (leaf?.view instanceof ChatView) {
      this.app.workspace.setActiveLeaf(leaf);
      return;
    }
    let inMain = false;
    if (leaf) this.app.workspace.iterateRootLeaves((l) => { if (l === leaf) inMain = true; });
    const target = inMain && leaf ? leaf : this.app.workspace.getLeaf("tab");
    await target.setViewState({ type: VIEW_TYPE_PI_CHAT, active: true });
  }

  /** Open the chat view in the main area (T42): focus an existing pi tab,
   *  create one only when none exists. */
  async activateChatView(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_PI_CHAT)[0];
    if (existing) {
      this.app.workspace.setActiveLeaf(existing);
      return;
    }
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: VIEW_TYPE_PI_CHAT, active: true });
    this.app.workspace.revealLeaf(leaf);
  }

  /** Always open a FRESH pi tab (T42) — never reuses an existing leaf. */
  async activateChatViewInNewTab(): Promise<void> {
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: VIEW_TYPE_PI_CHAT, active: true });
  }

  /** Create a chat view wired for active-view bookkeeping (T41): its onClose
   *  drops the plugin's reference when it points at this view, so a closed
   *  tab never pins the view — and its store — in memory. The hook lives in
   *  the factory so ChatView's onClose stays per-instance lifecycle cleanup. */
  private createChatView(leaf: WorkspaceLeaf): ChatView {
    const view = new ChatView(leaf, this);
    const closeOriginal = view.onClose.bind(view);
    view.onClose = async () => {
      if (this.activeChatView === view) this.activeChatView = null;
      await closeOriginal();
    };
    return view;
  }

  /** Open the pi panel in the right sidebar. */
  async activatePanelView(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_PI_PANEL)[0];
    if (existing) {
      this.app.workspace.revealLeaf(existing);
      return;
    }
    const leaf = this.app.workspace.getRightLeaf(false)!;
    await leaf.setViewState({ type: VIEW_TYPE_PI_PANEL, active: true });
    this.app.workspace.revealLeaf(leaf);
  }

  /** Effective paths for a machine: per-instance override, else the global
   *  fallback (pre-0.4.2 settings keep working untouched). The three paths
   *  are independent knobs (0.5.19, user spec): defaultSessionPath = cwd for
   *  new sessions, pathPrefix = translates included-file paths (vault root),
   *  folderRoot = the folder view's tree root (empty falls back to the prefix
   *  — pre-0.5.19 behavior). */
  getInstancePaths(instanceId: string | null | undefined): { pathPrefix: string; defaultSessionPath: string; folderRoot: string } {
    const inst =
      this.getInstances().find((i) => i.id === instanceId) ?? this.getDefaultInstance();
    const pathPrefix = (inst.pathPrefix ?? "").trim() || this.settings.pathPrefix;
    return {
      pathPrefix,
      defaultSessionPath: (inst.defaultSessionPath ?? "").trim() || this.settings.defaultSessionPath,
      folderRoot: (inst.folderRoot ?? "").trim() || (this.settings.folderRoot ?? "").trim() || pathPrefix,
    };
  }

  /** Resolve the cwd for a new session via the settings chain (Phase 4). */
  async resolveNewSessionCwd(instanceId: string): Promise<string> {
    const paths = this.getInstancePaths(instanceId);
    return resolveCwdChain(this.getClient(instanceId), {
      defaultPath: paths.defaultSessionPath,
      currentCwd: this.getActiveStore()?.state.cwd || null,
      lastCwd: this.getLastCwd(),
      fallbackRoot: paths.pathPrefix,
    });
  }

  /** New-session flow: cwd from the chain (the TARGET tab's machine), first
   *  prompt creates the session. */
  async prepareNewSession(): Promise<void> {
    await this.withChatView(async (view) => {
      const cwd = await this.resolveNewSessionCwd(view.getInstanceId());
      view.prepareNewSession(cwd);
    });
  }

  /** Long-press on the panel's New session button (0.5.34, user spec): a
   *  session on the DEFAULT machine (instances[0]) in ITS default dir —
   *  regardless of the tab's current device/cwd, which the short press builds
   *  on. The cwd chain is narrowed to the target machine's own settings (its
   *  defaultSessionPath, else its path root — never the tab's current/last
   *  cwd, which belong to another context). */
  /** Bind `view` to the default machine and stage a new session in its default
   *  dir (0.5.34; shared with the 0.5.39 voice launcher). Returns the notice
   *  context. */
  private async prepareDefaultOn(view: ChatView): Promise<{ inst: PiInstance; cwd: string }> {
    const inst = this.getDefaultInstance();
    view.setInstance(inst.id);
    const paths = this.getInstancePaths(inst.id);
    const cwd = await resolveCwdChain(this.getClient(inst.id), {
      defaultPath: paths.defaultSessionPath,
      currentCwd: null,
      lastCwd: "",
      fallbackRoot: paths.pathPrefix,
    });
    view.prepareNewSession(cwd);
    return { inst, cwd };
  }

  async prepareNewSessionOnDefault(): Promise<void> {
    await this.withChatView(async (view) => {
      const { inst, cwd } = await this.prepareDefaultOn(view);
      new Notice(`pi: new session · ${inst.name} · ${cwd}`);
    });
  }

  /** Open a VOICE session (0.5.39, user spec): a FRESH tab with a new session
   *  on the default machine in its default dir, voice mode armed — one
   *  double-tap from recording. Shared by the "Open voice session" command and
   *  the obsidian://pi-obsidian?action=voice deep link (Key Mapper's volume
   *  long-press target). A plain launcher open sends MAIN/LAUNCHER and never
   *  reaches the handler — the icon stays a normal open. */
  async openVoiceSession(): Promise<void> {
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: VIEW_TYPE_PI_CHAT, active: true });
    const view = leaf.view;
    if (!(view instanceof ChatView)) return;
    const { inst, cwd } = await this.prepareDefaultOn(view);
    await view.armVoice();
    this.app.workspace.revealLeaf(leaf);
    new Notice(`pi: voice session · ${inst.name} · ${cwd}`);
  }

  /** Open a session in the chat view (panel-driven). */
  async openSessionInChat(id: string): Promise<void> {
    await this.withChatView((view) => view.openSessionById(id));
  }

  /** Open a session in a FRESH tab (0.5.37, session-list "Open in new tab") —
   *  never replaces the focused tab's session. The new tab binds to the
   *  focused tab's instance (the session lives on that machine), falling back
   *  to the normal new-tab binding when no pi tab is focused. The open runs
   *  through the guarded funnel, so the terminal-claim modal applies here too. */
  async openSessionInNewTab(id: string): Promise<void> {
    const source = this.attachedActiveChatView();
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: VIEW_TYPE_PI_CHAT, active: true });
    const view = leaf.view;
    if (!(view instanceof ChatView)) return;
    const instanceId = source?.getInstanceId();
    if (instanceId) view.setInstance(instanceId);
    view.openSessionById(id);
    this.app.workspace.revealLeaf(leaf);
  }

  /** The active chat view while its leaf is still in the workspace — a
   *  closed tab must never be targeted (T41). */
  private attachedActiveChatView(): ChatView | null {
    // Truth first (0.5.14): the workspace's actual active leaf wins when it is
    // a pi tab. The tracker below is edge-reported (visibility polls + taps)
    // and mobile tab switches don't reliably reach it — a stale tracker aimed
    // the panel's session picker at the PREVIOUS device until something
    // happened to re-report. Keep the tracker in sync on the way so later
    // readers see the same answer.
    const live = this.app.workspace.activeLeaf?.view;
    if (live instanceof ChatView && live.getViewType() === VIEW_TYPE_PI_CHAT) {
      this.activeChatView = live;
      return live;
    }
    const active = this.activeChatView;
    if (!active) return null;
    const attached = this.app.workspace
      .getLeavesOfType(VIEW_TYPE_PI_CHAT)
      .some((leaf) => leaf.view === active);
    return attached ? active : null;
  }

  /** The first chat leaf's view — the singleton-era fallback (T41). */
  private firstChatView(): ChatView | null {
    const view = this.app.workspace.getLeavesOfType(VIEW_TYPE_PI_CHAT)[0]?.view;
    return view instanceof ChatView ? view : null;
  }

  /** Record the pi view the user is working in (panel actions target it).
   *  Called by ChatView on visibility transitions and pointer/focus events —
   *  mobile tab switches don't reliably deliver active-leaf-change, which
   *  left the panel aimed at the first tab (sessions opened invisibly into
   *  hidden tabs). */
  setActiveChatView(view: ChatView): void {
    this.activeChatView = view;
    // "New tab opens on the last-used machine" (Phase 13) — stored in
    // device-local storage so switching machines never dirties synced data.json.
    const id = view.getInstanceId();
    if (id) this.setLastUsedInstanceId(id);
  }

  /** The instance a freshly created pi tab binds to: last-used, else the
   *  default (instances[0]). */
  getInstanceForNewTab(): PiInstance {
    const lastId = this.getLastUsedInstanceId();
    const last = this.getInstances().find((i) => i.id === lastId);
    return last ?? this.getDefaultInstance();
  }

  private readLocal(key: string): string | null {
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        const v = window.localStorage.getItem(key);
        if (v !== null) return v;
      }
    } catch {
      // restricted webview / headless stub — fall back to in-memory map
    }
    return this.localState.get(key) ?? null;
  }

  private writeLocal(key: string, value: string): void {
    this.localState.set(key, value);
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.setItem(key, value);
      }
    } catch {
      // restricted webview / headless stub — in-memory map already updated
    }
  }

  /** Device-local last-used machine id (falls back once to legacy data.json). */
  getLastUsedInstanceId(): string | undefined {
    const stored = this.readLocal(STORAGE_LAST_INSTANCE_KEY);
    if (stored) return stored;
    return this.settings.lastUsedInstanceId;
  }

  setLastUsedInstanceId(id: string): void {
    if (!id || this.getLastUsedInstanceId() === id) return;
    this.writeLocal(STORAGE_LAST_INSTANCE_KEY, id);
  }

  /** Device-local last session cwd (falls back once to legacy data.json). */
  getLastCwd(): string {
    const stored = this.readLocal(STORAGE_LAST_CWD_KEY);
    if (stored !== null && stored !== "") return stored;
    return this.settings.lastCwd;
  }

  setLastCwd(cwd: string): void {
    if (!cwd) return;
    this.writeLocal(STORAGE_LAST_CWD_KEY, cwd);
  }

  /** All live chat views (cross-machine duplicate checks, panel targeting). */
  getChatViews(): ChatView[] {
    return this.app.workspace
      .getLeavesOfType(VIEW_TYPE_PI_CHAT)
      .map((l) => l.view)
      .filter((v): v is ChatView => v instanceof ChatView);
  }

  /** The store of the most recently active chat view, if any. */
  getActiveStore(): AgentStore | null {
    return (this.attachedActiveChatView() ?? this.firstChatView())?.getStore() ?? null;
  }

  /** Run an action against the chat view, opening it first if needed. */
  async withChatView(action: (view: ChatView) => void | Promise<void>): Promise<void> {
    const attached = this.attachedActiveChatView();
    if (attached) {
      await action(attached);
      return;
    }
    await this.activateChatView();
    const view = this.firstChatView();
    if (view) await action(view);
  }


  async loadSettings(): Promise<void> {
    const raw = (await this.loadData()) as Partial<PiSettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, raw ?? {});
    // Migration: pre-multi-instance settings stored a single `baseUrl`.
    if (raw?.baseUrl && !raw.instances) {
      this.settings.instances = [{ id: "instance-1", name: "Default", baseUrl: raw.baseUrl }];
    }
    // Migration (0.5.19): pre-0.5.19 had one press action ("tabs" | "ribbon"
    // + one ribbon label) and a built-in long-press menu. Map the press
    // action; long-press falls to its default (New tab command). The old
    // fields are dropped so a later save never re-triggers this.
    if (raw?.tabButtonAction !== undefined || raw?.tabButtonRibbonItem !== undefined) {
      if (raw.tabButtonAction === "ribbon") {
        this.settings.tabPressKind = "ribbon";
        this.settings.tabPressRibbonItem = raw.tabButtonRibbonItem ?? "";
      }
      delete this.settings.tabButtonAction;
      delete this.settings.tabButtonRibbonItem;
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    // URLs may have changed — drop the cached clients and rebuild the default.
    this.clients.clear();
    this.client = this.getClient(null);
  }

  /** All configured instances (first = default). */
  getInstances(): PiInstance[] {
    return this.settings.instances;
  }

  /** The default instance — the first entry of the list. */
  getDefaultInstance(): PiInstance {
    return this.settings.instances[0];
  }

  /** The client for an instance id — falls back to the default instance when
   *  the id is unknown/absent. Cached per id and rebuilt lazily. */
  getClient(instanceId: string | null | undefined): PiClient {
    const instances = this.settings.instances;
    const instance = (instanceId ? instances.find((i) => i.id === instanceId) : null) ?? instances[0];
    let client = this.clients.get(instance.id);
    if (!client) {
      client = new PiClient(instance.baseUrl);
      this.clients.set(instance.id, client);
    }
    return client;
  }
}
