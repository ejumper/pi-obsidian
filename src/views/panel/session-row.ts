// Shared session-row DOM, running indicator, inline rename, context menu, and
// delete confirmation used by both SessionList (Recent) and ServerTree (Folders).

import { App, Menu, Notice, setIcon } from "obsidian";
import { ConfirmModal } from "../confirm-modal";
import type { SessionInfo } from "../../api/types";
import { stripVoiceBlocks } from "../voice/banner-state";

export const SESSION_TITLE_MAX_CHARS = 70;
const LONG_PRESS_MS = 500;
const LONG_PRESS_DRIFT_PX = 10;

export interface SessionRowOptions {
  app: App;
  session: SessionInfo;
  running: boolean;
  onOpen: (sessionId: string) => void;
  onOpenInNewTab?: (sessionId: string) => void;
  renameSession: (id: string, name: string) => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  onSessionsChanged: () => void;
}

/** "2025-01-02T03:04:05…" → "2025-01-02 03:04"; falls back to Date, then raw. */
export function formatModified(iso: string): string {
  const sliced = iso.slice(0, 16).replace("T", " ");
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(sliced)) return sliced;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Toggle the right-aligned running spinner on an existing row in place. */
export function applyRunningMarker(row: HTMLElement, on: boolean): void {
  row.toggleClass("is-running", on);
  const existing = row.querySelector(":scope > .pi-session-running");
  if (on && !existing) {
    const spin = row.createSpan({ cls: "pi-session-running" });
    setIcon(spin, "loader-circle");
  } else if (!on && existing) {
    existing.remove();
  }
}

/** Inline, file-explorer-style rename: swap the title's text for an input.
 *  Enter or blur commits (empty/unchanged restores without calling back),
 *  Escape cancels. `row` is flagged `.pi-renaming` so its click/keydown
 *  handlers never activate the session while the input is open. */
export function startInlineRename(
  row: HTMLElement,
  title: HTMLElement,
  initial: string,
  onCommit: (name: string) => void
): void {
  if (row.hasClass("pi-renaming")) return;
  row.addClass("pi-renaming");
  const prevHtml = title.innerHTML;
  title.empty();
  const input = title.createEl("input", { cls: "pi-session-rename", value: initial });
  let finished = false;
  const finish = (commit: boolean): void => {
    if (finished) return;
    finished = true;
    const value = input.value.trim();
    title.innerHTML = prevHtml;
    row.removeClass("pi-renaming");
    // Ending a rename (blur from a click on the row) must not ALSO open the
    // session: the next press consumes this flag before its click lands.
    row.addClass("pi-rename-just-done");
    if (commit && value && value !== initial) onCommit(value);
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
  input.addEventListener("contextmenu", (ev) => ev.stopPropagation());
  input.addEventListener("blur", () => finish(true));
  input.focus();
  input.select();
}

async function runAndRefresh(
  action: Promise<void>,
  what: string,
  onSessionsChanged: () => void
): Promise<void> {
  try {
    await action;
  } catch (e) {
    new Notice(`pi: ${what} — ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    onSessionsChanged();
  }
}

export function buildSessionMenu(
  opts: SessionRowOptions,
  display: string,
  row: HTMLElement,
  title: HTMLElement
): Menu {
  const { app, session, onOpenInNewTab, renameSession, deleteSession, onSessionsChanged } = opts;
  const menu = new Menu();
  if (onOpenInNewTab) {
    menu.addItem((item) =>
      item
        .setTitle("Open in new tab")
        .setIcon("plus")
        .onClick(() => onOpenInNewTab(session.id))
    );
  }
  menu.addItem((item) =>
    item
      .setTitle("Rename")
      .setIcon("pencil")
      .onClick(() =>
        startInlineRename(
          row,
          title,
          stripVoiceBlocks(session.name || session.firstMessage || "(empty)"),
          (name) => void runAndRefresh(renameSession(session.id, name), "rename failed", onSessionsChanged)
        )
      )
  );
  menu.addItem((item) =>
    item
      .setTitle("Delete")
      .setIcon("trash")
      .onClick(() => {
        new ConfirmModal(
          app,
          "Delete session",
          `Delete "${display}"? This cannot be undone.`,
          "Delete",
          () => runAndRefresh(deleteSession(session.id), "delete failed", onSessionsChanged)
        ).open();
      })
  );
  return menu;
}

/** Build and wire one `.pi-session-row` inside `parent`. */
export function renderSessionRow(
  parent: HTMLElement,
  opts: SessionRowOptions
): { row: HTMLElement; title: HTMLElement } {
  const { session, running, onOpen } = opts;
  const row = parent.createDiv({
    cls: "pi-session-row",
    attr: { tabindex: "0", role: "button" },
  });
  const display = stripVoiceBlocks(session.name || session.firstMessage || "(empty)").slice(
    0,
    SESSION_TITLE_MAX_CHARS
  );
  const title = row.createDiv({
    cls: "pi-session-title",
    text: display,
  });
  applyRunningMarker(row, running);
  row.createDiv({
    cls: "pi-session-meta",
    text: `${session.id.slice(0, 8)} · ${formatModified(session.modified)} · ${session.cwd}`,
  });

  let pressTimer: ReturnType<typeof setTimeout> | null = null;
  let pressAt = { x: 0, y: 0 };
  let longPressed = false;
  const cancelPress = (): void => {
    if (pressTimer) clearTimeout(pressTimer);
    pressTimer = null;
  };

  row.addEventListener("click", () => {
    if (longPressed) {
      longPressed = false;
      return;
    }
    if (row.hasClass("pi-renaming") || row.hasClass("pi-rename-just-done")) return;
    onOpen(session.id);
  });
  row.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    if (row.hasClass("pi-renaming")) return;
    ev.preventDefault();
    onOpen(session.id);
  });
  row.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    if (longPressed) return;
    cancelPress();
    longPressed = true;
    buildSessionMenu(opts, display, row, title).showAtMouseEvent(ev);
  });
  row.addEventListener("pointerdown", (ev) => {
    longPressed = false;
    if (row.hasClass("pi-renaming")) return;
    row.removeClass("pi-rename-just-done");
    if (ev.button !== 0) return;
    cancelPress();
    pressAt = { x: ev.clientX, y: ev.clientY };
    pressTimer = setTimeout(() => {
      pressTimer = null;
      longPressed = true;
      buildSessionMenu(opts, display, row, title).showAtPosition(pressAt);
    }, LONG_PRESS_MS);
  });
  row.addEventListener("pointerup", cancelPress);
  row.addEventListener("pointercancel", cancelPress);
  row.addEventListener("pointermove", (ev) => {
    if (!pressTimer) return;
    if (
      Math.abs(ev.clientX - pressAt.x) > LONG_PRESS_DRIFT_PX ||
      Math.abs(ev.clientY - pressAt.y) > LONG_PRESS_DRIFT_PX
    ) {
      cancelPress();
    }
  });

  return { row, title };
}
