// Mobile composer far-left tab button controller: renders open-tab count or
// icon face and dispatches configured press / 500ms long-press actions
// (command or ribbon menu item).

import { type App, Notice, setIcon } from "obsidian";
import type { PiSettings } from "../../settings";
import { executeCommand, findNewTabCommand, findTabOverviewCommand, listCommands } from "../commands";
import { invokeRibbonItem, listRibbonItems } from "../ribbon-items";

export class TabButtonController {
  tabCountEl: HTMLElement | null = null;
  tabBtnEl: HTMLButtonElement | null = null;
  private logged = false;

  constructor(
    private readonly app: App,
    private readonly getSettings: () => PiSettings
  ) {}

  build(parent: HTMLElement): void {
    const btn = parent.createEl("button", {
      cls: "pi-icon-btn pi-tab-btn",
      attr: { "aria-label": "Tabs", title: "Tabs" },
    });
    this.tabBtnEl = btn;
    this.tabCountEl = btn.createSpan({ cls: "pi-tab-count", text: "0" });
    this.update();

    let pressTimer: ReturnType<typeof setTimeout> | null = null;
    let longPressed = false;
    const cancelPress = (): void => {
      if (pressTimer) clearTimeout(pressTimer);
      pressTimer = null;
    };

    btn.addEventListener("pointerdown", () => {
      longPressed = false;
      cancelPress();
      pressTimer = setTimeout(() => {
        pressTimer = null;
        longPressed = true;
        this.runAction("longPress");
      }, 500);
    });
    btn.addEventListener("pointerup", cancelPress);
    btn.addEventListener("pointerleave", cancelPress);
    btn.addEventListener("pointercancel", cancelPress);
    btn.addEventListener("pointermove", cancelPress);
    btn.addEventListener("click", (ev) => {
      if (longPressed) {
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }
      this.runAction("press");
    });
  }

  update(): void {
    if (!this.tabCountEl) return;
    const s = this.getSettings();
    const ribbonPress = s.tabPressKind === "ribbon";
    if (s.tabButtonShowCount) {
      let n = 0;
      this.app.workspace.iterateRootLeaves(() => {
        n++;
      });
      this.tabCountEl.empty();
      this.tabCountEl.setText(String(n));
    } else if (ribbonPress) {
      this.tabCountEl.empty();
      const item = listRibbonItems().find((it) => it.label === s.tabPressRibbonItem);
      const svg = item?.el.querySelector("svg");
      if (svg) this.tabCountEl.appendChild(svg.cloneNode(true));
      else setIcon(this.tabCountEl, "zap");
    } else {
      this.tabCountEl.empty();
      setIcon(this.tabCountEl, "square");
    }
    const label = this.label();
    this.tabBtnEl?.setAttribute("aria-label", label);
    this.tabBtnEl?.setAttribute("title", label);
  }

  private runAction(which: "press" | "longPress"): void {
    const s = this.getSettings();
    const kind = which === "press" ? s.tabPressKind : s.tabLongPressKind;
    if (kind === "ribbon") {
      const label = which === "press" ? s.tabPressRibbonItem : s.tabLongPressRibbonItem;
      if (label && invokeRibbonItem(label)) return;
      new Notice("pi: ribbon item not found");
      return;
    }
    const explicit = which === "press" ? s.tabPressCommand : s.tabLongPressCommand;
    const id =
      explicit ||
      (which === "press" ? findTabOverviewCommand(this.app) : findNewTabCommand(this.app));
    if (!id) {
      if (which === "longPress") {
        this.app.workspace.getLeaf("tab");
        return;
      }
      new Notice("pi: tab overview command not found");
      return;
    }
    if (!executeCommand(this.app, id)) {
      new Notice("pi: command failed");
      return;
    }
    if (!this.logged) {
      this.logged = true;
      console.log(`pi: tab button ${which} -> ${id}`);
    }
  }

  private label(): string {
    const s = this.getSettings();
    if (s.tabPressKind === "ribbon") {
      return listRibbonItems().find((it) => it.label === s.tabPressRibbonItem)?.label ?? "Ribbon item";
    }
    if (s.tabPressCommand) {
      return listCommands(this.app).find((c) => c.id === s.tabPressCommand)?.name ?? "Command";
    }
    return "Tabs";
  }
}
