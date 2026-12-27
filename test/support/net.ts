/**
 * In-memory link for net tests: two endpoints of a connection delivering whole lines over
 * microtasks, plus a listening endpoint whose `connect()` hands back the guest side.
 */

import type { HostEndpoint, LinkKind, LinkTransport } from '../../src/net/transport';

class MemorySide implements LinkTransport {
  readonly kind: LinkKind;
  private peer: MemorySide | null = null;
  private readonly lineListeners = new Set<(line: string) => void>();
  private readonly closeListeners = new Set<(error?: string) => void>();
  private sendClosed = false;
  private receiveClosed = false;

  constructor(kind: LinkKind) {
    this.kind = kind;
  }

  linkTo(peer: MemorySide): void {
    this.peer = peer;
  }

  send(line: string): void {
    if (this.sendClosed) throw new Error('memory-link: closed');
    const target = this.peer;
    if (!target) throw new Error('memory-link: no peer');
    queueMicrotask(() => {
      if (target.receiveClosed) return;
      for (const cb of [...target.lineListeners]) cb(line);
    });
  }

  onLine(cb: (line: string) => void): () => void {
    this.lineListeners.add(cb);
    return () => this.lineListeners.delete(cb);
  }

  onClose(cb: (error?: string) => void): () => void {
    this.closeListeners.add(cb);
    return () => this.closeListeners.delete(cb);
  }

  close(): void {
    if (this.sendClosed) return;
    this.sendClosed = true;
    const target = this.peer;
    queueMicrotask(() => {
      if (!target || target.receiveClosed) return;
      target.receiveClosed = true;
      target.sendClosed = true;
      for (const cb of [...target.closeListeners]) cb();
    });
  }
}

export function memoryPair(kind: LinkKind = 'lan'): [LinkTransport, LinkTransport] {
  const a = new MemorySide(kind);
  const b = new MemorySide(kind);
  a.linkTo(b);
  b.linkTo(a);
  return [a, b];
}

export class MemoryEndpoint implements HostEndpoint {
  readonly kind: LinkKind;
  endpoints: string[];
  peers: LinkTransport[] = [];
  closed = false;
  private peerCb: ((peer: LinkTransport) => void) | null = null;

  constructor(kind: LinkKind = 'lan', endpoints: string[] = ['127.0.0.1:44721']) {
    this.kind = kind;
    this.endpoints = endpoints;
  }

  onPeer(cb: (peer: LinkTransport) => void): () => void {
    this.peerCb = cb;
    return () => {
      if (this.peerCb === cb) this.peerCb = null;
    };
  }

  /** Simulates a guest connecting; returns the guest side of the link. */
  connect(): LinkTransport {
    const [hostSide, guestSide] = memoryPair(this.kind);
    this.peers.push(hostSide);
    queueMicrotask(() => {
      if (!this.closed && this.peerCb) this.peerCb(hostSide);
    });
    return guestSide;
  }

  close(): void {
    this.closed = true;
  }
}

export const flushMicrotasks = async (turns = 8): Promise<void> => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
  label = 'condition',
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`waitFor timed out: ${label}`);
}
