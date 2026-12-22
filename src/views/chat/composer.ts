// Body-attached fixed composer block: auto-grow prompt editor, attachment
// stage & chips, queued steering/follow-up pills, model chip, and send/stop/queue
// button groups.

import { Platform, setIcon } from "obsidian";
import type { AttachedImageInput } from "../../api/types";
import { AttachmentStage } from "../composer/attachments";

export interface QueuedItemRef {
  kind: "steering" | "followUp";
  index: number;
  text: string;
}

export interface ComposerOptions {
  uploadAttachment: (file: File) => Promise<string>;
  buildMobileLeftSlot?: (leftRow: HTMLElement) => void;
  onSend: () => void;
  onStop: () => void;
  onOpenModelMenu: (ev: MouseEvent) => void;
  onRecallQueueItem: (item: QueuedItemRef) => Promise<string | null>;
  getRunFlags: () => { running: boolean; compacting: boolean; sending: boolean };
}

function iconButton(
  parent: HTMLElement,
  icon: string,
  label: string,
  extraCls: string[] = []
): HTMLButtonElement {
  const btn = parent.createEl("button", {
    cls: ["pi-icon-btn", ...extraCls].join(" "),
    attr: { "aria-label": label, title: label },
  });
  setIcon(btn, icon);
  return btn;
}

export class ComposerController {
  readonly composerEl: HTMLElement;
  readonly queueHostEl: HTMLElement;
  readonly inputEl: HTMLTextAreaElement;
  readonly attachBtnEl: HTMLButtonElement;
  readonly modelChipEl: HTMLButtonElement;
  readonly modelChipNameEl: HTMLElement;
  readonly sendBtnEl: HTMLButtonElement;
  readonly queueBtnEl: HTMLButtonElement;
  readonly stopBtnEl: HTMLButtonElement;
  readonly sendGroupEl: HTMLElement;
  readonly runGroupEl: HTMLElement;
  readonly attachments: AttachmentStage;

  /** True when the next send carries a restored draft whose mentions/attachment
   *  lines are already baked in (skipping prepend once prevents doubling). */
  draftFromRestore = false;
  private lastQueueKey = "";

  constructor(private readonly opts: ComposerOptions) {
    this.attachments = new AttachmentStage({
      upload: opts.uploadAttachment,
      onChange: () => this.updateState(),
    });

    const composer = document.body.createDiv({ cls: "pi-chat-composer" });
    this.composerEl = composer;
    this.queueHostEl = composer.createDiv({ cls: "pi-queue-strip" });
    const chipHost = composer.createDiv({ cls: "pi-attach-host" });
    this.attachments.renderChips(chipHost);

    this.inputEl = composer.createEl("textarea", {
      cls: "pi-chat-input",
      placeholder: Platform.isMobile
        ? "Prompt… (return = newline, send button sends)"
        : "Prompt… (Enter sends, Shift+Enter newline)",
      attr: { rows: "1", enterkeyhint: "enter" },
    });
    this.inputEl.addEventListener("input", () => this.growEditor());
    this.inputEl.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey && !Platform.isMobile) {
        ev.preventDefault();
        this.opts.onSend();
      }
    });
    this.inputEl.addEventListener("paste", (ev) => {
      const files = ev.clipboardData?.files;
      if (files && files.length > 0) {
        ev.preventDefault();
        this.attachments.addFiles(files);
      }
    });

    const row = composer.createDiv({ cls: "pi-chat-row" });
    const left = row.createDiv({ cls: "pi-chat-row-left" });
    this.sendGroupEl = row.createDiv({ cls: "pi-chat-row-right" });
    this.runGroupEl = row.createDiv({ cls: "pi-chat-row-right" });

    if (Platform.isMobile) opts.buildMobileLeftSlot?.(left);
    this.attachBtnEl = iconButton(left, "paperclip", "Attach files");
    this.attachBtnEl.addEventListener("click", () => this.attachments.pick());

    this.modelChipEl = left.createEl("button", { cls: "pi-model-chip" });
    setIcon(this.modelChipEl.createSpan({ cls: "pi-model-icon" }), "cpu");
    this.modelChipNameEl = this.modelChipEl.createSpan({ cls: "pi-model-name", text: "model" });
    this.modelChipEl.addEventListener("click", (ev) => this.opts.onOpenModelMenu(ev));

    this.sendBtnEl = iconButton(this.sendGroupEl, "arrow-up", "Send", ["pi-send-btn"]);
    this.sendBtnEl.addEventListener("click", () => this.opts.onSend());

    this.stopBtnEl = this.runGroupEl.createEl("button", { cls: "pi-stop-btn", text: "Stop" });
    this.stopBtnEl.addEventListener("click", () => this.opts.onStop());

    this.queueBtnEl = iconButton(this.runGroupEl, "arrow-right", "Queue (steer)", ["pi-queue-btn"]);
    this.queueBtnEl.addEventListener("click", () => this.opts.onSend());
  }

  growEditor(): void {
    const el = this.inputEl;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
    this.updateState();
  }

  updateState(): void {
    const hasText = this.inputEl.value.trim().length > 0;
    const { running, compacting, sending } = this.opts.getRunFlags();
    this.sendBtnEl.disabled = !hasText || compacting || sending;
    this.queueBtnEl.disabled = !hasText || compacting || sending;
    this.queueBtnEl.classList.toggle("has-text", hasText);
    this.sendGroupEl.style.display = running || compacting ? "none" : "";
    this.queueBtnEl.style.display = compacting ? "none" : "";
    this.runGroupEl.style.display = running || compacting ? "" : "none";
  }

  setWorking(working: boolean): void {
    this.composerEl.toggleClass("pi-working", working);
  }

  setVoiceHidden(hidden: boolean): void {
    this.composerEl.toggleClass("pi-voice-hidden", hidden);
  }

  setModelName(name: string): void {
    this.modelChipNameEl.setText(name);
  }

  renderQueue(q: { steering?: string[]; followUp?: string[] } | null): void {
    const steering = q?.steering ?? [];
    const followUp = q?.followUp ?? [];
    const key = JSON.stringify([steering, followUp]);
    if (key === this.lastQueueKey) return;
    this.lastQueueKey = key;

    const host = this.queueHostEl;
    host.empty();
    const items: QueuedItemRef[] = [];
    steering.forEach((text, index) => items.push({ kind: "steering", index, text }));
    followUp.forEach((text, index) => items.push({ kind: "followUp", index, text }));
    for (const item of items) {
      const pill = host.createDiv({ cls: "pi-queue-pill" });
      pill.createDiv({ cls: "pi-queue-text", text: item.text });
      const btn = pill.createEl("button", {
        cls: "pi-queue-recall",
        attr: { "aria-label": "Return to editor", title: "Return to editor" },
      });
      setIcon(btn, "arrow-down");
      btn.addEventListener("click", () => void this.recallItem(item));
    }
  }

  private async recallItem(item: QueuedItemRef): Promise<void> {
    const text = await this.opts.onRecallQueueItem(item);
    if (text === null) return;
    this.inputEl.value = this.inputEl.value.trim() ? `${this.inputEl.value}\n${text}` : text;
    this.growEditor();
    this.inputEl.focus();
  }

  restoreDraft(text: string, images?: AttachedImageInput[]): void {
    const current = this.inputEl.value;
    this.inputEl.value = current.trim() ? `${text}\n${current}` : text;
    this.draftFromRestore = true;
    this.growEditor();
    this.inputEl.focus();
    try {
      this.attachments.restageImages(images ?? []);
    } catch {
      // chips are a nicety — the text is the irreplaceable part
    }
  }

  insertIfEmpty(text: string): void {
    if (this.inputEl.value.trim()) return;
    this.inputEl.value = text;
    this.growEditor();
    this.inputEl.focus();
  }

  appendText(text: string): void {
    this.inputEl.value = this.inputEl.value ? `${this.inputEl.value}\n${text}` : text;
    this.growEditor();
  }

  destroy(): void {
    this.attachments.destroy();
    this.composerEl.remove();
  }
}
