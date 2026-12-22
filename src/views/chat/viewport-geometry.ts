// Fixed composer & voice-overlay screen geometry controller: tracks the view
// rect while shown, claims/releases the mobile navbar hide, syncs keyboard
// inset vars, and dirty-checks style writes to avoid idle layout invalidation.

import {
  attachKeyboardInset,
  composerBottomPx,
  phoneClassScreen,
  readKeyboardHeightPx,
  syncKeyboardInsetVar,
} from "../keyboard";
import { claimNavHide, releaseNavHide } from "../nav-hide";

export interface ViewportGeometryOptions {
  navOwner: object;
  containerEl: HTMLElement;
  contentEl: HTMLElement;
  getComposerEl: () => HTMLElement | undefined;
  isVoiceOn: () => boolean;
  syncVoicePosition: () => void;
  onShownEdge: () => void;
}

export class ViewportGeometry {
  private timer: ReturnType<typeof setInterval> | null = null;
  private detachKeyboard: (() => void) | null = null;
  private prevShownForFocus = false;

  constructor(private readonly opts: ViewportGeometryOptions) {}

  start(): void {
    this.detachKeyboard = attachKeyboardInset(this.opts.contentEl);

    let lastDisplay: string | null = null;
    let lastLeft = "";
    let lastWidth = "";
    let lastBottom = "";
    let lastPadBottom = "";
    let lastHeight = "";

    this.timer = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      const composerEl = this.opts.getComposerEl();
      if (!composerEl) return;

      const shown = this.opts.containerEl.isShown();
      if (shown && this.opts.isVoiceOn()) this.opts.syncVoicePosition();

      // Edge-only active-tab report so two side-by-side panes never flip-flop.
      if (shown && !this.prevShownForFocus) this.opts.onShownEdge();
      this.prevShownForFocus = shown;

      const nextDisplay = shown ? "" : "none";
      if (nextDisplay !== lastDisplay) {
        composerEl.style.display = nextDisplay;
        lastDisplay = nextDisplay;
      }

      if (shown) claimNavHide(this.opts.navOwner);
      else releaseNavHide(this.opts.navOwner);

      if (shown) {
        syncKeyboardInsetVar();
        const rect = this.opts.contentEl.getBoundingClientRect();
        const nextLeft = `${Math.round(rect.left)}px`;
        const nextWidth = `${Math.round(rect.width)}px`;
        const nextBottom = `${composerBottomPx()}px`;
        const nextPadBottom =
          phoneClassScreen() && readKeyboardHeightPx() <= 0
            ? "calc(var(--input-height, 40px) * 1.5)"
            : "10px";

        if (nextLeft !== lastLeft) {
          composerEl.style.left = nextLeft;
          lastLeft = nextLeft;
        }
        if (nextWidth !== lastWidth) {
          composerEl.style.width = nextWidth;
          lastWidth = nextWidth;
        }
        if (nextBottom !== lastBottom) {
          composerEl.style.bottom = nextBottom;
          lastBottom = nextBottom;
        }
        if (nextPadBottom !== lastPadBottom) {
          composerEl.style.paddingBottom = nextPadBottom;
          lastPadBottom = nextPadBottom;
        }

        const composerTop = composerEl.getBoundingClientRect().top;
        const nextHeight = `${Math.max(160, Math.round(composerTop - rect.top - 6))}px`;
        if (nextHeight !== lastHeight) {
          this.opts.contentEl.style.height = nextHeight;
          lastHeight = nextHeight;
        }
      }
    }, 250);
  }

  destroy(): void {
    releaseNavHide(this.opts.navOwner);
    this.detachKeyboard?.();
    this.detachKeyboard = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
