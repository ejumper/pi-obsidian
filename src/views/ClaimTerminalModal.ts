import { App, Modal } from "obsidian";

/**
 * PHASE-21: the claim prompt. Yes kills the terminal's pi (graceful SIGTERM,
 * bridge-side) and resumes the session here; No — or a plain dismiss — leaves
 * the terminal session alone and cancels the open.
 */
export class ClaimTerminalModal extends Modal {
  private answered = false;

  constructor(app: App, private readonly onAnswer: (yes: boolean) => void) {
    super(app);
  }

  onOpen(): void {
    this.contentEl.createEl("p", {
      text: "This session is open in the terminal. Kill it and resume here?",
    });
    const row = this.contentEl.createDiv({ cls: "pi-claim-modal-buttons" });
    const yes = row.createEl("button", { text: "Yes", cls: "mod-cta" });
    yes.addEventListener("click", () => this.answer(true));
    const no = row.createEl("button", { text: "No" });
    no.addEventListener("click", () => this.answer(false));
  }

  onClose(): void {
    this.contentEl.empty();
    // Dismiss (Esc / click-away) = No — the terminal keeps the session.
    this.answer(false);
  }

  private answer(yes: boolean): void {
    if (this.answered) return;
    this.answered = true;
    this.onAnswer(yes);
    this.close();
  }
}
