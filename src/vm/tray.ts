/**
 * The captured-piece trays, as data.
 *
 * This is the one place that decides what a tray is allowed to show, and it is deliberately a pure
 * function over the move list rather than a method on the scene: the rule has three branches and they
 * are the whole feature, so they belong somewhere a test can drive directly.
 *
 * The rule (R7 read carefully — 己方暗子被吃后，自己是不能看到暗子是什么棋):
 *
 * | how the piece left the board            | what the losing side's tray shows |
 * | --------------------------------------- | --------------------------------- |
 * | face up, in front of everybody          | the real face, solid              |
 * | face down, **taken by the viewer**      | the real face, half transparent   |
 * | face down, **taken by the opponent**    | a face-down piece — identity hidden |
 *
 * The middle row is the part that is easy to get wrong: the rule stops the *loser* from looking, but
 * the capturer turned the piece over in their hand.
 *
 * The last row is a rule about *time* rather than about sides, and it is the one exception: while the
 * match is running, the loser's tray keeps its face-down chips face down; once it is over,
 * {@link TrayOptions.revealHidden} turns them all up (dimmed), which is the tray's half of the same
 * endgame reveal the board does with its remaining 暗子.
 *
 * ## 混斗
 *
 * One thing has to be said differently there: a 混斗 deal can put a red piece on black's half, so red
 * can capture a piece that was *really red* — and then "the tray of the side that lost it" and "the
 * tray of the side that took it" are the same tray. What the trays are really about is **who did the
 * capturing** (the capturer is the one who turned the piece over in their hand, which is the whole of
 * R7), so {@link mixedTrayChips} keys on the capturer instead of on the captured colour. In 标准 the
 * two are the same thing — only the enemy's pieces can be taken — which is why the mode is the only
 * difference between the two functions.
 */

import type { CapturedInfo, MoveEvent } from '../core/rules';
import { KIND_NAME, type Color, type Kind, other } from '../core/types';

export interface CapturedChip {
  key: string;
  /** Colour of the piece that was taken, i.e. the side that lost it. */
  color: Color;
  /** The identity to draw, or `null` for a chip that must be shown face down. */
  kind: Kind | null;
  /** Draw the face half-transparent, because the viewer took this one while it was still hidden. */
  dimmed: boolean;
}

/**
 * Builds the tray of pieces taken **from** `capturedColor`, as `viewer` should see it.
 *
 * The tray belongs to whoever did the capturing, which is always `other(capturedColor)` — so the
 * viewer is either the capturer (and gets to see hidden captures) or the loser (and does not).
 *
 * `revealHidden` lifts the last row of that table once the match is over: R7 stops the *loser* from
 * having a look while there is still a game to play, and there is nothing left to protect after the
 * result. Same argument as the board turning its remaining 暗子 over — and the chip that comes back is
 * the dimmed one, which is already the tray's way of saying "this was taken face down".
 */
export interface TrayOptions {
  /** Show the identity of pieces that were captured while face down, whatever the viewer's side. */
  revealHidden?: boolean;
}

/**
 * 迷雾: the events whose result the player actually saw, for tray building.
 *
 * In every other mode the whole move list is public, so the list passes through unchanged. In 迷雾
 * an AI move that ended outside the player's vision is as hidden as the piece it moved — showing
 * its capture in a tray would reveal both that the capture happened and which piece was lost
 * (the move log already drops the same rows). Once the match is over the record is public again —
 * `revealAll` is the tray's twin of the end-of-match board reveal.
 */
export function visibleTrayEvents<T>(
  events: readonly T[],
  visiblePlies: readonly boolean[],
  fog: boolean,
  revealAll: boolean,
): readonly T[] {
  if (!fog || revealAll) return events;
  return events.filter((_, index) => visiblePlies[index] === true);
}

export function trayChips(
  events: readonly MoveEvent[],
  viewer: Color,
  capturedColor: Color,
  options: TrayOptions = {},
): CapturedChip[] {
  const capturer = other(capturedColor);
  const viewerIsCapturer = capturer === viewer;
  const revealed = options.revealHidden === true;
  const chips: CapturedChip[] = [];
  let index = 0;
  for (const event of events) {
    const captured = event.captured;
    if (!captured || captured.color !== capturedColor) continue;
    const maySee = !captured.hidden || viewerIsCapturer || revealed;
    chips.push({
      // The piece id keeps the key stable across a rebuild, so the list reuses its rows instead of
      // rebuilding the strip every time a move is made.
      key: `c${index++}-${captured.pieceId}`,
      color: captured.color,
      kind: maySee ? captured.kind : null,
      // Half transparent exactly when a face is being shown for a piece that was face down when it was
      // taken: the mark that separates "nobody played this one face up" from the pieces everybody
      // watched leave. A chip with no face has nothing to fade — its back is already the statement.
      dimmed: captured.hidden && maySee,
    });
  }
  return chips;
}

/**
 * 混斗's trays: the chips of everything **`capturer` took**, whoever those pieces really were.
 *
 * 混斗 can hand a capture to a capturer who is also the loser — red walking over a 暗子 on black's
 * half that turns out to be red's own — so the question "may the viewer look?" is asked about the
 * capturer rather than about the captured piece's colour. Everything else follows {@link trayChips}:
 * a piece taken face up is public, a piece taken face down is the capturer's to see and nobody
 * else's, and the dimming is what says it was taken while still face down.
 */
export function mixedTrayChips(
  events: readonly MoveEvent[],
  viewer: Color,
  capturer: Color,
  options: TrayOptions = {},
): CapturedChip[] {
  const viewerIsCapturer = capturer === viewer;
  const revealed = options.revealHidden === true;
  const chips: CapturedChip[] = [];
  let index = 0;
  for (const event of events) {
    const captured = event.captured;
    // `event.color` is who moved — the side that did the capturing.
    if (!captured || event.color !== capturer) continue;
    const maySee = !captured.hidden || viewerIsCapturer || revealed;
    chips.push({
      key: `c${index++}-${captured.pieceId}`,
      color: captured.color,
      kind: maySee ? captured.kind : null,
      dimmed: captured.hidden && maySee,
    });
  }
  return chips;
}

/**
 * The one-line capture notice in the move feed, as `viewer` may read it.
 *
 * The same per-observer rule as {@link trayChips}: the kind is named only when the piece was face up
 * in front of everybody, or when the viewer is the capturer who turned it over in their hand. The
 * loser of a face-down piece just reads 吃暗子 (rule R7: 己方暗子被吃后，自己是不能看到暗子是什么棋).
 *
 * `capturer` defaults to the only side that can capture in 标准 — the enemy of the piece's colour —
 * and 混斗 passes the side that actually moved.
 */
export function captureLabel(
  captured: CapturedInfo,
  viewer: Color,
  capturer: Color = other(captured.color),
): string {
  const maySee = !captured.hidden || capturer === viewer;
  return maySee ? `吃${KIND_NAME[captured.color][captured.kind]}` : '吃暗子';
}
