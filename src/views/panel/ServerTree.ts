// ServerTree — the panel's "Folders" mode: a lazy directory tree of a REMOTE
// server filesystem, styled after Obsidian's file explorer and session-oriented
// (every directory carries a pinned "[ New session ]" row plus its sessions).
// Pure DOM (Obsidian createEl/createDiv helpers + setIcon), no React.

import { App, type Menu, setIcon } from "obsidian";
import type { SessionInfo } from "../../api/types";
import { applyRunningMarker, buildSessionMenu, renderSessionRow } from "./session-row";

export interface TreeDirEntry {
  name: string;
  isDir: boolean;
}

export interface ServerTreeOptions {
  /** Absolute server path shown as the tree root, e.g. "/home/u/HalfaCloud/Jumperpedia". */
  rootPath: string;
  /** Lists one directory. 403 "Access denied" surfaces as a muted "error: …" row. */
  listDir: (path: string) => Promise<TreeDirEntry[]>;
  /** Sessions whose cwd == dirPath. */
  getSessions: (dirPath: string) => SessionInfo[];
  onNewSession: (cwd: string) => void;
  onOpenSession: (id: string) => void;
  onOpenInNewTab?: (id: string) => void;
  app: App;
  renameSession: (id: string, name: string) => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  onSessionsChanged: () => void;
  runningIds?: Iterable<string> | (() => Iterable<string>);
}

interface DirNode {
  path: string;
  depth: number;
  expanded: boolean;
  containerEl: HTMLElement;
  rowEl: HTMLElement;
  chevronEl: HTMLElement;
  childrenEl: HTMLElement | null;
}

function normalizeRoot(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

function joinPath(dir: string, name: string): string {
  return dir === "/" ? `/${name}` : `${dir}/${name}`;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string" && err.length > 0) return err;
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    if (typeof rec.error === "string" && rec.error.length > 0) return rec.error;
    if (typeof rec.message === "string" && rec.message.length > 0) return rec.message;
  }
  return err == null ? "unknown error" : String(err);
}

function activateOn(el: HTMLElement, fn: () => void): void {
  el.addEventListener("click", () => fn());
  el.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    ev.preventDefault();
    fn();
  });
}

export class ServerTree {
  readonly el: HTMLElement;

  private readonly listDir: ServerTreeOptions["listDir"];
  private readonly getSessions: ServerTreeOptions["getSessions"];
  private readonly onNewSession: ServerTreeOptions["onNewSession"];
  private readonly onOpenSession: ServerTreeOptions["onOpenSession"];
  private readonly onOpenInNewTab: (id: string) => void;
  private readonly app: ServerTreeOptions["app"];
  private readonly renameSession: ServerTreeOptions["renameSession"];
  private readonly deleteSession: ServerTreeOptions["deleteSession"];
  private readonly onSessionsChanged: ServerTreeOptions["onSessionsChanged"];
  private readonly runningIds: ServerTreeOptions["runningIds"];
  private sessionRows = new Map<string, HTMLElement>();

  private rootPath: string;
  private readonly cache = new Map<string, TreeDirEntry[]>();
  private readonly expanded = new Set<string>();
  private readonly inflight = new Map<string, Promise<TreeDirEntry[]>>();
  private generation = 0;
  private readonly liveContainers = new Set<HTMLElement>();

  constructor(opts: ServerTreeOptions) {
    this.listDir = opts.listDir;
    this.getSessions = opts.getSessions;
    this.onNewSession = opts.onNewSession;
    this.onOpenSession = opts.onOpenSession;
    this.onOpenInNewTab = opts.onOpenInNewTab ?? (() => {});
    this.app = opts.app;
    this.renameSession = opts.renameSession;
    this.deleteSession = opts.deleteSession;
    this.onSessionsChanged = opts.onSessionsChanged;
    this.runningIds = opts.runningIds;
    this.rootPath = normalizeRoot(opts.rootPath);

    this.el = createDiv({ cls: "pi-tree" });
    this.render();
  }

  setRoot(path: string): void {
    this.rootPath = normalizeRoot(path);
    this.cache.clear();
    this.expanded.clear();
    this.render();
  }

  refresh(): void {
    this.cache.clear();
    this.render();
  }

  private render(): void {
    this.generation++;
    this.inflight.clear();
    this.liveContainers.clear();
    this.sessionRows.clear();
    this.el.empty();

    this.fillChildren(this.el, this.rootPath, 0, this.generation);
  }

  private fillChildren(container: HTMLElement, dirPath: string, depth: number, generation: number): void {
    container.empty();
    this.liveContainers.add(container);

    const dirSlot = container.createDiv({ cls: "pi-tree-dirs" });

    const newSession = container.createDiv({
      cls: "pi-tree-new-session",
      attr: { tabindex: "0", role: "button" },
    });
    setIcon(newSession.createSpan({ cls: "pi-tree-new-session-icon" }), "plus");
    newSession.createSpan({ text: "[ New session ]" });
    activateOn(newSession, () => this.onNewSession(dirPath));

    const runningIds = this.runningIdsAt();
    for (const session of this.sessionsFor(dirPath)) {
      const { row } = renderSessionRow(container, this.rowOpts(session, runningIds.has(session.id)));
      this.sessionRows.set(session.id, row);
    }

    const cached = this.cache.get(dirPath);
    if (cached) {
      this.appendDirRows(dirSlot, cached, dirPath, depth, generation);
      return;
    }

    const status = dirSlot.createDiv({ cls: "pi-tree-status", text: "loading…" });
    this.load(dirPath, generation).then(
      (entries) => {
        if (!this.isLive(container, generation)) return;
        status.remove();
        this.appendDirRows(dirSlot, entries, dirPath, depth, generation);
      },
      (err: unknown) => {
        if (!this.isLive(container, generation)) return;
        status.setText(`error: ${errorMessage(err)}`);
      }
    );
  }

  private isLive(container: HTMLElement, generation: number): boolean {
    return generation === this.generation && this.liveContainers.has(container);
  }

  private appendDirRows(
    container: HTMLElement,
    entries: TreeDirEntry[],
    dirPath: string,
    depth: number,
    generation: number
  ): void {
    for (const entry of entries) {
      if (!entry.isDir) continue;
      const node = this.createDirNode(entry, dirPath, depth);
      container.appendChild(node.containerEl);
      if (this.expanded.has(node.path)) {
        this.setNodeExpanded(node, true, generation);
      }
    }
  }

  private createDirNode(entry: TreeDirEntry, dirPath: string, depth: number): DirNode {
    const path = joinPath(dirPath, entry.name);
    const containerEl = createDiv({ cls: "pi-tree-node" });
    const rowEl = containerEl.createDiv({
      cls: "pi-tree-row",
      attr: { tabindex: "0", role: "button", "aria-expanded": "false", title: entry.name },
    });
    const chevronEl = rowEl.createSpan({ cls: "pi-tree-chevron" });
    setIcon(chevronEl, "chevron-right");
    rowEl.createSpan({ cls: "pi-tree-name", text: entry.name });

    const node: DirNode = {
      path,
      depth,
      expanded: false,
      containerEl,
      rowEl,
      chevronEl,
      childrenEl: null,
    };
    activateOn(rowEl, () => this.toggleNode(node));
    return node;
  }

  private toggleNode(node: DirNode): void {
    const expanded = !node.expanded;
    if (expanded) this.expanded.add(node.path);
    else this.expanded.delete(node.path);
    this.setNodeExpanded(node, expanded, this.generation);
  }

  private setNodeExpanded(node: DirNode, expanded: boolean, generation: number): void {
    node.expanded = expanded;
    node.rowEl.setAttribute("aria-expanded", String(expanded));
    setIcon(node.chevronEl, expanded ? "chevron-down" : "chevron-right");

    if (expanded) {
      if (node.childrenEl) return;
      const children = createDiv({ cls: "pi-tree-children" });
      node.containerEl.appendChild(children);
      node.childrenEl = children;
      this.fillChildren(children, node.path, node.depth + 1, generation);
    } else if (node.childrenEl) {
      this.liveContainers.delete(node.childrenEl);
      node.childrenEl.remove();
      node.childrenEl = null;
    }
  }

  private runningIdsAt(): Set<string> {
    const r = this.runningIds;
    const ids = typeof r === "function" ? r() : (r ?? []);
    return new Set(ids);
  }

  private sessionsFor(dirPath: string): SessionInfo[] {
    const sessions = this.getSessions(dirPath).slice();
    sessions.sort((a, b) => (a.modified < b.modified ? 1 : a.modified > b.modified ? -1 : 0));
    return sessions;
  }

  setRunningIds(ids: Iterable<string>): void {
    const running = new Set(ids);
    for (const [id, row] of this.sessionRows) {
      if (!row.isConnected) {
        this.sessionRows.delete(id);
        continue;
      }
      applyRunningMarker(row, running.has(id));
    }
  }

  buildSessionMenu(
    session: SessionInfo,
    display: string,
    row: HTMLElement,
    title: HTMLElement
  ): Menu {
    return buildSessionMenu(this.rowOpts(session, false), display, row, title);
  }

  private rowOpts(session: SessionInfo, running: boolean) {
    return {
      app: this.app,
      session,
      running,
      onOpen: this.onOpenSession,
      onOpenInNewTab: this.onOpenInNewTab,
      renameSession: this.renameSession,
      deleteSession: this.deleteSession,
      onSessionsChanged: this.onSessionsChanged,
    };
  }

  private load(path: string, generation: number): Promise<TreeDirEntry[]> {
    const cached = this.cache.get(path);
    if (cached) return Promise.resolve(cached);

    const pending = this.inflight.get(path);
    if (pending) return pending;

    const tracked = this.listDir(path).then((entries) => {
      if (generation === this.generation) this.cache.set(path, entries);
      return entries;
    });
    const settled = tracked.finally(() => {
      if (this.inflight.get(path) === settled) this.inflight.delete(path);
    });
    this.inflight.set(path, settled);
    return settled;
  }
}
