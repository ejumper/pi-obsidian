import { createContext, useContext } from "react";
import type { App } from "obsidian";
import type { SpeakController } from "../speak-context";

export interface TranscriptContextValue {
  app: App;
  sourcePath: string;
  apiBase: string;
  speak: SpeakController | null;
}

export const TranscriptContext = createContext<TranscriptContextValue | null>(null);

export function useTranscriptContext(): TranscriptContextValue | null {
  return useContext(TranscriptContext);
}

export function resolveApiUrl(apiBase: string, path: string): string {
  const base = apiBase.replace(/\/+$/, "");
  if (!base) return path;
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}
