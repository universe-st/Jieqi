/**
 * 复盘回放 — the pure data behind the review board.
 *
 * A finished match already holds every move it ever played, but it only holds the *last* position:
 * `JieqiGame.board` is where the pieces ended up, not where they stood after move 17. The replay
 * track rebuilds the whole timeline once, from the deal snapshot taken before the first move plus the
 * move events, by re-applying `Board.makeMove` — the same operation the rules used when the moves
 * were first played, so a reveal, a capture, a 混斗 hand-over and a 迷雾 一骑讨 all replay exactly.
 *
 * ## What a perspective may see
 *
 * 揭棋 hides information on purpose, so a replay has to say *whose eyes* it is borrowing:
 *
 * - `red` / `black` — that side's view. The board is drawn from its end, and in 迷雾 the mist is its
 *   vision after each ply, with the moves that ended outside its vision left out of the log and the
 *   last-move marker (exactly the rules the live board used). A face-down piece stays face down: a
 *   side watching its own game remembers the backs, not the identities it never got to see.
 * - `full` — 全视角: no mist, every identity shown (still dimmed when it was never turned over in
 *   play, the same visual language as the endgame reveal), every move in the log.
 *
 * This module stays free of Phaser and of the DOM so the whole timeline can be unit-tested in Node.
 */

import type { Board } from '../core/board';
import { generateMoves, isKingSafe } from '../core/moves';
import type { MoveEvent } from '../core/rules';
import {
  KIND_NAME,
  type Color,
  type GameMode,
  type Move,
  other,
} from '../core/types';
import { visibleSquares } from '../core/vision';
import { captureLabel } from './tray';

/** Whose eyes a replay frame is drawn through. */
export type ReplayPerspective = 'red' | 'black' | 'full';

/** The order the perspective chips are laid out in the replay header. */
export const REPLAY_PERSPECTIVES: readonly ReplayPerspective[] = ['red', 'black', 'full'];

export const REPLAY_PERSPECTIVE_NAME: Readonly<Record<ReplayPerspective, string>> = {
  red: '红方',
  black: '黑方',
  full: '全视角',
};

/** One row of the replay move log — the same shape the live move log uses. */
export interface ReplayLogRow {
  key: string;
  /** 1-based ply number. Gaps mean "the move happened out of this perspective's sight". */
  index: number;
  color: Color;
  notation: string;
}

/** Everything the board and HUD need to draw one step of the replay. */
export interface ReplayFrame {
  /** 0 = opening position, `total` = the finished game. */
  ply: number;
  total: number;
  perspective: ReplayPerspective;
  /** The position after `ply` moves. A snapshot owned by the track: never mutate it. */
  board: Board;
  /** Draw from black's end (black perspective). */
  flipped: boolean;
  /** 全视角: show every face, dimming the pieces that were never turned over in play. */
  revealAll: boolean;
  /** 迷雾: the squares the perspective can see at this ply, or `null` for "no mist". */
  fog: ReadonlySet<number> | null;
  /** The move that led to this ply, or `null` at the opening / when it was invisible in 迷雾. */
  lastMove: Move | null;
  /** The general in check at this ply, when the perspective would be able to see the check. */
  checkSquare: number | null;
  /** The move that led to this ply, or `null` at the opening. */
  event: MoveEvent | null;
  /** False when this ply's move happened out of the perspective's sight (迷雾 only). */
  eventVisible: boolean;
}

export class ReplayTrack {
  readonly total: number;
  readonly mode: GameMode;
  readonly events: readonly MoveEvent[];
  /** Position after `i` moves, `i = 0…total`. */
  private readonly snapshots: readonly Board[];
  /** Per colour, whether event `i` was visible to that side after the move (迷雾 only; else all true). */
  private readonly visibleBy: Readonly<Record<Color, readonly boolean[]>>;

  private constructor(
    mode: GameMode,
    events: readonly MoveEvent[],
    snapshots: readonly Board[],
    visibleBy: Readonly<Record<Color, readonly boolean[]>>,
  ) {
    this.mode = mode;
    this.events = events;
    this.snapshots = snapshots;
    this.visibleBy = visibleBy;
    this.total = events.length;
  }

  /**
   * Rebuilds the whole timeline.
   *
   * `initial` must be the board as it stood **before the first move** (after the deal or a probe
   * position). It is cloned, so neither the caller's board nor any snapshot can change the other.
   */
  static build(initial: Board, events: readonly MoveEvent[], mode: GameMode): ReplayTrack {
    const board = initial.clone();
    const snapshots: Board[] = [board.clone()];
    for (const event of events) {
      board.makeMove(event.move.from, event.move.to);
      snapshots.push(board.clone());
    }

    const visibleBy: Record<Color, boolean[]> = { red: [], black: [] };
    const eventsCopy = [...events];
    if (mode === 'fog') {
      for (let i = 0; i < eventsCopy.length; i++) {
        const event = eventsCopy[i] as MoveEvent;
        const after = snapshots[i + 1] as Board;
        visibleBy.red.push(visibleSquares(after, 'red').has(event.move.to));
        visibleBy.black.push(visibleSquares(after, 'black').has(event.move.to));
      }
    } else {
      for (let i = 0; i < eventsCopy.length; i++) {
        visibleBy.red.push(true);
        visibleBy.black.push(true);
      }
    }
    return new ReplayTrack(mode, eventsCopy, snapshots, visibleBy);
  }

  /** Clamps a ply request into `0…total`. */
  clamp(ply: number): number {
    if (!Number.isFinite(ply)) return 0;
    return Math.min(this.total, Math.max(0, Math.round(ply)));
  }

  /** The position after `ply` moves (clamped). Owned by the track — treat as read-only. */
  snapshot(ply: number): Board {
    return this.snapshots[this.clamp(ply)] as Board;
  }

  /** The move that led to `ply`, or `null` at the opening. */
  eventAt(ply: number): MoveEvent | null {
    const p = this.clamp(ply);
    return p > 0 ? (this.events[p - 1] ?? null) : null;
  }

  /** Could `perspective` see the move that led to `ply`? True for the opening and for non-迷雾. */
  isVisible(ply: number, perspective: ReplayPerspective): boolean {
    const p = this.clamp(ply);
    if (p <= 0 || perspective === 'full' || this.mode !== 'fog') return true;
    return this.visibleBy[perspective][p - 1] === true;
  }

  /**
   * The move log this perspective would have written down.
   *
   * In 迷雾 a side's log only holds the moves it saw; every row keeps its true 1-based ply number, so
   * a gap reads as "something happened out of sight". The other two modes show the full game.
   */
  logRows(perspective: ReplayPerspective): ReplayLogRow[] {
    const rows: ReplayLogRow[] = [];
    for (let i = 0; i < this.events.length; i++) {
      if (!this.isVisible(i + 1, perspective)) continue;
      const event = this.events[i] as MoveEvent;
      rows.push({
        key: `${i}-${event.move.from}-${event.move.to}`,
        index: i + 1,
        color: event.color,
        notation: event.notation,
      });
    }
    return rows;
  }

  /** The squares visible to a perspective at `ply`, or `null` when there is no mist to draw. */
  fogAt(ply: number, perspective: ReplayPerspective): ReadonlySet<number> | null {
    if (this.mode !== 'fog' || perspective === 'full') return null;
    return visibleSquares(this.snapshot(ply), perspective);
  }

  /** One step of the replay, ready for the board view. */
  frame(ply: number, perspective: ReplayPerspective): ReplayFrame {
    const p = this.clamp(ply);
    const board = this.snapshots[p] as Board;
    const event = p > 0 ? (this.events[p - 1] ?? null) : null;
    const eventVisible = this.isVisible(p, perspective);
    const fog = this.fogAt(p, perspective);
    const revealAll = perspective === 'full';
    const lastMove = event && (eventVisible || revealAll) ? event.move : null;

    let checkSquare: number | null = null;
    const side = board.side;
    if (!isKingSafe(board, side)) {
      const king = board.kingSq[side];
      if (king >= 0) {
        if (revealAll || fog === null) {
          checkSquare = king;
        } else {
          // 迷雾: the check is only announced when the side being shown can see at least one checker —
          // the same gate the live board used (`isCheckVisible`), applied to this perspective's mist.
          for (const move of generateMoves(board, other(side), [])) {
            if (move.to === king && fog.has(move.from)) {
              checkSquare = king;
              break;
            }
          }
        }
      }
    }

    return {
      ply: p,
      total: this.total,
      perspective,
      board,
      flipped: perspective === 'black',
      revealAll,
      fog,
      lastMove,
      checkSquare,
      event,
      eventVisible,
    };
  }

  /**
   * The one-line caption under the replay controls: what just happened, in the perspective's terms.
   *
   * Reuses the same wording as the live status line — 翻出X / 易主 / 吃X — with one deliberate
   * difference: 全视角 names a captured piece that was taken face down (`吃暗卒`), because that is
   * exactly the information the full view is for; a side perspective still shows `吃暗子`.
   */
  caption(ply: number, perspective: ReplayPerspective): string {
    const p = this.clamp(ply);
    if (p <= 0) return '开局布阵 · 红方先行';
    const event = this.events[p - 1] as MoveEvent;
    if (!this.isVisible(p, perspective)) return '迷雾中落子 · 此视角不可见';

    const parts: string[] = [`${event.color === 'red' ? '红' : '黑'} ${event.notation}`];
    if (event.wasHidden && event.revealedKind) {
      const revealed = event.revealedColor ?? event.color;
      const name = KIND_NAME[revealed][event.revealedKind];
      if (this.mode !== 'mixed') parts.push(`翻出${name}`);
      else if (revealed === event.color) parts.push(`翻出己方${name}`);
      else parts.push(`翻出敌方${name} · 易主`);
    }
    if (event.captured) {
      const captured = event.captured;
      if (perspective === 'full') {
        parts.push(`${captured.hidden ? '吃暗' : '吃'}${KIND_NAME[captured.color][captured.kind]}`);
      } else {
        parts.push(captureLabel(captured, perspective, event.color));
      }
    }
    if (p === this.total) parts.push('终局');
    return parts.join(' · ');
  }
}
