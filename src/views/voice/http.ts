// Shared checked fetch + timeout + error formatting for voice-mode TTS and STT.

const VOICE_REQUEST_TIMEOUT_MS = 60_000;

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function fetchChecked(
  url: string,
  init: RequestInit,
  what: string,
  timeoutMs = VOICE_REQUEST_TIMEOUT_MS
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(
    () => ctrl.abort(new DOMException("Request timed out", "TimeoutError")),
    timeoutMs
  );
  (timer as unknown as { unref?: () => void }).unref?.();
  let res: Response;
  try {
    res = await fetch(url, init.signal ? init : { ...init, signal: ctrl.signal });
  } catch (err) {
    clearTimeout(timer);
    throw new Error(`${what}: network error (${errText(err)})`);
  }
  clearTimeout(timer);
  if (!res.ok) {
    throw new Error(`${what}: HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`);
  }
  return res;
}
