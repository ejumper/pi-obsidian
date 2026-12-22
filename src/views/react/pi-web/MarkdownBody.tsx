// MarkdownBody — renders message prose through Obsidian's MarkdownRenderer so
// it follows the user's theme, typography, and wiki-links natively, with
// per-render Component lifecycle management and streaming render throttling.

import { useEffect, useRef } from "react";
import { Component, MarkdownRenderer } from "obsidian";
import { useTranscriptContext } from "../transcript-context";

const STREAM_RENDER_INTERVAL_MS = 100;

interface MarkdownBodyProps {
  children: string;
  className?: string;
  isStreaming?: boolean;
}

export function MarkdownBody({ children, className, isStreaming }: MarkdownBodyProps) {
  const ref = useRef<HTMLDivElement>(null);
  const ctx = useTranscriptContext();
  const app = ctx?.app ?? null;
  const sourcePath = ctx?.sourcePath ?? "";

  const activeUnloadRef = useRef<(() => void) | null>(null);
  const renderSeqRef = useRef(0);
  const lastRenderAtRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestTextRef = useRef(children);
  const lastRenderedRef = useRef<{ app: unknown; sourcePath: string; text: string } | null>(null);
  latestTextRef.current = children;

  const commitRender = (text: string) => {
    const el = ref.current;
    if (!el || !app) return;
    if (
      activeUnloadRef.current &&
      lastRenderedRef.current &&
      lastRenderedRef.current.app === app &&
      lastRenderedRef.current.sourcePath === sourcePath &&
      lastRenderedRef.current.text === text
    ) {
      return;
    }

    activeUnloadRef.current?.();
    const comp = new Component();
    comp.load();
    let unloaded = false;
    const unloadOnce = () => {
      if (unloaded) return;
      unloaded = true;
      comp.unload();
    };
    activeUnloadRef.current = unloadOnce;
    lastRenderedRef.current = { app, sourcePath, text };
    lastRenderAtRef.current = Date.now();
    const seq = ++renderSeqRef.current;

    el.replaceChildren();
    const holder = document.createElement("div");
    el.appendChild(holder);

    void MarkdownRenderer.render(app, text, holder, sourcePath, comp).then(
      () => {
        if (renderSeqRef.current !== seq) {
          unloadOnce();
          holder.remove();
        }
      },
      () => {
        if (renderSeqRef.current === seq) {
          holder.setText(text);
        } else {
          unloadOnce();
        }
      },
    );
  };

  useEffect(() => {
    if (!app || !ref.current) return;

    if (!isStreaming) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      commitRender(children);
      return;
    }

    const elapsed = Date.now() - lastRenderAtRef.current;
    if (elapsed >= STREAM_RENDER_INTERVAL_MS) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      commitRender(children);
      return;
    }

    if (timerRef.current === null) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        commitRender(latestTextRef.current);
      }, STREAM_RENDER_INTERVAL_MS - elapsed);
    }
  }, [app, sourcePath, children, isStreaming]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      renderSeqRef.current++;
      activeUnloadRef.current?.();
      activeUnloadRef.current = null;
      lastRenderedRef.current = null;
    };
  }, []);

  // markdown-rendered makes Obsidian's prose stylesheet apply without
  // inheriting full-pane reading-view container/scroll rules from
  // .markdown-preview-view.
  const classes = ["markdown-body", "markdown-rendered", className]
    .filter(Boolean)
    .join(" ");
  return <div ref={ref} className={classes} />;
}
