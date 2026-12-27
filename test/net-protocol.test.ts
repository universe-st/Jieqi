import { describe, expect, it } from 'vitest';
import { JieqiGame } from '../src/core/rules';
import { dealCommit, randomNonceHex } from '../src/net/commit';
import {
  decodeMessage,
  encodeMessage,
  MAX_FRAME_CHARS,
  parseMessage,
  ProtocolError,
  type FinalPayload,
  type NetMessage,
} from '../src/net/protocol';
import { maskedDealFromBoard } from '../src/net/redact';

function sample(): { game: JieqiGame; messages: NetMessage[] } {
  const game = JieqiGame.create({ seed: 20261227, mode: 'standard' });
  const move = game.selectableMoves()[0]!;
  const event = game.apply(move);
  const hostNonce = randomNonceHex();
  const final: FinalPayload = {
    result: { winner: 'red', kind: 'checkmate', text: '黑方被将死' },
    hostNonce,
    finalKey: game.board.keyPair,
  };
  const commit = dealCommit(randomNonceHex());
  const messages: NetMessage[] = [
    { v: 1, t: 'join', appVersion: '1.10.0' },
    { v: 1, t: 'refuse', reason: 'declined' },
    {
      v: 1,
      t: 'welcome',
      appVersion: '1.10.0',
      mode: 'standard',
      hostColor: 'red',
      commit,
    },
    { v: 1, t: 'hello', guestNonce: randomNonceHex() },
    {
      v: 1,
      t: 'start',
      yourColor: 'black',
      hostColor: 'red',
      mode: 'standard',
      initial: maskedDealFromBoard(game.board, 'standard'),
      idlePlies: 80,
    },
    { v: 1, t: 'intent', id: 1, kind: 'move', ply: 0, move },
    { v: 1, t: 'intent', id: 2, kind: 'resign' },
    { v: 1, t: 'move', seq: 0, event, ackId: 1, final },
    { v: 1, t: 'move', seq: 1, event },
    { v: 1, t: 'reject', id: 3, reason: 'stale' },
    { v: 1, t: 'over', result: final.result, final },
    { v: 1, t: 'rematchOffer', from: 'red' },
    { v: 1, t: 'rematchAccept', from: 'black' },
    { v: 1, t: 'rematchDecline', from: 'red' },
    { v: 1, t: 'syncRequest', afterSeq: 1 },
    { v: 1, t: 'state', seq: 0, events: [event], result: null },
    { v: 1, t: 'state', seq: 1, events: [], result: final.result, final },
    { v: 1, t: 'ping', ts: 123 },
    { v: 1, t: 'pong', ts: 123 },
    { v: 1, t: 'bye', reason: 'done' },
  ];
  return { game, messages };
}

describe('net protocol codec', () => {
  it('round-trips every message type', () => {
    const { messages } = sample();
    for (const message of messages) {
      const decoded = decodeMessage(encodeMessage(message));
      expect(decoded).toEqual(message);
    }
  });

  it('rejects malformed frames', () => {
    expect(() => decodeMessage('')).toThrow(ProtocolError);
    expect(() => decodeMessage('   ')).toThrow(ProtocolError);
    expect(() => decodeMessage('not json')).toThrow(ProtocolError);
    expect(() => decodeMessage('[]')).toThrow(ProtocolError);
    expect(() => decodeMessage('x'.repeat(MAX_FRAME_CHARS + 1))).toThrow(ProtocolError);
  });

  it('rejects bad versions, unknown types and malformed fields', () => {
    const { game, messages } = sample();
    const start = messages.find((m) => m.t === 'start') as Extract<NetMessage, { t: 'start' }>;
    const move = messages.find((m) => m.t === 'move') as Extract<NetMessage, { t: 'move' }>;
    const bad: unknown[] = [
      { v: 2, t: 'ping', ts: 1 },
      { v: 1, t: 'unknown' },
      { v: 1, t: 'ping', ts: 'x' },
      { v: 1, t: 'intent', id: 0, kind: 'move', ply: 0, move: { from: 0, to: 0 } },
      { v: 1, t: 'intent', id: 0, kind: 'move', ply: 0, move: { from: 0, to: 90 } },
      { v: 1, t: 'intent', id: -1, kind: 'resign' },
      { v: 1, t: 'reject', id: 1, reason: 'because' },
      { v: 1, t: 'welcome', appVersion: '1', mode: 'standard', hostColor: 'red', commit: 'abc' },
      { v: 1, t: 'hello', guestNonce: 'abc' },
      { ...start, yourColor: 'red' },
      { ...start, mode: 'cheat' },
      { ...start, idlePlies: 0 },
      { ...start, initial: { side: 'red', pieces: [{ sq: 99, id: 1, hidden: false, homeKind: 'K' }] } },
      { ...move, seq: -1 },
      { ...move, event: { ...move.event, color: 'blue' } },
      { ...move, event: { ...move.event, captured: { pieceId: 1, square: 1, color: 'red', kind: 'X', hidden: true } } },
      { v: 1, t: 'move', seq: 0, event: move.event, final: { result: { winner: 'red', kind: 'resign', text: 'x' }, hostNonce: 'abc', finalKey: { h1: 1, h2: 2 } } },
      { v: 1, t: 'state', seq: 0, events: 'nope', result: null },
      { v: 1, t: 'bye', reason: 'x'.repeat(300) },
    ];
    for (const raw of bad) {
      expect(() => parseMessage(raw), JSON.stringify(raw).slice(0, 120)).toThrow(ProtocolError);
    }
    // Sanity: the known-good start is accepted.
    expect(parseMessage(start).t).toBe('start');
    expect(game.ply).toBe(1);
  });

  it('accepts the masked deal as sent by maskedDealFromBoard', () => {
    const game = JieqiGame.create({ seed: 7, mode: 'mixed' });
    const deal = maskedDealFromBoard(game.board, 'mixed');
    const encoded = JSON.stringify(deal);
    // Every hidden piece carries a placeholder kind (omitted) and no true kind.
    for (const piece of deal.pieces) {
      if (piece.hidden) expect(piece.kind).toBeUndefined();
    }
    expect(encoded).not.toContain('"true"');
  });
});
