// REST client for the pi-web site API. Plain fetch, JSON envelope handling,
// and bounded timeouts so hung network connections fail cleanly.
// Envelope: success is `{success: true, ...}` / bare JSON; failure is `{error}`
// with a non-2xx status (or occasionally 200 — both are treated as errors).

import type {
  AgentCommand,
  AgentMessage,
  AgentRuntimeState,
  SessionContext,
  SessionInfo,
  SessionTreeNode,
} from "./types";

const DEFAULT_TIMEOUT_MS = 30_000;
const LONG_TIMEOUT_MS = 120_000;

export class PiApiError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "PiApiError";
  }
}

export interface SessionsListResponse {
  sessions: SessionInfo[];
  runningSessionIds: string[];
  liveSessionIds: string[];
}

export interface SessionDetailResponse {
  sessionId: string;
  filePath: string;
  info: SessionInfo | null;
  leafId: string;
  tree: SessionTreeNode[];
  context: SessionContext;
  /** TUI-parity context size at open (0.5.17): the bridge estimates it from
   *  the file, so cold sessions show it immediately. tokens: null right after
   *  a compaction (size unknown until the model speaks again). */
  contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
  live: boolean;
}

export interface AgentStateResponse {
  running: boolean;
  state?: AgentRuntimeState;
}

export interface ModelsResponse {
  models: Record<string, string>;
  modelList?: ModelEntry[];
  defaultModel?: { provider: string; modelId: string } | null;
  thinkingLevels?: Record<string, string[]>;
  thinkingLevelMaps?: Record<string, Record<string, string | null>>;
}

export interface ModelEntry {
  id: string;
  name: string;
  provider: string;
}

export interface NewSessionResponse {
  sessionId: string;
  data: unknown;
}

export class ClaimRequiredError extends Error {
  readonly claimRequired = true as const;
}

function withTimeout(
  init: RequestInit | undefined,
  timeoutMs: number
): { init: RequestInit | undefined; clear: () => void } {
  if (init?.signal) return { init, clear: () => {} };
  const ctrl = new AbortController();
  const timer = setTimeout(
    () => ctrl.abort(new DOMException("Request timed out", "TimeoutError")),
    timeoutMs
  );
  (timer as unknown as { unref?: () => void }).unref?.();
  return {
    init: { ...init, signal: ctrl.signal },
    clear: () => clearTimeout(timer),
  };
}

function isTimeoutError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "TimeoutError" || err.name === "AbortError" || /timed out/i.test(err.message))
  );
}

export class PiClient {
  readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  private async fetchJson(
    path: string,
    init?: RequestInit,
    timeoutMs = DEFAULT_TIMEOUT_MS
  ): Promise<{ res: Response; obj: Record<string, unknown> | null; body: unknown }> {
    const { init: timedInit, clear } = withTimeout(init, timeoutMs);
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, timedInit);
    } catch (err) {
      clear();
      if (isTimeoutError(err)) throw new PiApiError(0, "Request timed out");
      throw err;
    }

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      // non-JSON body — handled below
    } finally {
      clear();
    }

    const obj = (body && typeof body === "object" ? body : null) as Record<string, unknown> | null;
    if (!res.ok) {
      // PHASE-21: the bridge's spawn gate refuses to run a session a terminal
      // pi owns — surface it as a typed error the store turns into the
      // kill-and-resume modal instead of a plain send failure.
      if (res.status === 409 && obj?.live === true) {
        throw new ClaimRequiredError(
          typeof obj?.error === "string" && obj.error ? obj.error : "Session is live in a terminal"
        );
      }
      throw new PiApiError(
        res.status,
        typeof obj?.error === "string" && obj.error ? obj.error : `HTTP ${res.status}`
      );
    }
    if (obj && typeof obj.error === "string" && obj.error) {
      throw new PiApiError(res.status, obj.error);
    }
    return { res, obj, body };
  }

  private async request<T>(path: string, init?: RequestInit, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
    const { body } = await this.fetchJson(path, init, timeoutMs);
    return body as T;
  }

  private post<T>(path: string, payload: unknown, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
    return this.request<T>(
      path,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      timeoutMs
    );
  }

  /** GET /api/sessions */
  listSessions(): Promise<SessionsListResponse> {
    return this.request("/api/sessions");
  }

  /** GET /api/sessions — with the bridge's stale-while-revalidate marker:
   *  stale=true means the list came from cache past its fresh window and a
   *  background scan is already running; callers re-fetch until stale=false.
   *  The response shape is validated (0.5.18): a 2xx without a sessions array
   *  used to fall through as a raw "Spread syntax requires ...iterable"
   *  TypeError in the panel — now it names the URL that answered, so a
   *  mispointed instance (wrong host/port, HTML from a proxy) is diagnosable
   *  from the notice alone. */
  async listSessionsMeta(): Promise<SessionsListResponse & { stale: boolean }> {
    const { res, obj } = await this.fetchJson("/api/sessions");
    if (!obj || !Array.isArray(obj.sessions)) {
      const ct = res.headers?.get?.("content-type") ?? null;
      throw new PiApiError(
        res.status,
        `unexpected response from ${this.baseUrl} (HTTP ${res.status}${ct ? `, ${ct}` : ""}) — is this a pi bridge?`
      );
    }
    return {
      ...(obj as unknown as SessionsListResponse),
      stale: res.headers?.get?.("X-Pi-Session-List") === "stale",
    };
  }

  /** GET /api/sessions/:id */
  getSession(id: string): Promise<SessionDetailResponse> {
    return this.request(
      `/api/sessions/${encodeURIComponent(id)}?deferThinking=1&deferMedia=1`
    );
  }

  /** GET /api/sessions/:id/context?leafId= — messages for one tree leaf. */
  getSessionContext(
    id: string,
    leafId?: string
  ): Promise<{ context: { messages: AgentMessage[]; entryIds: string[] } }> {
    const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1" });
    if (leafId) params.set("leafId", leafId);
    return this.request(`/api/sessions/${encodeURIComponent(id)}/context?${params}`);
  }

  /** GET /api/models?cwd= */
  getModels(cwd?: string): Promise<ModelsResponse> {
    const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
    return this.request(`/api/models${qs}`);
  }

  /** POST /api/attachments (multipart) → server-side /tmp path for a file. */
  async uploadAttachment(file: File): Promise<string> {
    const form = new FormData();
    form.append("file", file, file.name);
    const { res, obj } = await this.fetchJson("/api/attachments", { method: "POST", body: form }, LONG_TIMEOUT_MS);
    if (!obj || typeof obj.path !== "string" || !obj.path) {
      throw new PiApiError(res.status, `HTTP ${res.status}`);
    }
    return obj.path;
  }

  /** GET /api/home — server-side home dir (for `~` expansion) + defaults. */
  getHome(): Promise<{ home: string; jumperpediaHome: string; defaultWorkspace?: string }> {
    return this.request("/api/home");
  }

  /** GET /api/files/<path>?type=list — directory listing of the server FS. */
  listDir(path: string): Promise<{ entries: { name: string; isDir: boolean }[]; path: string }> {
    return this.request(
      `/api/files/${encodeURIComponent(path)}?type=list`
    );
  }

  /** POST /api/agent/new — creates a session runtime; body carries the first
   *  command ({type:"prompt", ...}) or {type:"ensure_session"} to create only. */
  async createSession(
    cwd: string,
    body: { type: string } & Record<string, unknown>
  ): Promise<NewSessionResponse> {
    const res = await this.post<NewSessionResponse>("/api/agent/new", { cwd, ...body });
    return { sessionId: res.sessionId, data: res.data };
  }

  /** POST /api/agent/:id — command envelope. */
  sendCommand(sessionId: string, cmd: AgentCommand): Promise<{ data: unknown }> {
    const timeoutMs = cmd.type === "compact" ? LONG_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
    return this.post(`/api/agent/${encodeURIComponent(sessionId)}`, cmd, timeoutMs);
  }

  /** PHASE-21: who owns this session on the bridge's machine (terminal pi?). */
  getSessionOwner(sessionId: string): Promise<{ state: "none" | "live"; pid?: number }> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/owner`);
  }

  /** PHASE-21: kill the terminal pi that owns this session, verify it died.
   *  `runWasCut` = the kill interrupted an in-flight run (→ auto-resume). */
  claimSession(sessionId: string): Promise<{ killed: boolean; runWasCut: boolean }> {
    return this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/claim`,
      { method: "POST" },
      LONG_TIMEOUT_MS
    );
  }

  /** GET /api/agent/:id — {running, state} snapshot for reconciliation. */
  getState(sessionId: string): Promise<AgentStateResponse> {
    return this.request(`/api/agent/${encodeURIComponent(sessionId)}`);
  }

  /** PATCH /api/sessions/:id — rename a session ({name}). */
  renameSession(sessionId: string, name: string): Promise<void> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
  }

  /** DELETE /api/sessions/:id — delete a session. */
  deleteSession(sessionId: string): Promise<void> {
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
    });
  }
}
