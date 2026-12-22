// Server-side path resolution for session cwd decisions (PLAN/PHASES/PHASE-4.md).
//
// The `~` in settings values is display-form; the pi-web API validates cwds
// with existsSync server-side and never expands tildes — so leading `~` is
// resolved through GET /api/home before anything hits the wire.

import type { PiClient } from "../api/client";

interface HomePaths {
  home: string;
  jumperpediaHome: string;
}

const homeCache = new Map<string, HomePaths>();
const homeInflight = new Map<string, Promise<HomePaths>>();

export function clearHomeCache(): void {
  homeCache.clear();
  homeInflight.clear();
}

async function getCachedHome(client: PiClient): Promise<HomePaths> {
  const key = client.baseUrl;
  const cached = homeCache.get(key);
  if (cached) return cached;

  let inflight = homeInflight.get(key);
  if (!inflight) {
    inflight = client
      .getHome()
      .then(({ home, jumperpediaHome }) => {
        const entry: HomePaths = {
          home: home.replace(/\/+$/, ""),
          jumperpediaHome: jumperpediaHome.replace(/\/+$/, ""),
        };
        homeCache.set(key, entry);
        return entry;
      })
      .finally(() => {
        homeInflight.delete(key);
      });
    homeInflight.set(key, inflight);
  }
  return inflight;
}

/** Resolve a settings-form path (may start with `~`) to an absolute server path. */
export async function resolveServerPath(client: PiClient, value: string): Promise<string> {
  const trimmed = value.trim();
  if (!trimmed.startsWith("~")) return trimmed;
  const paths = await getCachedHome(client);
  const rest = trimmed.slice(1); // e.g. "/HalfaCloud/Jumperpedia/..."
  // The server computes the real Jumperpedia location (env-aware — a container's
  // homedir is NOT the host's, e.g. /home/node). `~/HalfaCloud/Jumperpedia…`
  // paths are the pinned convention and map there; anything else uses home.
  const pinned = "/HalfaCloud/Jumperpedia";
  if (rest === pinned || rest.startsWith(`${pinned}/`)) {
    return paths.jumperpediaHome + rest.slice(pinned.length);
  }
  return paths.home + rest;
}

export interface CwdChainInput {
  /** "Default Session Path" setting (empty = unset). */
  defaultPath: string;
  /** cwd of the currently open session, if any. */
  currentCwd: string | null;
  /** cwd of the last created session (persisted). */
  lastCwd: string;
  /** Configured root fallback (the vault-mapping prefix setting). */
  fallbackRoot: string;
}

/**
 * The new-session cwd chain: default path → current session's cwd →
 * last created session's cwd → configured root.
 */
export async function resolveNewSessionCwd(
  client: PiClient,
  input: CwdChainInput
): Promise<string> {
  const chosen =
    input.defaultPath.trim() ||
    input.currentCwd ||
    input.lastCwd.trim() ||
    input.fallbackRoot.trim();
  return resolveServerPath(client, chosen);
}
