// Session list for the sidebar panel — pure DOM, no React.
// Store-free by design: the caller passes sessions (already sorted, most
// recent first — this component never sorts), the running ids, and the open
// callback, and places `el` in its own layout.

import type { App, Menu } from "obsidian";
import type { SessionInfo } from "../../api/types";
import { applyRunningMarker, buildSessionMenu, renderSessionRow } from "./session-row";

/** Render cap (0.5.16): paint the newest PAGE_SIZE, append PAGE_SIZE more each
 *  time the scroll reaches the sentinel. 1482 synchronous DOM rows is why the
 *  panel felt slow on phones — resuming a session is a newest-50 affair. */
const PAGE_SIZE = 50;
const SKELETON_ROWS = 5;

export class SessionList {
  readonly el: HTMLElement;
  private readonly app: App;
  private readonly onOpen: (sessionId: string) => void;
  private readonly onOpenInNewTab: (sessionId: string) => void;
  private readonly renameSession: (id: string, name: string) => Promise<void>;
  private readonly deleteSession: (id: string) => Promise<void>;
  private readonly onSessionsChanged: () => void;

  private rows = new Map<string, { row: HTMLElement; title: HTMLElement }>();
  private allSessions: SessionInfo[] = [];
  private runningAll = new Set<string>();
  private visibleCount = PAGE_SIZE;
  private moreSentinel: HTMLElement | null = null;
  private moreObserver: IntersectionObserver | null = null;

  constructor(opts: {
    app: App;
    onOpen: (sessionId: string) => void;
    onOpenInNewTab?: (sessionId: string) => void;
    renameSession: (id: string, name: string) => Promise<void>;
    deleteSession: (id: string) => Promise<void>;
    onSessionsChanged: () => void;
  }) {
    this.app = opts.app;
    this.onOpen = opts.onOpen;
    this.onOpenInNewTab = opts.onOpenInNewTab ?? (() => {});
    this.renameSession = opts.renameSession;
    this.deleteSession = opts.deleteSession;
    this.onSessionsChanged = opts.onSessionsChanged;
    this.el = createDiv({ cls: "pi-session-list" });
  }

  /** Toggle run markers on existing rows in place — never rebuild the list,
   *  so live run state can't clobber renames, scroll, or the user's place. */
  setRunningIds(ids: Iterable<string>): void {
    const running = new Set(ids);
    for (const [id, entry] of this.rows) {
      if (!entry.row.isConnected) {
        this.rows.delete(id);
        continue;
      }
      applyRunningMarker(entry.row, running.has(id));
    }
  }

  setLoading(): void {
    this.el.empty();
    for (let i = 0; i < SKELETON_ROWS; i++) {
      const row = this.el.createDiv({ cls: "pi-session-row pi-session-skeleton" });
      row.createDiv({ cls: "pi-session-skeleton-bar pi-session-skeleton-title" });
      row.createDiv({ cls: "pi-session-skeleton-bar pi-session-skeleton-meta" });
    }
  }

  setSessions(sessions: SessionInfo[], runningIds: string[]): void {
    this.el.empty();
    this.rows.clear();
    this.moreObserver?.disconnect();
    this.moreObserver = null;
    this.moreSentinel = null;
    this.runningAll = new Set(runningIds);
    if (sessions.length === 0) {
      this.allSessions = [];
      this.visibleCount = PAGE_SIZE;
      this.el.createDiv({ cls: "pi-session-row pi-session-empty", text: "No sessions" });
      return;
    }
    this.visibleCount = Math.max(PAGE_SIZE, Math.min(this.visibleCount, sessions.length));
    this.allSessions = sessions;
    this.appendRows(0, this.visibleCount);
    if (this.allSessions.length > this.visibleCount) this.attachMoreSentinel();
  }

  /** Scroll-to-bottom handler: append the next PAGE_SIZE rows in place. */
  showMore(): void {
    if (this.visibleCount >= this.allSessions.length) return;
    const from = this.visibleCount;
    this.visibleCount = Math.min(this.visibleCount + PAGE_SIZE, this.allSessions.length);
    this.appendRows(from, this.visibleCount);
    if (this.visibleCount >= this.allSessions.length) {
      this.moreObserver?.disconnect();
      this.moreObserver = null;
      this.moreSentinel?.remove();
      this.moreSentinel = null;
    }
  }

  private appendRows(from: number, to: number): void {
    for (const session of this.allSessions.slice(from, to)) {
      const entry = renderSessionRow(this.el, this.rowOpts(session));
      this.rows.set(session.id, entry);
    }
  }

  buildSessionMenu(
    session: SessionInfo,
    display: string,
    row: HTMLElement,
    title: HTMLElement
  ): Menu {
    return buildSessionMenu(this.rowOpts(session), display, row, title);
  }

  private rowOpts(session: SessionInfo) {
    return {
      app: this.app,
      session,
      running: this.runningAll.has(session.id),
      onOpen: this.onOpen,
      onOpenInNewTab: this.onOpenInNewTab,
      renameSession: this.renameSession,
      deleteSession: this.deleteSession,
      onSessionsChanged: this.onSessionsChanged,
    };
  }

  private attachMoreSentinel(): void {
    this.moreSentinel?.remove();
    this.moreSentinel = this.el.createDiv({
      cls: "pi-session-row pi-session-more",
      text: `scroll for older sessions (${this.allSessions.length - this.visibleCount} more)`,
    });
    if (typeof IntersectionObserver === "undefined") return;
    this.moreObserver?.disconnect();
    this.moreObserver = new IntersectionObserver(
      (entries) => {
        if (entries.some((en) => en.isIntersecting)) this.showMore();
      },
      { rootMargin: "200px" }
    );
    this.moreObserver.observe(this.moreSentinel);
  }
}
