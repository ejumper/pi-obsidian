# PHASE-21 — Session claim (terminal handoff)

Status: implemented (0.5.36, 2026-11-28). Two as-built deviations below. User calls:
modal buttons [Yes]/[No]; restore-path No → new-session fallback; every step visible
(modal + "finishing turn..." loader during the claim).

## Problem

Sessions started in the pi TUI can't be safely continued in pi-obsidian: a terminal pi and a
bridge pi appending to the same session JSONL clobber each other (two writers, divergent
edits). Today pi-obsidian will happily start a duplicate writer. The goal (user workflow):
start a session in the terminal at the desktop, step away, open the same session on the phone
and have pi-obsidian **take it over** — killing the terminal's process first and resuming the
cut run with "continue working".

## Decisions (user, 2026-11-28)

- **Modal at session open, not a button.** The feature is an ownership invariant with a
  prompt attached: pi-obsidian never creates a process for a session while a terminal pi owns
  it, *unless* the user agrees to kill the terminal first. This also refuses accidental
  duplicate sessions for free.
- **No mid-run detection.** Rule is "does this session have a process → kill it", idle or
  mid-run. Correctness comes from exclusion (kill-then-spawn), not from state detection.
- **Kill-then-spawn, strictly.** Nothing spawns from the bridge until the terminal process is
  confirmed dead.
- **"continue working" = hardcoded** (no prompt template — minimal instruction by design),
  fired only when the kill actually cut a run (**file cue**, see below). If the terminal was
  idle, just open the session — don't send a confusing no-op prompt.
- **Modal text has no machine name** — the user knows which machine; the session opened there.
- **New extension** for the registry; **pi-live stays untouched** (it was the abandoned
  streaming attempt — borrow its patterns only).
- **Per-machine honesty**: the check runs against the tab's *bound* machine's processes. A tab
  bound elsewhere treats the session as "not open here".

## Research findings (pi 1.7.0 harness)

- **No /proc truth.** No pidfile/lock/registry per running session; the JSONL is not held
  open (open/append/close per entry); argv carries the session id only for `pi --session <id>`
  launches (`pi --continue <id>` does not exist — `-c` is boolean). A registry written by an
  extension is the *only* reliable session→pid mapping.
- **SIGTERM is the graceful kill**: abort → settle active response (the aborted turn *is*
  persisted: last assistant message gets `stopReason: "aborted"`) → `session_shutdown` →
  `killTrackedDetachedChildren()` → clean exit. **SIGINT/SIGKILL are hard death** — no save,
  children survive, hooks don't fire. Never use them as the first signal.
- **Tool children are `detached: true`** (own process groups) — killing pi's process group
  does NOT reach them and pi may share its pgid with the launcher shell. **Group-kill is
  forbidden**; pi's SIGTERM handler reaps the tracked children itself, and leftovers are
  swept by walking /proc descendants (`kill(-<child>)` per detached group leader).
- JSONL appends are synchronous per-entry; a torn last line is the worst case and readers
  tolerate it.
- Extension hooks: `session_start` / `session_shutdown` (fires on quit and on SIGTERM, not on
  SIGKILL/crash) + `process.on("exit")` belt-and-braces — the exact pi-live pattern
  (atomic tmp+rename registry publish, unlink on shutdown).

## Design

### 1. `session-registry` extension (new, pi TUI side)

`~/.pi/agent/extensions/session-registry/index.ts` — registry only, no HTTP/commands:

- `session_start` → atomically write `~/.pi/agent/running/<sessionId>.json` =
  `{ pid, sessionFile, cwd, startedAt }` (tmp + rename, pi-live pattern).
- `session_shutdown` + `process.on("exit")` → unlink it.
- Deploy: desktop first (where the TUI is used), laptop later. A TUI launched with extensions
  disabled (`-ne`) or on an undeployed machine registers nothing — see Risks.

### 2. pi-bridge: owner lookup, claim, spawn gate

- `lib/session-claim.ts`:
  - `getOwner(sessionId)` → `{ state: "none" | "live" | "stale", pid? }` — reads the registry
    file, validates the pid against /proc (dead pid → stale → auto-clean the file).
  - `claim(sessionId)` → snapshot the session's last entry (for the file cue) → **SIGTERM**
    the pid → ~2s grace → SIGKILL pi if needed + /proc descendant sweep → verify gone →
    unlink registry → return `{ killed, runWasCut }` (409 if the process could not be killed;
    the invariant holds — nothing spawns).
- Routes: `GET /api/sessions/:id/owner`, `POST /api/sessions/:id/claim`.
- **Spawn gate (the authority):** wherever the bridge creates a pi process for a session (the
  RPC manager spawn path), call `getOwner()` first — live foreign owner → `409
  { claimRequired: true }`. This is the single choke point that makes double-writers
  impossible even if the plugin UI is bypassed or stale.
  *As-built: this gate ALREADY existed* — `lib/live-bridge.ts` (pi-live registry reader) +
  `isLive` 409s in `app/api/agent/[id]/{,events}/route.ts`. Kept as-is; the plugin detects
  the existing `{error, live: true}` 409 shape and turns it into the modal.
- Registry dir `~/.pi/agent/running/` (env override `PI_RUNNING_DIR`).

### 3. pi-obsidian: guarded open + modal + auto-resume

- `PiClient`: `getSessionOwner(id)`, `claimSession(id)`.
- **Guarded open** (one funnel in ChatView, e.g. `openSessionGuarded`) routed from every open
  path (restore `maybeRestore` :202, panel/picker pick :1006, fork :238, commands):
  - owner `live` → modal: **"This session is open in the terminal. Kill it and resume
    here?"** `[Yes]` `[No]` — Yes → `claimSession` → open → auto-resume; No → don't open
    (on the restore path: fall back to new-session + notice, per PHASE-16 policy).
  - owner `none`/`stale` → open normally (silent).
- **Send backstop**: send paths catch the bridge's `409 claimRequired` → the same modal →
  Yes → claim → resend the preserved payload (0.5.24 pendingPrompt/draft machinery); No →
  the existing draft-restore path.
- **Auto-resume**: after claim+open, if `runWasCut` → send `"continue working"` through the
  normal send path; if not (idle terminal) → just open, no message. Brief Notice on the kill
  ("closed the terminal session").
- **File cue (`runWasCut`)**: computed bridge-side by comparing the session's last entry
  before vs after the kill — true iff the kill appended a new last entry that is an assistant
  message with `stopReason === "aborted"`. A pre-existing user abort (Esc earlier, terminal
  idle since) appends nothing at claim time → correctly no auto-resume.
  *As-built, e2e-confirmed*: a mid-tool-run kill leaves exactly
  `assistant(toolUse) → toolResult → assistant(stopReason:"aborted")` — the settled aborted
  turn IS the last entry. The owner route returns `none|live` only (dead-pid entries
  self-sweep on read, so "stale" is unobservable by design).

## Verification (walk before release)

As-built results (2026-11-28):
1. ✅ Extension lifecycle 5/5 (`session-registry`): registry appears in `-p` runs with the
   right shape; SIGTERM → unlinked (graceful path); SIGKILL → file survives (stale, later
   self-cleaned); clean run → no leftovers.
2. ✅ Bridge e2e on real processes (pty'd interactive pi, mid `sleep 12` tool run):
   `owner → {"state":"live","pid":N}`; `claim → {"killed":true,"runWasCut":true}`; the pi
   pid AND its detached `sleep` child died; registry unlinked; the file cue matched.
   The route-table gotcha: server.ts needs explicit imports + segment registrations.
3. ✅ Plugin paths (claim-flow-check.mjs, 23 assertions): modal Yes/No, claim failure
   invariant, no-owner fast path, send-backstop retry + declined-draft-restore,
   "finishing turn" loader visibility. Gate 348 assertions / 15 checks.
4. ⬜ On-device walk (user): terminal mid-run → phone opens → Yes → terminal exits, run
   resumes with "continue working"; idle terminal → no auto-resume; no terminal → unchanged.

1. Extension: open a TUI session → registry file exists with pid; quit → gone; external
   SIGTERM → gone; SIGKILL → file remains → claim flow cleans it.
2. Bridge (script/manual against a real TUI session): owner states none/live/stale; claim
   mid-run → SIGTERM kill, a running bash tool child dies too, `runWasCut: true`; claim idle →
   `runWasCut: false`; unkillable → 409 and no spawn.
3. Plugin paths: modal confirm/cancel at open (incl. the app-restart restore case); modal
   confirm/cancel at send (cancel restores the draft); auto-resume fires iff `runWasCut`;
   no-TUI open is unchanged.
4. Harness: new `test/claim-flow-check.mjs` (mock client: owner states × modal outcomes ×
   `runWasCut`) + extend `send-restore-check.mjs` for the 409-cancel path. `npm run check`
   green (325 assertions + new).
5. On-device walk (desktop): terminal session mid-run → open in pi-obsidian → Yes → terminal
   exits, the run resumes with "continue working" appended; idle terminal → no auto-resume;
   no terminal → opens exactly as today.

## Release & deploy

- pi-obsidian 0.5.36 (plugin) — gate + changelog + gh release as usual.
- pi-bridge: new lib + routes + spawn gate → version bump → redeploy all installs (desktop
  :30142, srv-global :30143, container :30142, laptop :30142).
  *As-built: desktop/srv-global/container deployed (307ad1b4 + aff4c7df); laptop PENDING
  (offline). The container's checkout lives at `/opt/pi-bridge/data/pi-agent-repo` (pull from
  the sync remote, then `docker restart pi-bridge`).*
- `session-registry` extension: install to `~/.pi/agent/extensions/` on machines where the
  TUI is used (desktop first).

## Risks & known gaps

- **Registry blind spots** (accepted per decisions): extensions disabled (`-ne`), extension
  not deployed, or a crashed SIGKILL'd TUI never cleaning up. Stale files are auto-cleaned;
  the blind-spot case can double-write — same exposure as today, never worse.
- PID reuse (stale file + recycled pid) — optional hardening: record `/proc/<pid>` starttime
  at write and validate at read. Low priority.
- A modal at app start (restore path) is slightly intrusive but correct.

## Out of scope

- The reverse handoff (TUI slash command taking a session back from the bridge) — dropped.
- pi-live changes — untouched; monitoring/reload UX; message templates.
