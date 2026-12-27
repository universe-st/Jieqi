/**
 * The thin platform seam between a Cordova Android WebView and the game.
 *
 * Cordova reports Android's lifecycle as `document` events: `backbutton`, `pause` and `resume`.
 * A desktop browser reports none of them, but does report `visibilitychange` when its tab is hidden.
 * The rest of the game should not need to know which container it is running in, so this module
 * normalises all of it into three plain callbacks:
 *
 *   * `onBack`    — Android's hardware/gesture back. Return `true` when the scene consumed it (closed
 *                   a dialog, cancelled a selection, left review…); anything else lets the app exit.
 *   * `onPause`   — the app went to the background (Cordova `pause` or the page became hidden).
 *   * `onResume`  — it came back (Cordova `resume` or the page became visible).
 *
 * ## Deduplication
 *
 * Cordova fires `pause` **and** the WebView flips `document.visibilityState` to `hidden`, in either
 * order depending on Android version. Both describe one trip to the background. Each
 * `installNativeBridge()` call therefore keeps its own foreground flag and calls `onPause` only on
 * the transition to background, and `onResume` only on the transition back. Two independent
 * installs never share state: cleaning one up leaves the other working and removes exactly the
 * listeners it added.
 *
 * ## Back on the desktop
 *
 * `backbutton` never fires in a normal browser. If it is dispatched synthetically and there is no
 * Cordova `navigator.app.exitApp`, the default branch is deliberately a **no-op** — never
 * `history.back()`, which in a single-page game would silently walk out of the page or fight the
 * router. Exiting the app is the native shell's job, and only an actual `app.exitApp` is asked.
 */

export interface NativeBridgeHandlers {
  /** Hardware back was pressed. Return `true` if a scene consumed it; `false`/`undefined` exits the app. */
  onBack?: () => boolean;
  /** The app moved to the background. Called once per transition, even when several signals fire. */
  onPause?: () => void;
  /** The app returned to the foreground. Called once per transition. */
  onResume?: () => void;
}

interface CordovaNavigator extends Navigator {
  app?: {
    exitApp?: () => void;
  };
}

function isHidden(): boolean {
  try {
    if (typeof document.visibilityState === 'string') return document.visibilityState === 'hidden';
    return document.hidden === true;
  } catch {
    return false;
  }
}

/**
 * Asks the native shell to close the app. Only reached when the back handler did not claim the
 * press. Desktop browsers have no `navigator.app`; there the call simply does nothing.
 */
function exitApplication(): void {
  try {
    const candidates: Array<CordovaNavigator['app']> = [];
    if (typeof navigator !== 'undefined') candidates.push((navigator as CordovaNavigator).app);
    if (typeof window !== 'undefined') {
      const host = window.navigator as CordovaNavigator | undefined;
      if (host?.app && host.app !== candidates[0]) candidates.push(host.app);
    }
    for (const app of candidates) {
      if (app && typeof app.exitApp === 'function') {
        app.exitApp();
        return;
      }
    }
  } catch {
    // A restricted WebView may throw from a bridged method. Nothing sensible is left to do.
  }
}

/**
 * Installs the bridge and returns an idempotent cleanup function.
 *
 * All listeners live on `document`; no Cordova plugin or global variable is required, which is what
 * keeps this module usable (and testable) in a plain browser. Each install owns its closures, so
 * calling it twice registers two independent bridges rather than merging their state.
 */
export function installNativeBridge(handlers: NativeBridgeHandlers): () => void {
  if (typeof document === 'undefined') return () => {};

  // The state of the *document* at install time, so the first real transition is the first callback.
  // A bridge installed while the tab is already hidden will not call `onPause`, but its first return
  // to the foreground still calls `onResume` — which is the side that has to restart anything.
  let foreground = !isHidden();
  let disposed = false;

  const goBackground = (): void => {
    if (disposed || !foreground) return;
    foreground = false;
    try {
      handlers.onPause?.();
    } catch (error) {
      console.warn('[jieqi] native bridge: onPause failed', error);
    }
  };

  const goForeground = (): void => {
    if (disposed || foreground) return;
    foreground = true;
    try {
      handlers.onResume?.();
    } catch (error) {
      console.warn('[jieqi] native bridge: onResume failed', error);
    }
  };

  const onBack = (): void => {
    if (disposed) return;
    let consumed = false;
    try {
      consumed = handlers.onBack?.() === true;
    } catch (error) {
      console.warn('[jieqi] native bridge: onBack failed', error);
      consumed = false;
    }
    if (!consumed) exitApplication();
  };

  const onPause = (): void => goBackground();
  const onResume = (): void => goForeground();
  const onVisibilityChange = (): void => {
    if (isHidden()) goBackground();
    else goForeground();
  };

  document.addEventListener('backbutton', onBack as EventListener);
  document.addEventListener('pause', onPause);
  document.addEventListener('resume', onResume);
  document.addEventListener('visibilitychange', onVisibilityChange);

  return () => {
    if (disposed) return;
    disposed = true;
    document.removeEventListener('backbutton', onBack as EventListener);
    document.removeEventListener('pause', onPause);
    document.removeEventListener('resume', onResume);
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}
