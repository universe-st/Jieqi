import { describe, expect, it } from 'vitest';
import { HostSession } from '../src/net/host';
import { GuestSession } from '../src/net/guest';
import { decodeMessage, encodeMessage, type NetMessage } from '../src/net/protocol';
import type { LinkKind, LinkTransport } from '../src/net/transport';
import { MemoryEndpoint, waitFor } from './support/net';

/** Wraps a line transport so a test can drop lines in either direction. */
class FilteredTransport implements LinkTransport {
  readonly kind: LinkKind;
  dropOut: ((line: string) => boolean) | null = null;
  dropIn: ((line: string) => boolean) | null = null;

  constructor(private readonly inner: LinkTransport) {
    this.kind = inner.kind;
  }

  send(line: string): void {
    if (this.dropOut?.(line)) return;
    this.inner.send(line);
  }

  onLine(cb: (line: string) => void): () => void {
    return this.inner.onLine((line) => {
      if (this.dropIn?.(line)) return;
      cb(line);
    });
  }

  onClose(cb: (error?: string) => void): () => void {
    return this.inner.onClose(cb);
  }

  close(): void {
    this.inner.close();
  }
}

/** A raw peer that records every line it receives (no session state machine). */
class RawLinePeer {
  readonly transport: LinkTransport;
  readonly lines: NetMessage[] = [];

  constructor(transport: LinkTransport) {
    this.transport = transport;
    transport.onLine((line) => this.lines.push(decodeMessage(line)));
  }

  send(msg: NetMessage): void {
    this.transport.send(encodeMessage(msg));
  }

  async next<T extends NetMessage['t']>(type: T): Promise<Extract<NetMessage, { t: T }>> {
    await waitFor(() => this.lines.some((m) => m.t === type), 1000, `message ${type}`);
    return this.lines.find((m) => m.t === type) as Extract<NetMessage, { t: T }>;
  }
}

function makeHost(
  endpoint: MemoryEndpoint,
  extra: Partial<ConstructorParameters<typeof HostSession>[0]> = {},
): HostSession {
  return new HostSession({
    endpoint,
    mode: 'standard',
    hostColor: 'red',
    appVersion: '1.11.2',
    heartbeat: { pingMs: 0 },
    handshakeRetryMs: 15,
    handshakeAttempts: 5,
    ...extra,
  });
}

describe('联机握手重传与超时', () => {
  it('host retransmits welcome when the first welcome is lost', async () => {
    const endpoint = new MemoryEndpoint('lan');
    const host = makeHost(endpoint);
    let joins = 0;
    let hostReady = 0;
    const errors: string[] = [];
    host.setListener({
      onJoinRequest: () => {
        joins += 1;
      },
      onReady: () => {
        hostReady += 1;
      },
      onError: (e) => errors.push(e.code),
    });

    const gt = new FilteredTransport(endpoint.connect());
    let droppedWelcome = 0;
    gt.dropIn = (line) => {
      if (decodeMessage(line).t === 'welcome' && droppedWelcome === 0) {
        droppedWelcome += 1;
        return true;
      }
      return false;
    };
    let guestReady = 0;
    const guest = new GuestSession({
      transport: gt,
      appVersion: '1.11.2',
      heartbeat: { pingMs: 0 },
      handshakeRetryMs: 15,
      handshakeAttempts: 5,
    });
    guest.setListener({ onReady: () => (guestReady += 1) });

    await waitFor(() => joins === 1, 1000, 'join request');
    expect(host.acceptJoin()).toBe(true);
    await waitFor(() => hostReady === 1 && guestReady === 1, 1500, 'both ready after welcome retry');
    expect(droppedWelcome).toBe(1);
    expect(errors).toEqual([]);
    await host.leave();
    await guest.dispose();
  });

  it('recovers when the guest hello is lost: host retransmits welcome, guest resends hello', async () => {
    const endpoint = new MemoryEndpoint('lan');
    const host = makeHost(endpoint);
    let joins = 0;
    let hostReady = 0;
    host.setListener({
      onJoinRequest: () => {
        joins += 1;
      },
      onReady: () => {
        hostReady += 1;
      },
    });

    const gt = new FilteredTransport(endpoint.connect());
    let droppedHello = 0;
    gt.dropOut = (line) => {
      if (decodeMessage(line).t === 'hello' && droppedHello === 0) {
        droppedHello += 1;
        return true;
      }
      return false;
    };
    let guestReady = 0;
    const guest = new GuestSession({
      transport: gt,
      appVersion: '1.11.2',
      heartbeat: { pingMs: 0 },
      handshakeRetryMs: 15,
      handshakeAttempts: 5,
    });
    guest.setListener({ onReady: () => (guestReady += 1) });

    await waitFor(() => joins === 1, 1000, 'join request');
    expect(host.acceptJoin()).toBe(true);
    await waitFor(() => hostReady === 1 && guestReady === 1, 1500, 'both ready after hello retry');
    expect(droppedHello).toBe(1);
    await host.leave();
    await guest.dispose();
  });

  it('recovers when the host start is lost: guest repeats hello and host resends the same start', async () => {
    const endpoint = new MemoryEndpoint('lan');
    const host = makeHost(endpoint);
    let joins = 0;
    host.setListener({
      onJoinRequest: () => {
        joins += 1;
      },
    });

    const gt = new FilteredTransport(endpoint.connect());
    let droppedStart = 0;
    gt.dropIn = (line) => {
      if (decodeMessage(line).t === 'start' && droppedStart === 0) {
        droppedStart += 1;
        return true;
      }
      return false;
    };
    let guestReady = 0;
    const guest = new GuestSession({
      transport: gt,
      appVersion: '1.11.2',
      heartbeat: { pingMs: 0 },
      handshakeRetryMs: 15,
      handshakeAttempts: 5,
    });
    guest.setListener({ onReady: () => (guestReady += 1) });

    await waitFor(() => joins === 1, 1000, 'join request');
    host.acceptJoin();
    await waitFor(() => guestReady === 1, 1500, 'guest ready after start retry');
    expect(droppedStart).toBe(1);
    expect(host.game.ply).toBe(guest.game.ply);
    await host.leave();
    await guest.dispose();
  });

  it('host gives up on a silent guest, exposes a timeout and goes back to listening', async () => {
    const endpoint = new MemoryEndpoint('lan');
    const host = makeHost(endpoint, { handshakeRetryMs: 10, handshakeAttempts: 2 });
    let joins = 0;
    let hostReady = 0;
    const peerLeft: string[] = [];
    const errors: string[] = [];
    host.setListener({
      onJoinRequest: () => {
        joins += 1;
      },
      onReady: () => {
        hostReady += 1;
      },
      onPeerLeft: (info) => peerLeft.push(info.reason),
      onError: (e) => errors.push(e.code),
    });

    // Guest that never answers welcome with hello.
    const gt = new FilteredTransport(endpoint.connect());
    gt.dropOut = (line) => decodeMessage(line).t === 'hello';
    new GuestSession({
      transport: gt,
      appVersion: '1.11.2',
      heartbeat: { pingMs: 0 },
      handshakeRetryMs: 0,
    });

    await waitFor(() => joins === 1, 1000, 'join request');
    expect(host.acceptJoin()).toBe(true);
    await waitFor(() => errors.includes('timeout'), 1500, 'host reported handshake timeout');
    expect(host.peerPresent).toBe(false);
    expect(host.awaitingHello).toBe(false);
    expect(peerLeft.length).toBeGreaterThanOrEqual(1);

    // The room is listening again: a fresh guest can be admitted.
    const gt2 = new FilteredTransport(endpoint.connect());
    let guestReady = 0;
    const guest2 = new GuestSession({
      transport: gt2,
      appVersion: '1.11.2',
      heartbeat: { pingMs: 0 },
      handshakeRetryMs: 15,
    });
    guest2.setListener({ onReady: () => (guestReady += 1) });
    await waitFor(() => joins === 2, 1000, 'second join request');
    expect(host.acceptJoin()).toBe(true);
    await waitFor(() => hostReady === 1 && guestReady === 1, 1500, 'fresh guest started');
    await host.leave();
    await guest2.dispose();
  });

  it('guest gives up with a timeout when the host never sends start', async () => {
    const endpoint = new MemoryEndpoint('lan');
    const host = makeHost(endpoint, { handshakeRetryMs: 5000 });
    let joins = 0;
    host.setListener({
      onJoinRequest: () => {
        joins += 1;
      },
    });

    const gt = new FilteredTransport(endpoint.connect());
    gt.dropIn = (line) => decodeMessage(line).t === 'start';
    let guestReady = 0;
    const peerLeft: string[] = [];
    const errors: { code: string; message: string }[] = [];
    const guest = new GuestSession({
      transport: gt,
      appVersion: '1.11.2',
      heartbeat: { pingMs: 0 },
      handshakeRetryMs: 10,
      handshakeAttempts: 2,
    });
    guest.setListener({
      onReady: () => (guestReady += 1),
      onPeerLeft: (info) => peerLeft.push(info.reason),
      onError: (e) => errors.push({ code: e.code, message: e.message }),
    });

    await waitFor(() => joins === 1, 1000, 'join request');
    host.acceptJoin();
    await waitFor(() => errors.some((e) => e.code === 'timeout'), 1500, 'guest timeout');
    expect(guestReady).toBe(0);
    expect(guest.peerPresent).toBe(false);
    expect(peerLeft.length).toBeGreaterThanOrEqual(1);
    await host.dispose();
  });

  it('duplicate hello while playing is answered with start again and does not end the match', async () => {
    const endpoint = new MemoryEndpoint('lan');
    const host = makeHost(endpoint);
    let joins = 0;
    let over = 0;
    const errors: string[] = [];
    host.setListener({
      onJoinRequest: () => {
        joins += 1;
      },
      onOver: () => {
        over += 1;
      },
      onError: (e) => errors.push(e.code),
    });

    const raw = new RawLinePeer(endpoint.connect());
    raw.send({ v: 1, t: 'join', appVersion: '1.11.2' });
    await waitFor(() => joins === 1, 1000, 'join request');
    expect(host.acceptJoin()).toBe(true);
    await raw.next('welcome');
    raw.send({ v: 1, t: 'hello', guestNonce: 'a'.repeat(32) });
    const first = await raw.next('start');

    // The guest missed the first start and repeats hello.
    raw.send({ v: 1, t: 'hello', guestNonce: 'a'.repeat(32) });
    await waitFor(() => raw.lines.filter((m) => m.t === 'start').length === 2, 1000, 'start resent');
    const second = raw.lines.filter((m) => m.t === 'start')[1] as Extract<NetMessage, { t: 'start' }>;
    expect(second).toEqual(first);
    expect(over).toBe(0);
    expect(errors).toEqual([]);
    expect(host.peerPresent).toBe(true);
    await host.dispose();
  });

  it('acceptJoin reports false when there is no guest to admit', async () => {
    const endpoint = new MemoryEndpoint('lan');
    const host = makeHost(endpoint);
    expect(host.acceptJoin()).toBe(false);

    const raw = new RawLinePeer(endpoint.connect());
    raw.send({ v: 1, t: 'join', appVersion: '1.11.2' });
    await waitFor(() => host.pendingGuestVersion === '1.11.2', 1000, 'join visible');
    expect(host.acceptJoin()).toBe(true);
    // Second accept while already handshaking must not start anything new.
    expect(host.acceptJoin()).toBe(false);
    await host.dispose();
  });
});
