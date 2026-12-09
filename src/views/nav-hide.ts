// Hide Obsidian's mobile navbar while a pi view is on screen (0.5.38).
//
// The composer already covers the navbar's strip geometrically on every
// platform (Phase 10 takeover: bottom 0 + the thumb-lift padding), but
// stacking decides who paints on top — the app's `.mobile-navbar` rule carries
// no z-index of its own, so iOS buries it behind the composer while Android's
// WebView floats it above (verified against the app's CSS: the bar is ranked
// only in its `is-sliding-sidebar` state). Fighting that with a bigger
// z-index is fragile: the layers above sidedock are status-bar/popover/menu
// and a full-width bottom band would cover bottom-anchored menus.
//
// The app ships a sanctioned hidden state instead — `.is-hidden-nav
// .mobile-navbar` slides the bar off-screen and stops its hit-testing (its
// only consumer in app.css). Toggle that. Claims are counted, so several pi
// tabs coexist and the bar returns only when the last one goes away.

const CLASS = "is-hidden-nav";

const claimants = new Set<object>();
/** Whether the app had hidden the nav before our first claim — if so, we
 *  never take the class away on release (it was not ours to remove). */
let hiddenBeforeClaim = false;

function apply(): void {
  const body = document.body;
  if (claimants.size > 0) body.classList.add(CLASS);
  else if (!hiddenBeforeClaim) body.classList.remove(CLASS);
}

/** `owner` is the claiming view instance — release must pass the same one.
 *  Idempotent, and that is the point: the geometry loop claims every tick,
 *  which doubles as the re-assert against the app's own nav-state toggles
 *  (keyboard/floating-nav) — a no-op the moment the class sticks. */
export function claimNavHide(owner: object): void {
  if (claimants.size === 0) {
    hiddenBeforeClaim = document.body.classList.contains(CLASS);
  }
  claimants.add(owner);
  apply();
}

export function releaseNavHide(owner: object): void {
  if (!claimants.delete(owner)) return;
  if (claimants.size === 0) apply();
}
