/**
 * Music and sound effects.
 *
 * Two independent channels — a looping background track and one-shot cues — with their own volumes,
 * both persisted, plus a master mute. Keeping them separate is the whole point of the settings dialog:
 * a player who wants the music quiet but the pieces audible can have exactly that.
 *
 * ## Why the sound has to wait for a tap
 *
 * Every browser (and the Android WebView the Cordova build runs in) refuses to start audio until the
 * page has had a user gesture. Phaser tracks that in `sound.locked` and unlocks itself on the first
 * input, so the music is *started* eagerly but actually begins on whichever of these comes first: the
 * manager already being unlocked, the `unlocked` event, or the first pointer down. Without this the
 * track would silently never play on a phone.
 *
 * ## Switching, pausing and the two-track rule
 *
 * A track change is a short cross-fade: the outgoing loop falls to silence over {@link BGM_FADE_OUT_MS}
 * while the incoming loop rises over {@link BGM_FADE_IN_MS}. Fades are driven here by a single
 * `setInterval` (not by a scene's tween manager, which pauses with its scene), so a scene hand-over
 * never strands a half-finished fade. At most **two** music instances exist: the incoming/current
 * loop and the one loop fading out. A third switch before the first fade ends stops the old outgoing
 * track immediately and moves the current incoming one into its place, so rapid switching can never
 * stack loops or leave a timer behind.
 *
 * `pause()` is for the native lifecycle (backgrounding the app) and `resume()` / `start(scene)` bring
 * the current `bgmState` back. While paused, no music or cue may start, and both music handles plus
 * any in-flight one-shots are stopped outright — a cue from before the app went away is never resumed
 * from its middle. Music restarts at the freshly computed effective volume, so a mute or slider change
 * made while away (or after returning) is respected without a burst of sound.
 *
 * ## Why there is exactly one of these
 *
 * Phaser's `SoundManager` (and its `CacheManager`) are **game-global** — `scene.sound` is the same
 * object in every scene — so two directors would mean two instances of the same track playing on top of
 * each other the moment the menu hands over to the board. {@link audioDirector} therefore hands out one
 * shared instance, and the two scene-scoped things (queueing files, waiting for a gesture) take the
 * scene as an argument rather than holding one. The music then simply keeps playing across the
 * menu → draw → board transitions.
 */

import Phaser from 'phaser';

/**
 * The looping background tracks, one per game state.
 *
 * The music follows the state: the title screen and the 定先后 draw share the menu track, the board
 * runs the original game track, and an ending plays a dedicated victory / defeat track. Files ship as
 * `bgm-menu.mp3` / `bgm.mp3` / `bgm-win.mp3` / `bgm-lose.mp3` (see `scripts/build-audio.sh`).
 */
export const BGM = {
  /** 开始菜单 — 定先后起即视为对局开始，走 game 曲（见 DrawScene）。 */
  menu: 'bgm-menu',
  /** 对局中 — the original track, unchanged. */
  game: 'bgm',
  /** 胜利. */
  win: 'bgm-win',
  /** 失败. */
  lose: 'bgm-lose',
} as const;

export type BgmState = keyof typeof BGM;

/** The original looping game track. */
export const MUSIC_KEY = BGM.game;

/**
 * Every one-shot cue, mapped to the texture key it was loaded under.
 *
 * The names are the ones the game talks in ("place", "check"); the file names are an implementation
 * detail of `scripts/build-audio.sh`. The set is fixed: all fourteen cues have a file under
 * `public/audio/sfx/`, and a missing key is simply skipped at play time.
 */
export const SFX = {
  /** A HUD button or a menu item was activated. */
  click: 'sfx-click',
  /** A piece was picked up. */
  pick: 'sfx-pick',
  /** A piece landed on a square. */
  place: 'sfx-place',
  /** A face-down piece was turned over — the moment jieqi is about. */
  reveal: 'sfx-reveal',
  /** A piece was captured. */
  capture: 'sfx-capture',
  /** 将军 — somebody's general is under attack. */
  check: 'sfx-check',
  /** The opening shuffle. */
  deal: 'sfx-deal',
  /** A move was taken back. */
  undo: 'sfx-undo',
  win: 'sfx-win',
  lose: 'sfx-lose',
  draw: 'sfx-draw',
  /** The 定先后 piece turning — one cue long enough to cover the whole spin. */
  spin: 'sfx-spin',
  /** That piece settling onto a face. */
  land: 'sfx-land',
  /** 你执红 / 你执黑 — the draw's verdict. */
  omen: 'sfx-omen',
} as const;

export type SfxName = keyof typeof SFX;

const SFX_FILES: Record<SfxName, string> = {
  click: 'ui-click',
  pick: 'pick',
  place: 'place',
  reveal: 'reveal',
  capture: 'capture',
  check: 'check',
  deal: 'deal',
  undo: 'undo',
  win: 'win',
  lose: 'lose',
  draw: 'draw',
  spin: 'spin',
  land: 'land',
  omen: 'omen',
};

const STORAGE_KEY = 'jieqi.audio.v1';

export interface AudioSettings {
  /** 0…1 */
  music: number;
  /** 0…1 */
  sfx: number;
  muted: boolean;
}

export const DEFAULT_SETTINGS: AudioSettings = { music: 0.45, sfx: 0.75, muted: false };

/** How long the outgoing loop takes to fall silent on a state change. Kept inside 260–420 ms. */
export const BGM_FADE_OUT_MS = 280;
/** How long the incoming loop takes to reach the effective volume. Also inside 260–420 ms. */
export const BGM_FADE_IN_MS = 360;

/** One tick of the fade driver, in milliseconds (~60 Hz). Time-based fades end on schedule. */
const FADE_TICK_MS = 16;

/** Relative to the document, so it resolves under Vite's dev server *and* under Cordova's `file://`. */
const AUDIO_BASE = 'audio';

/**
 * Per-cue mix defaults, applied on top of the SFX channel volume.
 *
 * `gain` is a restrained balance: the long authored recordings (deal, spin, the win/lose stings) come
 * down a little so they do not tower over the short physical taps, and click sits lower still because
 * it fires the most often. `jitter` is a tiny random pitch drift for *physical* cues only (pick / place
 * / capture), which keeps repeated moves from sounding machine-stamped; semantic cues (check, reveal,
 * win/lose/draw, the spin and its verdict) are deliberately fixed so they always sound the same.
 * Callers can override either value through `play(name, { volume, detune })` as before.
 */
interface SfxProfile {
  gain: number;
  detune: number;
  jitter: number;
}

const SFX_PROFILES: Record<SfxName, SfxProfile> = {
  click: { gain: 0.72, detune: 0, jitter: 0 },
  pick: { gain: 0.85, detune: 0, jitter: 8 },
  place: { gain: 0.95, detune: -18, jitter: 12 },
  reveal: { gain: 0.95, detune: 0, jitter: 0 },
  capture: { gain: 1.05, detune: 16, jitter: 12 },
  check: { gain: 1.05, detune: 0, jitter: 0 },
  deal: { gain: 0.82, detune: 0, jitter: 0 },
  undo: { gain: 0.82, detune: -12, jitter: 0 },
  win: { gain: 0.98, detune: 0, jitter: 0 },
  lose: { gain: 0.98, detune: 0, jitter: 0 },
  draw: { gain: 0.92, detune: 0, jitter: 0 },
  spin: { gain: 0.9, detune: 0, jitter: 0 },
  land: { gain: 1.0, detune: 0, jitter: 0 },
  omen: { gain: 0.95, detune: 0, jitter: 0 },
};

function clamp01(value: unknown, fallback: number): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(1, Math.max(0, number));
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function load(): AudioSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<AudioSettings>;
    return {
      music: clamp01(parsed.music, DEFAULT_SETTINGS.music),
      sfx: clamp01(parsed.sfx, DEFAULT_SETTINGS.sfx),
      muted: parsed.muted === true,
    };
  } catch {
    // A corrupt or unavailable store is not worth failing a game over.
    return { ...DEFAULT_SETTINGS };
  }
}

/**
 * `volume` is declared on the concrete sound classes (`WebAudioSound`, `HTML5AudioSound`), not on the
 * `BaseSound` that `SoundManager#add` is typed to return — even though every sound Phaser can actually
 * create has one. Narrowing it here beats casting at each use site.
 */
type VolumedSound = Phaser.Sound.BaseSound & { volume: number };

/** One animated volume ramp, keyed by the sound it belongs to. */
interface Fade {
  from: number;
  to: number;
  elapsedMs: number;
  durationMs: number;
  onDone?: () => void;
}

interface EventWaiter {
  emitter: Phaser.Events.EventEmitter;
  event: string;
  fn: () => void;
}

export class AudioDirector {
  /** The game-global sound manager, captured once: it outlives any single scene. */
  private readonly sound: Phaser.Sound.BaseSoundManager;
  /** Also game-global, and what `play()` checks before asking for a key that was never loaded. */
  private readonly cache: Phaser.Cache.CacheManager;
  private settings: AudioSettings = load();
  /** The incoming / current music loop. `null` until a track has been started. */
  private music: VolumedSound | null = null;
  /** The previous loop while it fades out. At most one, and never older than one switch. */
  private outgoing: VolumedSound | null = null;
  /** The state the current (or next) track answers to. `null` until setBgm/start has run. */
  private bgmState: BgmState | null = null;
  /** Set once the loader has finished, so a cue asked for during load is dropped rather than thrown. */
  private ready = false;
  /** True between `pause()` and the next `resume()` / `start()`: nothing may sound while true. */
  private paused = false;
  /** The latest scene's input plugin, for the "first tap unlocks audio" fallback. */
  private input: Phaser.Input.InputPlugin | null = null;
  /** Volume ramps currently being driven, keyed by sound instance. */
  private readonly fades = new Map<VolumedSound, Fade>();
  /** The single timer that drives every fade; `null` when nothing is fading. */
  private fadeTimer: ReturnType<typeof setInterval> | null = null;
  private lastTickMs = 0;
  /** One-shot listeners waiting for the audio context to unlock. */
  private unlockWaiters: EventWaiter[] = [];
  private unlockToken = 0;

  constructor(scene: Phaser.Scene) {
    this.sound = scene.sound;
    this.cache = scene.cache;
  }

  // ---------------------------------------------------------------------------------------------
  // Loading
  // ---------------------------------------------------------------------------------------------

  /** Queues the whole soundtrack. Call from a scene's `preload()`. */
  preload(scene: Phaser.Scene): void {
    // Skip anything already decoded: a second scene (or a restarted one) would otherwise re-download
    // the lot — 3 MB of music, on a phone.
    const queue = (key: string, url: string): void => {
      if (!this.cache.audio.has(key)) scene.load.audio(key, url);
    };
    queue(BGM.menu, `${AUDIO_BASE}/bgm-menu.mp3`);
    queue(BGM.game, `${AUDIO_BASE}/bgm.mp3`);
    queue(BGM.win, `${AUDIO_BASE}/bgm-win.mp3`);
    queue(BGM.lose, `${AUDIO_BASE}/bgm-lose.mp3`);
    for (const name of Object.keys(SFX_FILES) as SfxName[]) {
      queue(SFX[name], `${AUDIO_BASE}/sfx/${SFX_FILES[name]}.mp3`);
    }
    // A missing file must not stop the game from starting: the board is playable in silence.
    scene.load.on(Phaser.Loader.Events.FILE_LOAD_ERROR, (file: { key?: string }) => {
      console.warn(`[jieqi] audio failed to load: ${file?.key ?? 'unknown'}`);
    });
  }

  /**
   * Begins (or re-begins) the music for the current state, waiting for the audio context if the
   * browser has locked it. Calling this after `pause()` counts as a resume.
   */
  start(scene: Phaser.Scene): void {
    this.ready = true;
    this.paused = false;
    // Remember the newest scene's input: if audio is still locked, the fallback tap must be listened
    // for on the screen that is actually up, not on the first scene that ever called start().
    const inputChanged = this.input !== scene.input;
    this.input = scene.input;
    if (this.music?.isPlaying) return;
    if (inputChanged) this.disarmUnlock();
    this.ensureMusic();
  }

  /**
   * Switches the looping track to the one for `state`.
   *
   * Same-state calls are no-ops, so every scene can announce its state in `create()` and only real
   * transitions change anything. Call **before** `start()`: the state then decides which track the
   * first unlock begins, so a scene never plays a frame of the wrong music. A real change cross-fades
   * (see the class comment); a change while `pause()`d (or while waiting for the first unlock) is
   * remembered and applied by the next resume / unlock.
   */
  setBgm(state: BgmState): void {
    if (this.bgmState === state) return;
    this.bgmState = state;
    if (!this.ready || this.paused) return;
    if (!this.music) {
      this.ensureMusic();
      return;
    }
    this.changeMusic();
  }

  /** Starts the right track when there is none; otherwise leaves the playing loop alone. */
  private ensureMusic(): void {
    if (!this.ready || this.paused) return;
    const current = this.music;
    if (current) {
      if (current.isPlaying) return;
      // Something outside the director stopped the loop (a stray stopAll, a torn-down audio graph):
      // drop the dead handle and build a fresh one instead of holding a mute pointer.
      this.cancelFade(current);
      this.music = null;
      this.destroyTrack(current);
    }
    const key = BGM[this.bgmState ?? 'menu'];
    if (!this.cache.audio.has(key)) return;
    if (this.sound.locked) {
      this.armUnlock();
      return;
    }
    this.disarmUnlock();
    this.startTrack(key);
  }

  /** Replaces the current loop with the one for the current `bgmState`, cross-fading if possible. */
  private changeMusic(): void {
    if (!this.ready || this.paused) return;
    if (this.sound.locked && !this.music) {
      this.armUnlock();
      return;
    }
    this.retireCurrent();
    const key = BGM[this.bgmState ?? 'menu'];
    if (this.cache.audio.has(key)) this.startTrack(key);
  }

  /**
   * Moves `music` to `outgoing` and fades it out, stopping whatever was already outgoing. After
   * this returns and before `startTrack()` runs there is no current loop.
   */
  private retireCurrent(): void {
    // Hard-stop the older outgoing loop first: only the loop that was current a moment ago gets a
    // fade, so a burst of setBgm calls can never hold more than two sound instances at once.
    this.dropOutgoing();
    const current = this.music;
    this.music = null;
    if (!current) return;
    const from = this.volumeOf(current);
    this.cancelFade(current);
    if (from <= 0.001 || !current.isPlaying) {
      this.destroyTrack(current);
      return;
    }
    this.outgoing = current;
    this.fadeTrack(current, from, 0, BGM_FADE_OUT_MS, () => {
      if (this.outgoing === current) this.outgoing = null;
      this.destroyTrack(current);
    });
  }

  /** Stops and forgets the fading-out loop immediately (if any), cancelling its ramp. */
  private dropOutgoing(): void {
    const outgoing = this.outgoing;
    this.outgoing = null;
    if (!outgoing) return;
    this.cancelFade(outgoing);
    this.destroyTrack(outgoing);
  }

  /** Creates the loop for `key`, plays it from silence and fades it up to the effective volume. */
  private startTrack(key: string): void {
    // Defensive: callers retire the old loop first, but never leak an instance if one is still here.
    if (this.music) {
      this.cancelFade(this.music);
      this.destroyTrack(this.music);
      this.music = null;
    }
    if (!this.cache.audio.has(key)) return;

    let track: VolumedSound;
    try {
      track = this.sound.add(key, { loop: true, volume: 0 }) as VolumedSound;
    } catch (error) {
      console.warn(`[jieqi] audio unavailable: ${key}`, error);
      return;
    }
    this.music = track;

    let started = false;
    try {
      started = track.play();
    } catch (error) {
      console.warn(`[jieqi] audio could not start: ${key}`, error);
    }
    if (!started) {
      // The context was locked again, or this WebView refused playback. Drop the silent handle and,
      // if it is only the autoplay lock, wait for the next unlock gesture instead of faking a track.
      this.music = null;
      this.destroyTrack(track);
      if (this.sound.locked) this.armUnlock();
      return;
    }

    const target = this.effectiveMusic;
    if (target <= 0) {
      // Muted (or music slider at zero): keep the loop running silently, exactly as before, so the
      // mute toggle and later switches behave the same and unmuting only has to restore the gain.
      this.safeSetVolume(track, 0);
      return;
    }
    this.fadeTrack(track, 0, target, BGM_FADE_IN_MS, () => {
      if (this.music === track) this.safeSetVolume(track, this.effectiveMusic);
    });
  }

  /** Adds or replaces the volume ramp for `sound`. All ramps share one timer. */
  private fadeTrack(
    sound: VolumedSound,
    from: number,
    to: number,
    durationMs: number,
    onDone?: () => void,
  ): void {
    this.fades.set(sound, {
      from: clamp01(from, 0),
      to: clamp01(to, 0),
      elapsedMs: 0,
      durationMs: Math.max(1, durationMs),
      onDone,
    });
    this.ensureTicker();
  }

  private ensureTicker(): void {
    if (this.fadeTimer !== null) return;
    this.lastTickMs = nowMs();
    this.fadeTimer = setInterval(() => this.tickFades(), FADE_TICK_MS);
  }

  private stopTicker(): void {
    if (this.fadeTimer === null) return;
    clearInterval(this.fadeTimer);
    this.fadeTimer = null;
  }

  private tickFades(): void {
    const now = nowMs();
    // Real elapsed time, not a tick count: a throttled timer (or a blocking AI search) still ends the
    // fade on the first tick after the main thread frees up rather than counting frames.
    const dt = Math.max(0, now - this.lastTickMs);
    this.lastTickMs = now;

    for (const [sound, fade] of Array.from(this.fades.entries())) {
      if (!this.fades.has(sound)) continue;
      fade.elapsedMs += dt;
      const t = Math.min(1, fade.elapsedMs / fade.durationMs);
      if (t >= 1) {
        // Delete before the callback: `onDone` destroys outgoing handles and may touch the map.
        this.fades.delete(sound);
        this.safeSetVolume(sound, fade.to);
        try {
          fade.onDone?.();
        } catch (error) {
          console.warn('[jieqi] audio fade completion failed', error);
        }
      } else {
        this.safeSetVolume(sound, fade.from + (fade.to - fade.from) * t);
      }
    }
    if (this.fades.size === 0) this.stopTicker();
  }

  /** Removes one sound's ramp; stops the shared timer when no ramps remain. */
  private cancelFade(sound: VolumedSound): void {
    this.fades.delete(sound);
    if (this.fades.size === 0) this.stopTicker();
  }

  /** Cancels every ramp and the shared timer, without touching volumes or sounds. */
  private cancelFades(): void {
    this.fades.clear();
    this.stopTicker();
  }

  /** The volume a sound has at this instant, taking any in-flight ramp into account. */
  private volumeOf(sound: VolumedSound): number {
    const fade = this.fades.get(sound);
    if (fade) {
      const t = Math.min(1, fade.elapsedMs / fade.durationMs);
      return clamp01(fade.from + (fade.to - fade.from) * t, 0);
    }
    try {
      return clamp01(sound.volume, 0);
    } catch {
      return 0;
    }
  }

  private safeSetVolume(sound: VolumedSound, value: number): void {
    try {
      sound.volume = clamp01(value, 0);
    } catch {
      // A WebView that tore the audio graph down mid-fade must not take the game with it.
    }
  }

  /** Stops and removes a sound from the manager, never throwing if it is already gone. */
  private destroyTrack(sound: VolumedSound | null): void {
    if (!sound) return;
    this.fades.delete(sound);
    if (this.fades.size === 0) this.stopTicker();
    try {
      if (sound.isPlaying || sound.isPaused) sound.stop();
    } catch {
      // Already stopped / destroyed by the runtime.
    }
    try {
      if (this.sound.remove(sound)) return;
    } catch {
      // Fall through to a direct destroy.
    }
    try {
      sound.destroy();
    } catch {
      // Already destroyed.
    }
  }

  /** Removes any pending unlock listeners. Bumps the token so stale callbacks are inert. */
  private disarmUnlock(): void {
    this.unlockToken += 1;
    for (const waiter of this.unlockWaiters) {
      try {
        waiter.emitter.off(waiter.event, waiter.fn);
      } catch {
        // A destroyed emitter cannot hold a callback for us anyway.
      }
    }
    this.unlockWaiters = [];
  }

  /** Waits for the audio context to unlock (or a tap, as a fallback) before starting the music. */
  private armUnlock(): void {
    if (!this.ready || this.paused) return;
    if (this.unlockWaiters.length > 0) return;
    const token = ++this.unlockToken;
    const unlock = (): void => {
      if (token !== this.unlockToken) return;
      this.disarmUnlock();
      this.ensureMusic();
    };
    const candidates: EventWaiter[] = [
      { emitter: this.sound, event: Phaser.Sound.Events.UNLOCKED, fn: unlock },
    ];
    if (this.input) {
      candidates.push({ emitter: this.input, event: Phaser.Input.Events.POINTER_DOWN, fn: unlock });
    }
    for (const waiter of candidates) {
      try {
        waiter.emitter.once(waiter.event, waiter.fn);
        this.unlockWaiters.push(waiter);
      } catch {
        // Ignore a source that cannot register; the other one still works.
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------------------------

  get musicVolume(): number {
    return this.settings.music;
  }

  set musicVolume(value: number) {
    this.settings.music = clamp01(value, this.settings.music);
    // `volume` is a live property on a Phaser sound (it writes straight into the gain node), so a
    // drag in the settings dialog is heard while it happens rather than after it. A fade-in still in
    // flight is cancelled for the live loop: the player just took manual control of its gain.
    this.applyMusicGain();
    this.persist();
  }

  get sfxVolume(): number {
    return this.settings.sfx;
  }

  set sfxVolume(value: number) {
    this.settings.sfx = clamp01(value, this.settings.sfx);
    this.persist();
  }

  get muted(): boolean {
    return this.settings.muted;
  }

  set muted(value: boolean) {
    this.settings.muted = value === true;
    // Keep the loop running at zero rather than stopping it: unmuting mid-track, or switching state
    // while muted, then lands on whatever the current settings say without restarting anything.
    this.applyMusicGain();
    this.persist();
  }

  /** What the settings *say* about the music channel, master mute included. */
  private get effectiveMusic(): number {
    return this.settings.muted ? 0 : this.settings.music;
  }

  /** Pushes the effective music gain straight onto the live loop, cancelling its ramp (if any). */
  private applyMusicGain(): void {
    const current = this.music;
    if (!current) return;
    this.cancelFade(current);
    this.safeSetVolume(current, this.effectiveMusic);
  }

  private persist(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.settings));
    } catch {
      // Private browsing, a full quota — neither is a reason to interrupt play.
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Playback
  // ---------------------------------------------------------------------------------------------

  /**
   * Fires a one-shot cue.
   *
   * Phaser picks an idle instance of the sound, or adds another, so a rapid burst of clicks overlaps
   * instead of cutting itself off. `volume` is passed per play so a change in the settings dialog is
   * audible on the very next cue; the per-cue `SFX_PROFILES` gain and pitch defaults sit underneath
   * the caller's explicit `volume`/`detune`, which still win when supplied.
   */
  play(name: SfxName, options: { detune?: number; volume?: number } = {}): void {
    if (!this.ready || this.paused || this.settings.muted || this.settings.sfx <= 0) return;
    const key = SFX[name];
    if (!this.cache.audio.has(key)) return;
    const profile = SFX_PROFILES[name];
    const jitter = profile.jitter > 0 ? (Math.random() * 2 - 1) * profile.jitter : 0;
    const detune = options.detune ?? profile.detune + jitter;
    const volume = clamp01(this.settings.sfx * profile.gain * (options.volume ?? 1), 0);
    if (volume <= 0) return;
    try {
      this.sound.play(key, {
        volume,
        ...(detune === 0 ? {} : { detune: Math.round(detune) }),
      });
    } catch (error) {
      console.warn(`[jieqi] sound effect failed: ${name}`, error);
    }
  }

  /**
   * Stops the music outright. Nothing calls this in normal play — the track spans every scene — and a
   * later `start()`/`setBgm` restarts from the state that was current (the default menu track after
   * `stop()` has cleared the state).
   */
  stop(): void {
    this.disarmUnlock();
    this.cancelFades();
    this.dropOutgoing();
    const current = this.music;
    this.music = null;
    this.destroyTrack(current);
    this.bgmState = null;
  }

  /**
   * Silences the director for the background: music loops are stopped and removed, pending fades and
   * unlock listeners are cancelled, and every in-flight one-shot is cut off. Nothing can start again
   * (including a cue or a `setBgm` from a visiting scene) until `resume()` or `start(scene)` runs.
   * Idempotent; `bgmState` is kept so the resume knows which track to bring back.
   */
  pause(): void {
    this.paused = true;
    this.disarmUnlock();
    this.cancelFades();
    this.dropOutgoing();
    const current = this.music;
    this.music = null;
    this.destroyTrack(current);
    try {
      // One-shots are stopped, not paused: a tap from before the app went away should never finish
      // when the player returns. `stopAll` also covers cues fired directly through the manager.
      this.sound.stopAll();
      // `stopAll` leaves stopped one-shots in the manager's list; removeAll destroys those handles so
      // a backgrounded session does not keep dead sound objects around. Music handles are already gone.
      this.sound.removeAll();
    } catch {
      // A manager without an audio graph has nothing to silence.
    }
  }

  /**
   * Returns from `pause()`: clears the paused gate and brings the BGM for the current `bgmState`
   * back (defaulting to the menu track if no state was ever set), fading it in at the effective
   * volume — so mute and both sliders are respected. Safe to call repeatedly; a no-op before the
   * first `start(scene)` has marked the loader as finished.
   */
  resume(): void {
    if (!this.ready) return;
    this.paused = false;
    if (this.music?.isPlaying) return;
    this.ensureMusic();
  }

  /** True once a track exists and is actually playing — what an acceptance run asserts on. */
  get musicPlaying(): boolean {
    return this.music?.isPlaying ?? false;
  }
}

/**
 * The one director for the whole game.
 *
 * `SoundManager` and `CacheManager` are game-global (see the class comment), so a second instance would
 * be a second copy of the same loop rather than a second channel. The first caller's scene is only used
 * to reach those two managers; every scene-scoped call takes its scene explicitly.
 */
let shared: AudioDirector | null = null;

export function audioDirector(scene: Phaser.Scene): AudioDirector {
  shared ??= new AudioDirector(scene);
  return shared;
}
