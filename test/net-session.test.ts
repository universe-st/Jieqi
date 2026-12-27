import { describe, expect, it } from 'vitest';
import { JieqiGame, type GameResult, type MoveEvent } from '../src/core/rules';
import { createRng } from '../src/core/rng';
import type { Color, GameMode, Move } from '../src/core/types';
import { randomNonceHex } from '../src/net/commit';
import { HostSession } from '../src/net/host';
import { GuestSession } from '../src/net/guest';
import {
  decodeMessage,
  encodeMessage,
  type NetMessage,
  type RefuseReason,
} from '../src/net/protocol';
import type {
  NetError,
  PeerLeftInfo,
  SessionListener,
  VerificationState,
} from '../src/net/session';
import type { LinkTransport } from '../src/net/transport';
import { MemoryEndpoint, waitFor } from './support/net';

interface Recorder {
  joins: number;
  ready: number;
  moves: MoveEvent[];
  overs: GameResult[];
  resyncs: { ply: number; events: number }[];
  peerLeft: PeerLeftInfo[];
  refused: RefuseReason[];
  rematchOffers: Color[];
  rematchStarted: number;
  verification: VerificationState[];
  errors: NetError[];
}

function recorder(): { rec: Recorder; listener: SessionListener } {
  const rec: Recorder = {
    joins: 0,
    ready: 0,
    moves: [],
    overs: [],
    resyncs: [],
    peerLeft: [],
    refused: [],
    rematchOffers: [],
    rematchStarted: 0,
    verification: [],
    errors: [],
  };
  const listener: SessionListener = {
    onJoinRequest: () => {
      rec.joins += 1;
    },
    onReady: () => {
      rec.ready += 1;
    },
    onMove: (event) => rec.moves.push(event),
    onOver: (result) => rec.overs.push(result),
    onResync: (game, events) => rec.resyncs.push({ ply: game.ply, events: events.length }),
    onPeerLeft: (info) => rec.peerLeft.push(info),
    onRefused: (reason) => rec.refused.push(reason),
    onRematchOffer: (from) => rec.rematchOffers.push(from),
    onRematchStarted: () => {
      rec.rematchStarted += 1;
    },
    onVerification: (state) => rec.verification.push(state),
    onError: (error) => rec.errors.push(error),
  };
  return { rec, listener };
}

interface Pair {
  endpoint: MemoryEndpoint;
  host: HostSession;
  guest: GuestSession;
  hostRec: Recorder;
  guestRec: Recorder;
}

async function startPair(
  mode: GameMode,
  hostColor: Color | 'random' = 'red',
  hostExtra: Partial<ConstructorParameters<typeof HostSession>[0]> = {},
): Promise<Pair> {
  const endpoint = new MemoryEndpoint('lan');
  const host = new HostSession({
    endpoint,
    mode,
    hostColor,
    appVersion: '1.10.0',
    heartbeat: { pingMs: 0 },
    nonce: () => randomNonceHex(),
    ...hostExtra,
  });
  const hostR = recorder();
  host.setListener(hostR.listener);
  const guestTransport = endpoint.connect();
  const guest = new GuestSession({
    transport: guestTransport,
    appVersion: '1.10.0',
    heartbeat: { pingMs: 0 },
  });
  const guestR = recorder();
  guest.setListener(guestR.listener);
  await waitFor(() => hostR.rec.joins === 1, 1000, 'host saw join request');
  host.acceptJoin();
  await waitFor(
    () => hostR.rec.ready === 1 && guestR.rec.ready === 1,
    1000,
    'both sessions ready',
  );
  return { endpoint, host, guest, hostRec: hostR.rec, guestRec: guestR.rec };
}

function randomMove(game: JieqiGame, rng: ReturnType<typeof createRng>): Move {
  const moves = game.selectableMoves();
  if (moves.length === 0) throw new Error('no selectable move');
  return moves[rng.int(moves.length)] as Move;
}

async function playWholeGame(pair: Pair, seed: number): Promise<void> {
  const { host, guest, hostRec, guestRec } = pair;
  const rng = createRng(seed);
  let guard = 0;
  while (!host.game.result && guard++ < 3000) {
    await waitFor(
      () => host.game.ply === guest.game.ply,
      2000,
      `engines in step at ply ${host.game.ply}`,
    );
    const toMove = host.game.sideToMove;
    const actor = toMove === host.myColor ? host : guest;
    const move = randomMove(actor.game, rng);
    const hostMovesBefore = hostRec.moves.length;
    const guestMovesBefore = guestRec.moves.length;
    if (actor === host) {
      const event = await host.submitLocalMove(move);
      expect(event.move).toEqual(move);
      await waitFor(
        () => guest.game.ply === host.game.ply && guestRec.moves.length === guestMovesBefore + 1,
        2000,
        'guest received host move',
      );
    } else {
      const event = await guest.submitLocalMove(move);
      expect(event.move).toEqual(move);
      await waitFor(
        () => hostRec.moves.length === hostMovesBefore + 1 && host.game.ply === guest.game.ply,
        2000,
        'host received guest move',
      );
    }
  }
  expect(host.game.result, 'host game ended').not.toBeNull();
  await waitFor(() => guest.game.result !== null, 2000, 'guest game ended');
  expect(guest.game.result?.winner ?? null).toBe(host.game.result?.winner ?? null);
  expect(guest.game.result?.kind).toBe(host.game.result?.kind);
  expect(guest.verification).toBe('ok');
  expect(guest.game.board.keyPair).toEqual(host.game.board.keyPair);
  expect(guest.game.moveEvents.length).toBe(host.game.ply);
}

class RawPeer {
  readonly inbox: NetMessage[] = [];
  closed = false;
  constructor(readonly transport: LinkTransport) {
    transport.onLine((line) => this.inbox.push(decodeMessage(line)));
    transport.onClose(() => {
      this.closed = true;
    });
  }
  send(message: NetMessage): void {
    this.transport.send(encodeMessage(message));
  }
  async next<T extends NetMessage['t']>(type: T, timeoutMs = 1000): Promise<Extract<NetMessage, { t: T }>> {
    await waitFor(() => this.inbox.some((m) => m.t === type), timeoutMs, `raw peer got ${type}`);
    const index = this.inbox.findIndex((m) => m.t === type);
    const [message] = this.inbox.splice(index, 1);
    return message as Extract<NetMessage, { t: T }>;
  }
  async closedWithin(timeoutMs = 1000): Promise<void> {
    await waitFor(() => this.closed, timeoutMs, 'raw peer link closed');
  }
  remaining(): NetMessage[] {
    return this.inbox.splice(0);
  }
}

async function rawJoin(
  endpoint: MemoryEndpoint,
  host: HostSession,
  hostRec: Recorder,
): Promise<{ peer: RawPeer; start: Extract<NetMessage, { t: 'start' }> }> {
  const peer = new RawPeer(endpoint.connect());
  const joinsBefore = hostRec.joins;
  peer.send({ v: 1, t: 'join', appVersion: '1.10.0' });
  await waitFor(() => hostRec.joins === joinsBefore + 1, 1000, 'host join request');
  host.acceptJoin();
  await peer.next('welcome');
  peer.send({ v: 1, t: 'hello', guestNonce: randomNonceHex() });
  const start = await peer.next('start');
  return { peer, start };
}

describe('online sessions over an in-memory link', () => {
  for (const mode of ['standard', 'mixed', 'fog'] as const) {
    for (const hostColor of ['red', 'black'] as const) {
      it(`plays a whole ${mode} game with host as ${hostColor}`, async () => {
        const pair = await startPair(mode, hostColor);
        await playWholeGame(pair, 1000 + (mode === 'mixed' ? 7 : mode === 'fog' ? 13 : 0) + (hostColor === 'black' ? 1 : 0));
        expect(pair.guestRec.refused).toEqual([]);
        expect(pair.hostRec.errors).toEqual([]);
        expect(pair.guestRec.errors).toEqual([]);
        await pair.host.leave();
        await pair.guest.dispose();
      });
    }
  }

  it('validates guest intents: not your turn, illegal, stale, then accepts the right one', async () => {
    const endpoint = new MemoryEndpoint('lan');
    const host = new HostSession({
      endpoint,
      mode: 'standard',
      hostColor: 'red',
      appVersion: '1.10.0',
      heartbeat: { pingMs: 0 },
    });
    const hr = recorder();
    host.setListener(hr.listener);
    const { peer } = await rawJoin(endpoint, host, hr.rec);

    // Host is red and opens with a legal move.
    const hostMove = host.game.selectableMoves()[0]!;
    await host.submitLocalMove(hostMove);
    const seqMove = await peer.next('move');
    expect(seqMove.seq).toBe(1);

    // It is the guest's turn (black). Not-a-valid-piece move:
    peer.send({ v: 1, t: 'intent', id: 11, kind: 'move', ply: 1, move: { from: 0, to: 1 } });
    expect((await peer.next('reject')).reason).toBe('illegal');
    // Stale ply:
    const guestLegal = host.game.selectableMoves()[0]!;
    peer.send({ v: 1, t: 'intent', id: 12, kind: 'move', ply: 0, move: guestLegal });
    expect((await peer.next('reject')).reason).toBe('stale');
    // Non-guest turn is refused when the host is to move (send after the guest's accepted move).
    peer.send({ v: 1, t: 'intent', id: 13, kind: 'move', ply: 1, move: guestLegal });
    const accepted = await peer.next('move');
    expect(accepted.ackId).toBe(13);
    expect(host.game.ply).toBe(2);
    expect(hr.rec.moves.length).toBe(1);
    peer.send({ v: 1, t: 'intent', id: 14, kind: 'move', ply: 2, move: { from: 1, to: 0 } });
    expect((await peer.next('reject')).reason).toBe('notYourTurn');
    // No state changed from rejected intents.
    expect(host.game.ply).toBe(2);
    await host.leave();
  });

  it('treats a forged move from the guest as a protocol error and awards the host the win', async () => {
    const endpoint = new MemoryEndpoint('lan');
    const host = new HostSession({
      endpoint,
      mode: 'standard',
      hostColor: 'red',
      appVersion: '1.10.0',
      heartbeat: { pingMs: 0 },
    });
    const hr = recorder();
    host.setListener(hr.listener);
    const { peer } = await rawJoin(endpoint, host, hr.rec);
    const forged = {
      v: 1 as const,
      t: 'move' as const,
      seq: 1,
      event: {
        move: { from: 0, to: 8 },
        color: 'red' as const,
        pieceId: 1,
        moverKind: 'R' as const,
        wasHidden: false,
        revealedKind: null,
        revealedColor: null,
        selfCheck: false,
        captured: null,
        gaveCheck: false,
        duel: null,
        notation: '车一平二',
      },
    };
    peer.send(forged);
    await peer.closedWithin();
    await waitFor(() => hr.rec.overs.length === 1, 1000, 'host declared the game over');
    expect(hr.rec.overs[0]?.winner).toBe('red');
    expect(hr.rec.errors.some((e) => e.code === 'protocol')).toBe(true);
    void host;
  });

  it('refuses protocol mismatches, declined joins and a busy room', async () => {
    const endpoint = new MemoryEndpoint('lan');
    const host = new HostSession({
      endpoint,
      mode: 'standard',
      hostColor: 'red',
      appVersion: '1.10.0',
      heartbeat: { pingMs: 0 },
    });
    const hr = recorder();
    host.setListener(hr.listener);

    // Protocol version mismatch.
    const bad = new RawPeer(endpoint.connect());
    bad.send({ v: 2, t: 'join', appVersion: '1.10.0' } as unknown as NetMessage);
    const refusal = await bad.next('refuse');
    expect(refusal.reason).toBe('protocol');
    await bad.closedWithin();

    // Admission declined.
    const p1 = new RawPeer(endpoint.connect());
    p1.send({ v: 1, t: 'join', appVersion: '1.10.0' });
    await waitFor(() => hr.rec.joins === 1, 1000, 'join request');
    host.declineJoin();
    expect((await p1.next('refuse')).reason).toBe('declined');
    await p1.closedWithin();

    // Admit the next guest, then a second connection is told the room is busy.
    const p2 = new RawPeer(endpoint.connect());
    p2.send({ v: 1, t: 'join', appVersion: '1.10.0' });
    await waitFor(() => hr.rec.joins === 2, 1000, 'second join request');
    host.acceptJoin();
    await p2.next('welcome');
    const p3 = new RawPeer(endpoint.connect());
    expect((await p3.next('refuse')).reason).toBe('busy');
    await p3.closedWithin();
    await host.leave();
    expect((await p2.next('bye')).t).toBe('bye');
    await host.dispose();
  });

  it('resignation from either side ends the game for both with matching results', async () => {
    const pair = await startPair('fog', 'red');
    const guestResult = pair.guest.resign();
    await waitFor(
      () => pair.hostRec.overs.length === 1 && pair.guestRec.overs.length === 1,
      1000,
      'both saw the resignation',
    );
    const hostResult = pair.hostRec.overs[0]!;
    expect(hostResult.winner).toBe('red');
    expect((await guestResult)?.winner).toBe('red');
    expect(pair.guest.verification).toBe('ok');
    expect(pair.guest.game.result?.winner).toBe('red');

    // Rematch (declined first, then accepted) — host swaps to black when the new game starts.
    const offer = pair.host.requestRematch();
    await waitFor(() => pair.guestRec.rematchOffers.length === 1, 1000, 'guest got rematch offer');
    pair.guest.respondRematch(false);
    expect(await offer).toBe(false);

    const offer2 = pair.host.requestRematch();
    await waitFor(() => pair.guestRec.rematchOffers.length === 2, 1000, 'second rematch offer');
    pair.guest.respondRematch(true);
    expect(await offer2).toBe(true);
    await waitFor(
      () => pair.hostRec.rematchStarted === 1 && pair.guestRec.rematchStarted === 1,
      1000,
      'rematch started on both sides',
    );
    expect(pair.host.myColor).toBe('black');
    expect(pair.guest.myColor).toBe('red');
    expect(pair.host.game.ply).toBe(0);
    expect(pair.guest.game.ply).toBe(0);
    expect(pair.guest.verification).toBe('pending');
    expect(pair.guest.game.sideToMove).toBe('red');
    expect(pair.guest.game.sideToMove).toBe(pair.guest.myColor);

    // A guest-initiated rematch: the host accepts.
    await pair.guest.resign();
    await waitFor(() => pair.hostRec.overs.length === 2, 1000, 'second resignation');
    const offer3 = pair.guest.requestRematch();
    await waitFor(() => pair.hostRec.rematchOffers.length === 1, 1000, 'host got guest offer');
    pair.host.respondRematch(true);
    expect(await offer3).toBe(true);
    await waitFor(
      () => pair.hostRec.rematchStarted === 2 && pair.guestRec.rematchStarted === 2,
      1000,
      'guest rematch started',
    );
    expect(pair.host.myColor).toBe('red');
    expect(pair.guest.myColor).toBe('black');
    await pair.host.leave();
    await pair.guest.dispose();
  });

  it('handles disconnects: the host wins if the guest drops; the guest gets an honest notice if the host drops', async () => {
    const p1 = await startPair('standard', 'red');
    p1.guest.dispose();
    await waitFor(() => p1.hostRec.overs.length === 1, 1000, 'host got abandonment win');
    expect(p1.hostRec.overs[0]?.winner).toBe('red');
    expect(p1.hostRec.overs[0]?.text).toContain('断开');
    expect(p1.host.peerPresent).toBe(false);
    await p1.host.dispose();

    const p2 = await startPair('standard', 'red');
    p2.host.dispose();
    await waitFor(() => p2.guestRec.peerLeft.length === 1, 1000, 'guest noticed host gone');
    expect(p2.guestRec.peerLeft[0]?.duringGame).toBe(true);
    expect(p2.guestRec.overs).toEqual([]);
    expect(p2.guest.peerPresent).toBe(false);
    await p2.guest.dispose();
  });

  it('resyncs the shadow from a host state snapshot without changing the game', async () => {
    const pair = await startPair('fog', 'red');
    const rng = createRng(77);
    for (let i = 0; i < 4; i++) {
      const actor = pair.host.game.sideToMove === pair.host.myColor ? pair.host : pair.guest;
      await actor.submitLocalMove(randomMove(actor.game, rng));
      await waitFor(() => pair.host.game.ply === pair.guest.game.ply, 1000, 'in step');
    }
    const before = pair.guest.game.board.keyPair;
    const ply = pair.host.game.ply;
    pair.guest.syncNow();
    await waitFor(() => pair.guestRec.resyncs.length === 1, 1000, 'guest resynced');
    expect(pair.guestRec.resyncs[0]).toEqual({ ply, events: ply });
    expect(pair.guest.game.board.keyPair).toEqual(before);
    expect(pair.guest.game.ply).toBe(ply);
    await pair.host.leave();
    await pair.guest.dispose();
  });

  it('times out a silent guest and awards the host the win; live heartbeats keep a pair connected', async () => {
    const endpoint = new MemoryEndpoint('lan');
    const host = new HostSession({
      endpoint,
      mode: 'standard',
      hostColor: 'red',
      appVersion: '1.10.0',
      heartbeat: { pingMs: 5, timeoutMs: 25 },
    });
    const hr = recorder();
    host.setListener(hr.listener);
    const { peer } = await rawJoin(endpoint, host, hr.rec);
    void peer;
    await waitFor(() => hr.rec.overs.length === 1, 1500, 'host timed the guest out');
    expect(hr.rec.overs[0]?.winner).toBe('red');

    // Two live sessions keep pinging / ponging and never time each other out.
    const endpoint2 = new MemoryEndpoint('lan');
    const host2 = new HostSession({
      endpoint: endpoint2,
      mode: 'standard',
      hostColor: 'red',
      appVersion: '1.10.0',
      heartbeat: { pingMs: 5, timeoutMs: 30 },
    });
    const hr2 = recorder();
    host2.setListener(hr2.listener);
    const guest2 = new GuestSession({
      transport: endpoint2.connect(),
      appVersion: '1.10.0',
      heartbeat: { pingMs: 5, timeoutMs: 30 },
    });
    await waitFor(() => hr2.rec.joins === 1, 1000, 'join request');
    host2.acceptJoin();
    await waitFor(() => hr2.rec.ready === 1 && guest2.peerPresent && host2.peerPresent, 1000, 'started');
    expect(host2.game.ply).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(hr2.rec.overs).toEqual([]);
    expect(host2.peerPresent).toBe(true);
    expect(guest2.peerPresent).toBe(true);
    await host2.leave();
    await guest2.dispose();
  });
});
