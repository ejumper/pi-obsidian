// The chat view: session bar on top, transcript in the middle, and fixed
// bottom composer + viewport geometry + mobile tab-button sub-controllers.
//
// Invariant (1_1-mobile-webview-quirks.md §1.1.1): NEVER declare class fields
// shadowing Obsidian View base properties (`titleEl`, `contentEl`, `containerEl`).

import { ItemView, Menu, Notice, Platform, WorkspaceLeaf } from "obsidian";
import type { SessionDetailResponse } from "../api/client";
import { AgentStore, type ThinkingLevelOption } from "../state/agent-store";
import type { AgentMessage, AttachedImageInput } from "../api/types";
import type { SpeakController } from "./speak-context";
import { createUnitsCache } from "./message-display";
import { PerfSampler } from "./perf-sample";
import { ClaimTerminalModal } from "./ClaimTerminalModal";
import { stripVoiceBlocks, stripMessageVoiceBlocks } from "./voice/banner-state";
import { TranscriptRenderer } from "./react/Transcript";
import type { AttachmentStage } from "./composer/attachments";
import { buildMentionPrefix, collectOpenFiles, mapServerPaths } from "./composer/mentions";
import { resolveServerPath } from "../state/paths";
import type PiPlugin from "../main";
import { BUILD_ID } from "../main";
import { VoiceController } from "./voice/voice-controller";
import { VoiceOverlay } from "./voice/voice-overlay";
import { loadVoicePrompts } from "./voice/prompts";
import { ComposerController } from "./chat/composer";
import { TabButtonController } from "./chat/tab-button";
import { ViewportGeometry } from "./chat/viewport-geometry";

export const VIEW_TYPE_PI_CHAT = "pi-chat";

const THINKING_LEVELS: ThinkingLevelOption[] = [
  "auto", "off", "minimal", "low", "medium", "high", "xhigh", "max",
];

/** Wrap cwd paths in LRMs so trailing punctuation stays pinned under `direction: rtl`. */
function pathTitle(p: string): string {
  return `\u200e${p}\u200e`;
}

export class ChatView extends ItemView {
  private store!: AgentStore;
  private transcript!: TranscriptRenderer;
  private composer!: ComposerController;
  private tabButton!: TabButtonController;
  private geometry: ViewportGeometry | null = null;
  private modelNames: Record<string, string> = {};
  private unsubscribe: (() => void) | null = null;

  private sessionTitleEl!: HTMLElement;
  private renameInputEl: HTMLInputElement | null = null;
  private barSizeEl!: HTMLElement;
  private transcriptEl!: HTMLElement;
  private transcriptHostEl!: HTMLElement;
  private loaderEl!: HTMLElement;
  private loaderTextEl!: HTMLElement;

  private claimPending = false;
  private prevLoaderShown = false;
  private sending = false;
  private pendingCwd: string | null = null;

  private prevSessionIdForScroll: string | null = null;
  private prevLoadingForScroll = false;
  private pinBottomUntil = 0;
  private pinTimers: ReturnType<typeof setTimeout>[] = [];
  private closed = false;

  private instanceId = "";
  private boundInstanceId = "";
  private restorePending = false;
  private restoredSessionId: string | null = null;
  private restoredDraft = "";

  private speakController: SpeakController = {
    speak: (id, text) => {
      if (!this.voiceController) {
        new Notice("pi: TTS unavailable");
        return;
      }
      this.voiceController.speakMessage(id, text);
    },
    stop: () => this.voiceController?.stopSpeaking(),
    subscribe: (fn) => this.voiceController?.subscribeSpeak(fn) ?? (() => {}),
  };
  private voiceController: VoiceController | null = null;
  private voiceOverlay: VoiceOverlay | null = null;
  private voiceOn = false;
  private voiceInit: Promise<void> | null = null;

  private readonly unitsFor = createUnitsCache();
  private readonly perf = new PerfSampler();
  private transcriptStale = false;
  private slotLastEmit = 0;
  private slotTimer: number | null = null;
  private slotPending: { msg: AgentMessage | null; streaming: AgentMessage | null } | null = null;

  private readonly transcriptHandlers = {
    onFork: async (entryId: string): Promise<string | null> => {
      const store = this.store;
      if (!store) return null;
      const id = await store.fork(entryId);
      if (id) void store.openSession(id);
      return id;
    },
    onNavigate: (entryId: string): void => {
      void this.store?.navigateTo(entryId);
    },
    onEditContent: (content: string): void => {
      this.insertIntoComposer(stripVoiceBlocks(content));
    },
    onRendered: (): void => {
      if (Date.now() <= this.pinBottomUntil) {
        this.transcriptEl.scrollTop = this.transcriptEl.scrollHeight;
      }
    },
  };

  constructor(
    leaf: WorkspaceLeaf,
    private plugin: PiPlugin
  ) {
    super(leaf);
  }

  // ---- Delegating getters preserving test-harness inspection seams ----

  get inputEl(): HTMLTextAreaElement {
    return this.composer?.inputEl;
  }

  get composerEl(): HTMLElement {
    return this.composer?.composerEl;
  }

  get sendGroupEl(): HTMLElement {
    return this.composer?.sendGroupEl;
  }

  get queueBtnEl(): HTMLButtonElement {
    return this.composer?.queueBtnEl;
  }

  get runGroupEl(): HTMLElement {
    return this.composer?.runGroupEl;
  }

  get attachments(): AttachmentStage {
    return this.composer?.attachments;
  }

  get tabCountEl(): HTMLElement | null {
    return this.tabButton?.tabCountEl ?? null;
  }

  get tabBtnEl(): HTMLButtonElement | null {
    return this.tabButton?.tabBtnEl ?? null;
  }

  // ---- Leaf state & restore ----

  getState(): { instanceId: string; sessionId: string | null; draft: string } {
    return {
      instanceId: this.instanceId,
      sessionId: this.store?.state.sessionId ?? null,
      draft: this.composer?.inputEl?.value ?? "",
    };
  }

  async setState(state: { instanceId?: string; sessionId?: string | null; draft?: string } | null): Promise<void> {
    if (state?.instanceId) {
      this.instanceId = state.instanceId;
      if (this.store && state.instanceId !== this.boundInstanceId) {
        this.boundInstanceId = state.instanceId;
        this.store.rebind(this.plugin.getClient(state.instanceId));
      }
    }
    if (state?.sessionId || state?.draft) {
      this.restorePending = true;
      this.restoredSessionId = state.sessionId ?? null;
      this.restoredDraft = state.draft ?? "";
      void this.maybeRestore();
    }
    this.refreshLeafTitle();
  }

  private async maybeRestore(): Promise<void> {
    if (!this.restorePending || !this.store || !this.composer?.inputEl) return;
    this.restorePending = false;
    const id = this.restoredSessionId;
    const draft = this.restoredDraft;
    this.restoredSessionId = null;
    this.restoredDraft = "";
    if (draft) {
      this.composer.inputEl.value = draft;
      this.composer.inputEl.dispatchEvent(new Event("input"));
    }
    if (!id) return;
    const name =
      this.plugin.settings.instances.find((i) => i.id === this.instanceId)?.name ?? "the machine";
    let detail: SessionDetailResponse;
    try {
      detail = await this.plugin.getClient(this.instanceId).getSession(id);
    } catch (e) {
      const status = (e as { status?: number } | null)?.status;
      new Notice(
        status === 404
          ? `pi: the session this tab had open is gone on ${name} (deleted?) — opened a new one`
          : `pi: couldn't reach ${name} to restore this tab's session — opened a new one`
      );
      return;
    }
    void this.openSessionGuarded(id, detail);
  }

  getInstanceId(): string {
    return this.instanceId;
  }

  setInstance(id: string): void {
    if (!id || id === this.boundInstanceId) return;
    this.instanceId = id;
    this.boundInstanceId = id;
    this.store.rebind(this.plugin.getClient(id));
    this.setVoiceMode(false);
    this.refreshLeafTitle();
    this.render();
  }

  // ---- Voice mode ----

  private emitSlotThrottled(msg: AgentMessage | null, streaming: AgentMessage | null): void {
    this.slotPending = { msg, streaming };
    const now = Date.now();
    const flush = () => {
      this.slotTimer = null;
      this.slotLastEmit = Date.now();
      const pending = this.slotPending;
      this.slotPending = null;
      if (pending) this.voiceOverlay?.setLastMessage(pending.msg, pending.streaming);
    };
    if (now - this.slotLastEmit >= 200) flush();
    else if (this.slotTimer === null)
      this.slotTimer = setTimeout(flush, 200 - (now - this.slotLastEmit)) as unknown as number;
  }

  setVoiceMode(on: boolean): void {
    this.voiceOn = on;
    this.voiceController?.setVoiceMode(on);
    this.voiceOverlay?.setVisible(on);
    this.composer?.setVoiceHidden(on);
    if (on) this.perf.start();
    else console.debug("[pi-obsidian] voice perf:", JSON.stringify(this.perf.stop()));
    if (!on && this.transcriptStale) {
      this.transcriptStale = false;
      this.render();
    }
  }

  isVoiceMode(): boolean {
    return this.voiceOn;
  }

  private async voiceSendText(text: string): Promise<void> {
    const s = this.store.state;
    if (!s.sessionId) {
      let cwd = this.pendingCwd;
      if (!cwd) {
        try {
          cwd = await this.plugin.resolveNewSessionCwd(this.instanceId);
        } catch {
          // chain resolution failed
        }
      }
      if (!cwd) {
        new Notice("pi: could not resolve a working directory for a new session");
        return;
      }
      this.pendingCwd = null;
      void this.store.startNewSession(cwd, text, undefined, {
        model: s.currentModel ?? this.plugin.settings.defaultModel ?? undefined,
        thinkingLevel: s.thinkingLevel !== "auto" ? s.thinkingLevel : undefined,
      });
      return;
    }
    if (s.agentRunning) await this.store.queuePrompt(text, "followUp");
    else await this.store.sendPrompt(text);
  }

  ensureVoice(): Promise<void> {
    return (this.voiceInit ??= this.initVoice());
  }

  async armVoice(): Promise<void> {
    await this.ensureVoice();
    this.setVoiceMode(true);
  }

  private async initVoice(): Promise<void> {
    try {
      const pluginDir = this.app.vault.configDir
        ? `${this.app.vault.configDir}/plugins/${this.plugin.manifest?.id ?? "pi-obsidian"}`
        : this.plugin.manifest?.dir;
      const prompts = await loadVoicePrompts(this.app.vault.adapter, pluginDir);
      if (this.closed) return;
      this.voiceController = new VoiceController({
        store: this.store,
        prompts,
        ttsUrl: this.plugin.settings.ttsUrl,
        sttUrl: this.plugin.settings.sttUrl,
        onUi: (phase, activity) => {
          this.voiceOverlay?.setPhase(phase);
          this.voiceOverlay?.setActivity(activity);
        },
        onSlot: (msg, streaming) => this.emitSlotThrottled(msg, streaming),
        onAmp: (amp) => this.voiceOverlay?.setAmp(amp),
        onNotice: (message) => {
          new Notice(`pi: ${message}`, 6000);
        },
        sendText: (t: string) => this.voiceSendText(t),
        abortRun: () => this.store.abort(),
      });
      this.voiceOverlay = new VoiceOverlay({
        app: this.app,
        sourcePath: "",
        handlers: {
          onTap: () => this.voiceController?.tap(),
          onDoubleTap: () => this.voiceController?.doubleTap(),
          onLongPress: () => this.voiceController?.longPress(),
          onLongRelease: (swiped: boolean) =>
            swiped ? this.voiceController?.holdCancel() : this.voiceController?.longRelease(),
          onStopRun: () => this.voiceController?.stopRun(),
        },
        onFirstGesture: () => this.voiceController?.unlock(),
        apiBase: this.plugin.getClient(this.instanceId).baseUrl,
        cwd: this.store.state.cwd,
        sessionId: this.store.state.sessionId ?? undefined,
        container: this.contentEl,
        extendBottom: Platform.isMobile,
        avoidEl: this.contentEl.querySelector<HTMLElement>(".pi-chat-bar") ?? undefined,
      });
    } catch (e) {
      console.error("pi-obsidian voice init failed:", e);
      new Notice(
        `pi voice init failed — ${e instanceof Error ? e.message : String(e)}`,
        10000
      );
      this.voiceController = null;
      this.voiceOverlay = null;
    }
  }

  // ---- Store & Obsidian lifecycle ----

  private createStore(): AgentStore {
    this.boundInstanceId = this.instanceId;
    return new AgentStore(this.plugin.getClient(this.instanceId || undefined), {
      defaultThinkingLevel: this.plugin.settings.defaultThinkingLevel,
      onNotice: (message, type) =>
        new Notice(`pi: ${message}`, type === "error" ? 8000 : 5000),
      onInsertText: (text) => this.composer?.appendText(text),
      onSessionRenamed: (_id, name) => this.updateTitle(name),
      onSendFailed: (text, images) => this.composer?.restoreDraft(text, images),
      onClaimRequired: async (sessionId) => {
        const yes = await this.askClaimTerminal();
        if (!yes) return false;
        const claim = await this.claimTerminalSession(sessionId);
        return claim.claimed;
      },
      onSessionCreated: (info) => {
        this.plugin.setLastCwd(info.cwd);
      },
    });
  }

  async onOpen(): Promise<void> {
    this.closed = false;
    this.navigation = false;
    try {
      if (!this.instanceId) this.instanceId = this.plugin.getInstanceForNewTab().id;
      this.refreshLeafTitle();
      this.store = this.createStore();
      this.tabButton = new TabButtonController(this.app, () => this.plugin.settings);
      this.buildDom();
      void this.ensureVoice();

      this.registerEvent(this.app.workspace.on("layout-change", () => this.updateTabCount()));

      this.geometry = new ViewportGeometry({
        navOwner: this,
        containerEl: this.containerEl,
        contentEl: this.contentEl,
        getComposerEl: () => this.composer?.composerEl,
        isVoiceOn: () => this.voiceOn,
        syncVoicePosition: () => this.voiceOverlay?.syncPosition(),
        onShownEdge: () => this.plugin.setActiveChatView(this),
      });
      this.geometry.start();

      this.transcript = new TranscriptRenderer(this.transcriptHostEl, {
        app: this.app,
        sourcePath: "",
        component: this,
      });

      try {
        void this.plugin
          .getClient(this.instanceId)
          .getModels()
          .then((models) => {
            this.modelNames = models.models ?? {};
          })
          .catch(() => {});
      } catch {
        // non-fatal
      }

      const reportFocus = () => this.plugin.setActiveChatView(this);
      this.registerDomEvent(this.containerEl, "pointerdown", reportFocus);
      this.registerDomEvent(this.containerEl, "focusin", reportFocus);
      this.registerDomEvent(this.composer.composerEl, "pointerdown", reportFocus);
      this.registerDomEvent(this.composer.composerEl, "focusin", reportFocus);

      this.unsubscribe = this.store.subscribe(() => {
        try {
          this.render();
        } catch (e) {
          this.showError(e);
        }
      });
      this.render();
      void this.maybeRestore();
    } catch (e) {
      this.showError(e);
    }
  }

  getViewType(): string {
    return VIEW_TYPE_PI_CHAT;
  }

  getDisplayText(): string {
    const id = this.instanceId || this.plugin.getInstanceForNewTab().id;
    return this.plugin.settings.instances.find((i) => i.id === id)?.name || "pi";
  }

  private refreshLeafTitle(): void {
    (this as unknown as { titleEl?: HTMLElement }).titleEl?.setText(this.getDisplayText());
    (this.leaf as unknown as { updateHeader?: () => void }).updateHeader?.();
  }

  getIcon(): string {
    return "message-square";
  }

  async onClose(): Promise<void> {
    this.closed = true;
    this.geometry?.destroy();
    this.geometry = null;
    if (this.slotTimer !== null) {
      clearTimeout(this.slotTimer);
      this.slotTimer = null;
    }
    for (const t of this.pinTimers) clearTimeout(t);
    this.pinTimers = [];
    this.perf.stop();
    this.voiceController?.destroy();
    this.voiceController = null;
    this.voiceOverlay?.destroy();
    this.voiceOverlay = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.composer?.destroy();
    this.transcript?.unmount();
    this.store?.destroy();
  }

  // ---- DOM ----

  private buildDom(): void {
    const root = this.contentEl;
    root.empty();
    root.addClass("pi-chat");
    root.style.paddingBottom = "0px";

    const bar = root.createDiv({ cls: "pi-chat-bar" });
    this.sessionTitleEl = bar.createEl("h1", { cls: "pi-chat-title", text: "pi" });
    this.registerDomEvent(this.sessionTitleEl, "dblclick", () => this.beginTitleRename());
    this.barSizeEl = bar.createDiv({ cls: "pi-chat-size" });

    this.transcriptEl = root.createDiv({ cls: "pi-chat-transcript" });
    this.transcriptHostEl = this.transcriptEl.createDiv({ cls: "pi-transcript-host" });
    this.loaderEl = this.transcriptEl.createDiv({ cls: "pi-session-loader" });
    this.loaderTextEl = this.loaderEl.createSpan({ text: "loading" });
    const loaderDots = this.loaderEl.createSpan({ cls: "pi-loader-dots" });
    for (let i = 0; i < 3; i++) loaderDots.createSpan({ text: "." });
    this.loaderEl.style.display = this.store.state.loading ? "" : "none";

    this.composer = new ComposerController({
      uploadAttachment: (file) => this.plugin.getClient(this.instanceId).uploadAttachment(file),
      buildMobileLeftSlot: (left) => this.tabButton.build(left),
      onSend: () => void this.sendCurrent(),
      onStop: () => {
        const s = this.store.state;
        if (s.agentRunning) void this.store.abort();
        else if (s.isCompacting) void this.store.abortCompaction();
      },
      onOpenModelMenu: (ev) => void this.openModelMenu(ev),
      onRecallQueueItem: (item) => this.store.recallQueueItem(item.kind, item.index),
      getRunFlags: () => ({
        running: this.store.state.agentRunning,
        compacting: this.store.state.isCompacting,
        sending: this.sending,
      }),
    });
  }

  updateTabCount(): void {
    this.tabButton?.update();
  }

  // ---- Mentions & send actions ----

  private async prependMentions(text: string, cwd: string): Promise<string> {
    if (!this.plugin.settings.includeMentions) return text;
    try {
      const prefix = await resolveServerPath(
        this.plugin.getClient(this.instanceId),
        this.plugin.getInstancePaths(this.instanceId).pathPrefix
      );
      const files = mapServerPaths(collectOpenFiles(this.app), prefix);
      const lines = buildMentionPrefix(files, cwd);
      if (lines.length === 0) return text;
      return `${lines.join("\n")}\n${text}`;
    } catch (e) {
      new Notice(`pi: mentions failed — ${String(e)}`);
      return text;
    }
  }

  private async sendCurrent(): Promise<void> {
    if (this.sending) return;
    const text = this.composer.inputEl.value.trim();
    if (!text) return;
    const rawDraft = this.composer.inputEl.value;
    const s = this.store.state;

    if (s.agentRunning && this.composer.attachments.staged.length > 0) {
      new Notice("pi: attachments can't be queued while a run is active — send or clear them first");
      return;
    }

    this.sending = true;
    this.composer.updateState();
    try {
      let prepared: { images: AttachedImageInput[]; prefixLines: string[] };
      try {
        prepared = await this.composer.attachments.prepareSend();
      } catch (e) {
        new Notice(`pi: ${String(e)}`);
        return;
      }
      const withFileLines = (t: string): string =>
        prepared.prefixLines.length ? `${prepared.prefixLines.join("\n")}\n${t}` : t;
      const images = prepared.images.length ? prepared.images : undefined;

      if (!s.sessionId) {
        let cwd = this.pendingCwd;
        if (!cwd) {
          try {
            cwd = await this.plugin.resolveNewSessionCwd(this.instanceId);
          } catch {
            // chain resolution failed
          }
        }
        if (cwd) {
          const skipMentions = this.composer.draftFromRestore;
          this.composer.draftFromRestore = false;
          const finalText = withFileLines(skipMentions ? text : await this.prependMentions(text, cwd));
          this.pendingCwd = null;
          this.composer.inputEl.value = "";
          this.composer.growEditor();
          void this.store
            .startNewSession(cwd, finalText, images, {
              model: s.currentModel ?? this.plugin.settings.defaultModel ?? undefined,
              thinkingLevel: s.thinkingLevel !== "auto" ? s.thinkingLevel : undefined,
            })
            .then((ok) => {
              if (!ok) {
                this.pendingCwd = cwd;
                this.updateTitle(undefined);
                this.composer.restoreDraft(rawDraft, images);
              }
            });
          return;
        }
        new Notice("pi: could not resolve a working directory for a new session");
        return;
      }

      const skipMentions = this.composer.draftFromRestore;
      this.composer.draftFromRestore = false;
      const finalText = withFileLines(skipMentions ? text : await this.prependMentions(text, s.cwd));
      const outgoing = this.voiceController?.wrapTyped(finalText) ?? finalText;
      this.composer.inputEl.value = "";
      this.composer.growEditor();
      const restoreOnFail = (ok: boolean) => {
        if (!ok) this.composer.restoreDraft(rawDraft, images);
      };
      if (s.agentRunning) {
        void this.store.steer(outgoing, images).then(restoreOnFail);
      } else {
        void this.store.sendPrompt(outgoing, images).then(restoreOnFail);
      }
    } finally {
      this.sending = false;
      this.composer.updateState();
    }
  }

  prepareNewSession(cwd: string): void {
    if (!this.store) return;
    this.pendingCwd = cwd;
    this.store.reset();
    this.updateTitle(undefined);
    this.composer.inputEl.focus();
  }

  insertIntoComposer(text: string): void {
    this.composer?.insertIfEmpty(text);
  }

  private async openModelMenu(ev: MouseEvent): Promise<void> {
    if (!this.store) return;
    const s = this.store.state;
    const cwd = s.cwd || this.plugin.getLastCwd();
    try {
      const models = await this.plugin.getClient(this.instanceId).getModels(cwd);
      const menu = new Menu();
      for (const m of models.modelList ?? []) {
        menu.addItem((item) =>
          item
            .setTitle(`${m.provider}: ${m.name}`)
            .setChecked(
              s.currentModel?.provider === m.provider && s.currentModel?.modelId === m.id
            )
            .onClick(() => void this.store.setModel(m.provider, m.id))
        );
      }
      menu.addSeparator();
      for (const level of THINKING_LEVELS) {
        menu.addItem((item) =>
          item
            .setTitle(`thinking: ${level}`)
            .setChecked(s.thinkingLevel === level)
            .onClick(() => void this.store.setThinkingLevel(level))
        );
      }
      menu.showAtMouseEvent(ev);
    } catch (e) {
      new Notice(`pi: ${String(e)}`);
    }
  }

  // ---- Commands & terminal claim handoff ----

  openSessionById(id: string): void {
    if (!this.store) return;
    const clash = this.plugin
      .getChatViews()
      .find(
        (v) =>
          v !== this &&
          v.getInstanceId() !== this.instanceId &&
          v.getStore()?.state.sessionId === id
      );
    if (clash) {
      const otherName =
        this.plugin.settings.instances.find((i) => i.id === clash.getInstanceId())?.name ??
        clash.getInstanceId();
      new Notice(`pi: warning — this session is also open on ${otherName}`);
    }
    void this.openSessionGuarded(id);
  }

  private async openSessionGuarded(id: string, prefetched?: SessionDetailResponse): Promise<void> {
    if (!this.store) return;
    try {
      const owner = await this.plugin.getClient(this.instanceId).getSessionOwner(id);
      if (owner.state === "live") {
        const yes = await this.askClaimTerminal();
        if (!yes) {
          new Notice("pi: session left open in the terminal");
          return;
        }
        const claim = await this.claimTerminalSession(id);
        if (!claim.claimed) return;
        await this.store.openSession(id);
        if (claim.runWasCut) void this.store.sendPrompt("continue working");
        return;
      }
    } catch {
      // Owner lookup failed — fall through to normal open.
    }
    void this.store.openSession(id, prefetched);
  }

  private async claimTerminalSession(
    id: string
  ): Promise<{ claimed: boolean; runWasCut: boolean }> {
    this.claimPending = true;
    this.loaderTextEl?.setText("finishing turn");
    this.loaderEl.style.display = "";
    try {
      const res = await this.plugin.getClient(this.instanceId).claimSession(id);
      if (res.killed) new Notice("pi: closed the terminal session");
      return { claimed: true, runWasCut: res.runWasCut };
    } catch (e) {
      new Notice(
        `pi: could not close the terminal session — ${e instanceof Error ? e.message : String(e)}`,
        8000
      );
      return { claimed: false, runWasCut: false };
    } finally {
      this.claimPending = false;
      this.loaderTextEl?.setText("loading");
      const show = this.store?.state.loading ?? false;
      this.loaderEl.style.display = show ? "" : "none";
      this.prevLoaderShown = show;
    }
  }

  private askClaimTerminal(): Promise<boolean> {
    return new Promise((resolve) => {
      new ClaimTerminalModal(this.app, resolve).open();
    });
  }

  getStore(): AgentStore | null {
    return this.store ?? null;
  }

  abortRun(): void {
    if (!this.store) return;
    void this.store.abort();
  }

  compactNow(): void {
    if (!this.store) return;
    void this.store.compact();
  }

  sendPrompt(): void {
    void this.sendCurrent();
  }

  cycleThinking(): void {
    if (!this.store) return;
    const cur = this.store.state.thinkingLevel;
    const next = THINKING_LEVELS[(THINKING_LEVELS.indexOf(cur) + 1) % THINKING_LEVELS.length];
    void this.store.setThinkingLevel(next);
    new Notice(`pi: thinking ${next}`);
  }

  // ---- Rendering ----

  private renderContextSize(
    cu: { percent: number | null; contextWindow: number; tokens: number | null } | null
  ): void {
    const el = this.barSizeEl;
    if (!cu?.contextWindow) {
      el.setText("");
      return;
    }
    const fmt = (n: number) =>
      n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(0)}k` : String(n);
    const cur = cu.tokens !== null ? fmt(cu.tokens) : "?";
    const pct = cu.percent !== null ? ` | ${cu.percent.toFixed(0)}%` : "";
    el.setText(`${cur}/${fmt(cu.contextWindow)}${pct}`);
    el.removeClass("pi-ctx-warn", "pi-ctx-crit");
    if (cu.percent !== null && cu.percent > 90) el.addClass("pi-ctx-crit");
    else if (cu.percent !== null && cu.percent > 70) el.addClass("pi-ctx-warn");
  }

  private render(): void {
    const s = this.store.state;

    this.updateTitle(s.sessionName);
    this.renderContextSize(s.contextUsage);
    this.composer.renderQueue(s.queuedMessages);
    this.composer.setWorking(s.agentRunning || s.isCompacting);
    this.composer.setModelName(
      s.currentModel?.modelId ?? this.plugin.settings.defaultModel?.modelId ?? "model"
    );
    this.composer.updateState();

    const stick = this.isNearBottom();
    const sessionChanged = this.prevSessionIdForScroll !== s.sessionId;
    const loadSettled = this.prevLoadingForScroll && !s.loading;
    const showLoader = s.loading || this.claimPending;
    if (showLoader !== this.prevLoaderShown) {
      this.loaderEl.style.display = showLoader ? "" : "none";
    }
    this.prevLoaderShown = showLoader;
    this.prevSessionIdForScroll = s.sessionId;
    this.prevLoadingForScroll = s.loading;
    if (sessionChanged || loadSettled) {
      this.pinBottomUntil = Date.now() + 1400;
      for (const t of this.pinTimers) clearTimeout(t);
      this.pinTimers = [];
      for (const ms of [150, 400, 800, 1300]) {
        this.pinTimers.push(
          setTimeout(() => {
            if (Date.now() <= this.pinBottomUntil) {
              this.transcriptEl.scrollTop = this.transcriptEl.scrollHeight;
            }
          }, ms)
        );
      }
    }

    if (this.voiceOn) {
      this.transcriptStale = true;
      return;
    }
    this.transcript.update({
      units: this.unitsFor(s.messages, s.agentRunning, s.entryIds, s.compactResult, s.compactCaretAt),
      streaming: s.streamingMessage ? stripMessageVoiceBlocks(s.streamingMessage) : null,
      modelNames: this.modelNames,
      cwd: s.cwd,
      sessionId: s.sessionId ?? undefined,
      runError: s.runError,
      compacting: s.isCompacting,
      apiBase: this.plugin.getClient(this.instanceId).baseUrl,
      speak: this.speakController,
      ...this.transcriptHandlers,
    });

    if (stick || sessionChanged || loadSettled) {
      requestAnimationFrame(() => {
        this.transcriptEl.scrollTop = this.transcriptEl.scrollHeight;
      });
    }
  }

  private isNearBottom(): boolean {
    const el = this.transcriptEl;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  }

  private showError(e: unknown): void {
    const msg = e instanceof Error ? (e.stack ?? e.message) : String(e);
    console.error("pi-obsidian view error:", msg);
    this.contentEl.empty();
    this.contentEl.createEl("pre", { cls: "pi-error-panel" }).setText(
      `pi-obsidian failed to render (v${this.plugin.manifest.version} (${BUILD_ID})):\n\n${msg}`
    );
  }

  private updateTitle(name: string | undefined): void {
    if (this.renameInputEl) return;
    const s = this.store.state;
    const first = stripVoiceBlocks(s.firstMessage).slice(0, 60);
    let text: string;
    let isPath = false;
    if (name) text = name;
    else if (s.sessionName) text = s.sessionName;
    else if (first) text = first;
    else if (this.pendingCwd) {
      text = pathTitle(this.pendingCwd);
      isPath = true;
    } else {
      text = "new session";
    }
    this.sessionTitleEl.toggleClass("pi-title-path", isPath);
    this.sessionTitleEl.setText(text);
  }

  private beginTitleRename(): void {
    if (this.renameInputEl) return;
    const store = this.store;
    if (!store?.state.sessionId) return;
    const sid = store.state.sessionId;
    const title = this.sessionTitleEl;
    const initial = title.textContent ?? "";
    title.empty();
    const input = title.createEl("input", { cls: "pi-session-rename", value: initial });
    this.renameInputEl = input;
    let finished = false;
    const finish = (commit: boolean): void => {
      if (finished) return;
      finished = true;
      const value = input.value.trim();
      this.renameInputEl = null;
      title.setText(initial);
      if (commit && value && value !== initial && store.state.sessionId === sid) {
        void store.renameSession(value);
      }
    };
    input.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Enter") {
        ev.preventDefault();
        finish(true);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        finish(false);
      }
    });
    input.addEventListener("click", (ev) => ev.stopPropagation());
    input.addEventListener("dblclick", (ev) => ev.stopPropagation());
    input.addEventListener("blur", () => finish(true));
    input.focus();
    input.select();
  }
}
