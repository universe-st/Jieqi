/**
 * Dev-only LAN transport over BroadcastChannel, so two browser tabs on the same dev server can
 * exercise the real lobby → handshake → game → rematch flow without Android hardware. It is loaded
 * with a dynamic import behind `import.meta.env.DEV` and is inert in production builds.
 *
 * Semantics mirror the native link: a host endpoint announces a room to discovery probes, accepts
 * joiners, and hands each one an independent line transport; discovery rooms carry an opaque host id.
 */

import type { GameMode } from '../core/types';
import type { DiscoveredRoom, HostEndpoint, LinkTransport } from '../net/transport';
import { LinkError, type LinkApi } from './link';

const DISCOVERY_CHANNEL = 'jieqi-dev-lan-discovery';
const HOST_PREFIX = 'jieqi-dev-lan-host-';
const PEER_PREFIX = 'jieqi-dev-lan-peer-';
const JOIN_PREFIX = 'jieqi-dev-lan-join-';
const DEV_PORT = 44721;

function randomId(): string {
  return Math.random().toString(36).slice(2, 10);
}

type DevMessage = Record<string, unknown>;

class DevTransport implements LinkTransport {
  readonly kind = 'lan' as const;
  private readonly lineCbs = new Set<(line: string) => void>();
  private readonly closeCbs = new Set<(error?: string) => void>();
  private closed = false;

  constructor(private readonly channel: BroadcastChannel) {
    this.channel.onmessage = (event: MessageEvent) => {
      const msg = event.data as DevMessage | null;
      if (!msg) return;
      if (msg.type === 'line' && typeof msg.data === 'string') {
        for (const cb of [...this.lineCbs]) cb(msg.data);
      } else if (msg.type === 'close') {
        this.handleRemoteClose();
      }
    };
  }

  send(line: string): void {
    if (this.closed) throw new LinkError('E_CLOSED', '连接已关闭');
    this.channel.postMessage({ type: 'line', data: line });
  }

  onLine(cb: (line: string) => void): () => void {
    this.lineCbs.add(cb);
    return () => this.lineCbs.delete(cb);
  }

  onClose(cb: (error?: string) => void): () => void {
    this.closeCbs.add(cb);
    return () => this.closeCbs.delete(cb);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.channel.postMessage({ type: 'close' });
    } catch {
      // channel already gone
    }
    this.detach();
  }

  private handleRemoteClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const cb of [...this.closeCbs]) cb();
    this.detach();
  }

  private detach(): void {
    this.channel.onmessage = null;
    try {
      this.channel.close();
    } catch {
      // ignore
    }
  }
}

class DevHostEndpoint implements HostEndpoint {
  readonly kind = 'lan' as const;
  readonly endpoints: readonly string[] = ['本机开发通道（同浏览器双页，仅开发模式）'];
  closed = false;
  private readonly peerCbs = new Set<(peer: LinkTransport) => void>();
  private readonly peers = new Set<DevTransport>();
  private readonly discovery: BroadcastChannel;
  private readonly hostChannel: BroadcastChannel;

  constructor(
    private readonly hostId: string,
    private readonly mode: GameMode,
  ) {
    this.discovery = new BroadcastChannel(DISCOVERY_CHANNEL);
    this.discovery.onmessage = (event: MessageEvent) => {
      const msg = event.data as DevMessage | null;
      if (!msg || msg.type !== 'probe' || typeof msg.id !== 'string') return;
      this.discovery.postMessage({
        type: 'room',
        to: msg.id,
        host: this.hostId,
        port: DEV_PORT,
        mode: this.mode,
        name: '开发房间（本机双页）',
      });
    };
    this.hostChannel = new BroadcastChannel(HOST_PREFIX + hostId);
    this.hostChannel.onmessage = (event: MessageEvent) => {
      const msg = event.data as DevMessage | null;
      if (!msg || msg.type !== 'join' || typeof msg.guest !== 'string') return;
      this.acceptGuest(msg.guest);
    };
  }

  onPeer(cb: (peer: LinkTransport) => void): () => void {
    this.peerCbs.add(cb);
    return () => this.peerCbs.delete(cb);
  }

  private acceptGuest(guestId: string): void {
    if (this.closed) return;
    const channel = new BroadcastChannel(PEER_PREFIX + guestId);
    const transport = new DevTransport(channel);
    this.peers.add(transport);
    transport.onClose(() => this.peers.delete(transport));
    const ack = new BroadcastChannel(JOIN_PREFIX + guestId);
    ack.postMessage({ type: 'accept' });
    ack.close();
    for (const cb of [...this.peerCbs]) cb(transport);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.discovery.onmessage = null;
    this.discovery.close();
    this.hostChannel.onmessage = null;
    this.hostChannel.close();
    for (const peer of [...this.peers]) peer.close();
    this.peers.clear();
  }
}

async function discoverDevRooms(timeoutMs: number): Promise<DiscoveredRoom[]> {
  const channel = new BroadcastChannel(DISCOVERY_CHANNEL);
  const probeId = randomId();
  const rooms = new Map<string, DiscoveredRoom>();
  channel.onmessage = (event: MessageEvent) => {
    const msg = event.data as DevMessage | null;
    if (!msg || msg.type !== 'room' || msg.to !== probeId) return;
    if (
      typeof msg.host !== 'string' ||
      typeof msg.port !== 'number' ||
      typeof msg.mode !== 'string' ||
      !['standard', 'mixed', 'fog'].includes(msg.mode)
    ) {
      return;
    }
    rooms.set(msg.host, {
      host: msg.host,
      port: msg.port,
      mode: msg.mode as GameMode,
      name: typeof msg.name === 'string' ? msg.name : '开发房间',
    });
  };
  channel.postMessage({ type: 'probe', id: probeId });
  await new Promise<void>((resolve) => setTimeout(resolve, Math.min(600, Math.max(150, timeoutMs))));
  channel.close();
  return [...rooms.values()];
}

async function joinDevHost(hostId: string): Promise<LinkTransport> {
  const guestId = randomId();
  const accept = new BroadcastChannel(JOIN_PREFIX + guestId);
  const hostChannel = new BroadcastChannel(HOST_PREFIX + hostId);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new LinkError('E_CONNECT_TIMEOUT', '没有找到开发房间，请确认房主页面仍开着'));
    }, 2500);
    accept.onmessage = (event: MessageEvent) => {
      const msg = event.data as DevMessage | null;
      if (msg?.type === 'accept') {
        clearTimeout(timer);
        resolve();
      }
    };
    hostChannel.postMessage({ type: 'join', guest: guestId });
  }).finally(() => {
    accept.close();
    hostChannel.close();
  });
  return new DevTransport(new BroadcastChannel(PEER_PREFIX + guestId));
}

let devHost: DevHostEndpoint | null = null;

export function createDevLinkApi(kind: 'lan' | 'bluetooth'): LinkApi | null {
  if (kind !== 'lan') return null;
  return {
    kind: 'lan',
    async startHost(mode: GameMode): Promise<HostEndpoint> {
      devHost?.close();
      devHost = new DevHostEndpoint(randomId(), mode);
      return devHost;
    },
    async discoverLan(timeoutMs = 600): Promise<DiscoveredRoom[]> {
      return discoverDevRooms(timeoutMs);
    },
    async joinLan(host: string): Promise<LinkTransport> {
      return joinDevHost(host);
    },
    stop(): void {
      devHost?.close();
      devHost = null;
    },
  };
}
