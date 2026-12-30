/**
 * Where the person was, kept in this browser.
 *
 * A laptop browser throws a background tab away when it needs the memory, and opening that tab
 * again reloads the page from scratch. The draft brings the work back; this brings the page back:
 * the same address, and the same distance down it, put back with nothing on screen saying that a
 * reload ever happened.
 *
 * The position is restored over the first few seconds rather than once, because the page is
 * shorter at first paint: the saved answer, the fonts and the images arrive after it, and the
 * distance he was reading at does not exist yet.
 */

interface ViewState {
  hash: string;
  y: number;
  at: number;
}

const KEY = 'mathmate_view';
/** Coming back an hour later is a new visit, not the same place. */
const MAX_AGE_MS = 60 * 60 * 1000;

export function saveView(): void {
  try {
    const state: ViewState = {
      hash: String(window.location.hash || ''),
      y: Math.max(0, Math.round(window.scrollY || 0)),
      at: Date.now(),
    };
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch (_e) {
    // Storage off or full: the page still works, it just comes back at the top.
  }
}

export function clearView(): void {
  try {
    localStorage.removeItem(KEY);
  } catch (_e) {
    // Nothing to clear.
  }
}

/**
 * Keep the position saved as the person reads. The scroll event fires far more often than storage
 * should be touched, so writes are folded into one per frame.
 * Returns the stop function, which saves one last time.
 */
export function trackView(): () => void {
  let queued = false;
  const onScroll = () => {
    if (queued) return;
    queued = true;
    window.requestAnimationFrame(() => {
      queued = false;
      saveView();
    });
  };
  const onHide = () => {
    if (document.visibilityState === 'hidden') saveView();
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('pagehide', saveView);
  return () => {
    window.removeEventListener('scroll', onScroll);
    document.removeEventListener('visibilitychange', onHide);
    window.removeEventListener('pagehide', saveView);
    saveView();
  };
}

/** How far down this page was left, or 0 when there is nothing recent enough to put back. */
export function savedScrollFor(hash: string): number {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as Partial<ViewState> | null;
    if (!parsed || typeof parsed !== 'object') return 0;
    const at = Number(parsed.at) || 0;
    if (!at || Date.now() - at > MAX_AGE_MS) {
      clearView();
      return 0;
    }
    if (String(parsed.hash || '') !== String(hash || '')) return 0;
    const y = Number(parsed.y) || 0;
    return Number.isFinite(y) && y > 0 ? y : 0;
  } catch (_e) {
    return 0;
  }
}

/**
 * Put the page back at `y`, retrying while the page grows under it.
 * Stops as soon as it is there, after about four seconds, or the moment the person touches the
 * page themselves: nothing here should ever fight a hand on the trackpad.
 */
export function restoreScroll(y: number): () => void {
  if (!(y > 0)) return () => undefined;
  let finished = false;
  const timers: number[] = [];
  let previous: ScrollRestoration = 'auto';
  try {
    previous = history.scrollRestoration;
    // Manual while we are placing the page ourselves, so the browser does not race us to it.
    history.scrollRestoration = 'manual';
  } catch (_e) {
    // Older browser: it restores the position itself, which is close enough.
  }

  const finish = () => {
    if (finished) return;
    finished = true;
    timers.forEach((id) => window.clearTimeout(id));
    window.removeEventListener('wheel', finish);
    window.removeEventListener('touchstart', finish);
    window.removeEventListener('keydown', finish);
    window.removeEventListener('pointerdown', finish);
    try {
      history.scrollRestoration = previous;
    } catch (_e) {
      // Nothing to put back.
    }
  };

  const step = () => {
    if (finished) return;
    const height = document.documentElement.scrollHeight;
    if (Math.abs(window.scrollY - y) > 2) {
      window.scrollTo(0, Math.min(y, Math.max(0, height - window.innerHeight)));
    }
    const there = Math.abs(window.scrollY - y) <= 2;
    const pageIsTallEnough = height >= y + window.innerHeight - 4;
    if (there && pageIsTallEnough) finish();
  };

  // The first attempt waits for the first frame; the rest are spaced out so the page has time to
  // finish growing, at no cost between them.
  const delays = [0, 60, 150, 300, 550, 900, 1400, 2000, 2700, 3500];
  delays.forEach((ms) => timers.push(window.setTimeout(step, ms)));
  timers.push(window.setTimeout(finish, 4200));

  window.addEventListener('wheel', finish, { passive: true, once: true });
  window.addEventListener('touchstart', finish, { passive: true, once: true });
  window.addEventListener('keydown', finish, { once: true });
  window.addEventListener('pointerdown', finish, { once: true });

  return finish;
}
