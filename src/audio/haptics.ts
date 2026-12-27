/**
 * Haptics — short, restrained vibration patterns for touch feedback.
 *
 * The W3C Vibration API is a "best effort" surface: iOS Safari does not expose it, some WebViews
 * ignore it without a user gesture, and privacy modes can throw. Every call here is therefore
 * guarded so a missing or hostile `navigator.vibrate` degrades to silence, never to an exception
 * during a tap. The Android WebView behind Cordova does honour it, which is where it matters.
 *
 * The preference lives in its own `localStorage` key (`jieqi.haptics.v1`) and defaults to **on**:
 * a player who has never touched the setting should still feel a piece land, and switching it off
 * is one checkbox. Like the other stores in the project it is a small JSON object and every read
 * or write is guarded — a corrupt store, private browsing or a full quota simply keeps the default.
 *
 * Patterns are deliberately quiet: a selection tick is 10 ms, ordinary moves are 15–25 ms, and the
 * longest cue (error) is three short pulses under a quarter of a second. Vibration is punctuation,
 * not a second soundtrack.
 */

export type HapticKind =
  | 'selection'
  | 'light'
  | 'medium'
  | 'heavy'
  | 'success'
  | 'warning'
  | 'error';

/** The key `Haptics` persists its preference under. Exported for tests and for reset flows. */
export const HAPTIC_STORAGE_KEY = 'jieqi.haptics.v1';

/**
 * Vibration patterns in milliseconds, in the `navigator.vibrate` grammar: a bare number is one
 * pulse; an array alternates pause / buzz / pause / buzz … so the odd-length arrays below start
 * and end on a pulse.
 */
const PATTERNS: Record<HapticKind, number | number[]> = {
  /** A control was pressed or a choice was made. Barely there. */
  selection: 10,
  /** Picking a piece up, a small confirmation. */
  light: 15,
  /** A piece landing on a square. */
  medium: 25,
  /** A capture or other weighty moment. */
  heavy: [30, 40, 45],
  /** A win, a completed flow. A rising-feeling triplet. */
  success: [20, 35, 30],
  /** A warning — check, forbidden move. */
  warning: [40, 50, 40],
  /** A loss or a hard refusal. The longest pattern, still under 200 ms. */
  error: [60, 50, 60],
};

/** Anything that is not an explicit `false` reads as "on", including a missing or corrupt value. */
function loadEnabled(): boolean {
  try {
    const raw = localStorage.getItem(HAPTIC_STORAGE_KEY);
    if (!raw) return true;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'boolean') return parsed;
    if (parsed !== null && typeof parsed === 'object' && 'enabled' in parsed) {
      return (parsed as { enabled?: unknown }).enabled !== false;
    }
    return true;
  } catch {
    // No store at all (SSR, Node tests) or a corrupted entry: haptics stay on.
    return true;
  }
}

export class Haptics {
  private on = loadEnabled();

  /** True when the runtime exposes a callable `navigator.vibrate` at all. */
  get supported(): boolean {
    try {
      return typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function';
    } catch {
      return false;
    }
  }

  /** Whether pulses are currently allowed (default: true). */
  get enabled(): boolean {
    return this.on;
  }

  /**
   * Turns haptics on or off and remembers the choice. Even when the device has no vibration motor
   * the preference is still stored, so the checkbox reports the same state everywhere.
   */
  setEnabled(value: boolean): void {
    this.on = value === true;
    try {
      localStorage.setItem(HAPTIC_STORAGE_KEY, JSON.stringify({ enabled: this.on }));
    } catch {
      // Private browsing or a full quota: keep the in-memory choice, drop the persistence.
    }
  }

  /** Fires one pattern. Never throws; a missing or throwing vibration API is a silent no-op. */
  pulse(kind: HapticKind): void {
    if (!this.on) return;
    const pattern = PATTERNS[kind];
    if (pattern === undefined) return;
    try {
      if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
      navigator.vibrate(pattern);
    } catch {
      // Permission denied, no motor, an exotic WebView — all handled the same way: nothing happens.
    }
  }
}

/** The shared instance every scene talks to. */
export const haptics = new Haptics();
