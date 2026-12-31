/**
 * Platform seam for the link transports.
 *
 * On the Android build this wraps the local `jieqi-link` Cordova plugin (TCP/UDP on Wi-Fi and
 * Bluetooth Classic RFCOMM, see cordova-plugins/jieqi-link). In a Vite dev server it falls back to
 * the BroadcastChannel dev link so two browser tabs can exercise the whole lobby + game flow; in a
 * production web build there is no transport and `createLinkApi` returns null (the lobby explains
 * that online play needs the Android app).
 */

import type { GameMode } from '../core/types';
import { parseDiscoveryReplies } from '../net/discovery';
import type { LinkKind, DiscoveredRoom, HostEndpoint, LinkTransport, PairedDevice } from '../net/transport';

export interface BluetoothStatus {
  readonly available: boolean;
  readonly enabled: boolean;
  readonly permission: 'granted' | 'missing';
  readonly devices: readonly PairedDevice[];
}

export interface LinkApi {
  readonly kind: LinkKind;
  startHost(mode: GameMode): Promise<HostEndpoint>;
  stop(): void;
  discoverLan?(timeoutMs?: number): Promise<DiscoveredRoom[]>;
  joinLan?(host: string, port: number): Promise<LinkTransport>;
  btStatus?(): Promise<BluetoothStatus>;
  btRequestPermissions?(): Promise<boolean>;
  btRequestEnable?(): Promise<boolean>;
  /** Resolves the granted discoverable duration in seconds; 0 when the user declined. */
  btRequestDiscoverable?(): Promise<number>;
  btOpenSettings?(): void;
  joinBluetooth?(address: string): Promise<LinkTransport>;
}

export class LinkError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = 'LinkError';
    this.code = code;
  }
}

interface NativeEvent {
  event: string;
  id?: string;
  data?: string;
  error?: string;
  code?: string;
  message?: string;
}

interface NativePlugin {
  watch(onEvent: (event: NativeEvent) => void): void;
  startLanHost(options: { mode: string }): Promise<{ port: number; endpoints: string[] }>;
  discoverLan(options: { timeoutMs: number }): Promise<{ rooms: Array<{ host: string; payload: unknown }> }>;
  joinLan(options: { host: string; port: number }): Promise<{ id?: string } | void>;
  stop(): Promise<void>;
  send(options: { id: string; data: string }): Promise<void>;
  dropPeer(options: { id: string }): Promise<void>;
  btStatus(): Promise<BluetoothStatus>;
  btRequestPermissions(): Promise<{ granted: boolean }>;
  btRequestEnable(): Promise<{ enabled: boolean }>;
  btRequestDiscoverable(options: { seconds: number }): Promise<{ seconds: number }>;
  btOpenSettings(): Promise<void>;
  startBtHost(): Promise<void>;
  joinBt(options: { address: string }): Promise<{ id?: string } | void>;
}

/** The connection id the native side assigned to a freshly opened client link, if it reported one. */
function clientLinkId(result: unknown): string {
  if (result && typeof result === 'object') {
    const id = (result as { id?: unknown }).id;
    if (typeof id === 'string' && id.length > 0) return id;
  }
  return 'client';
}

function getNative(): NativePlugin | null {
  const cordova = (globalThis as { cordova?: { plugins?: { jieqiLink?: Partial<NativePlugin> } } })
    .cordova;
  const plugin = cordova?.plugins?.jieqiLink;
  if (!plugin) return null;
  const required: Array<keyof NativePlugin> = [
    'watch',
    'startLanHost',
    'discoverLan',
    'joinLan',
    'stop',
    'send',
    'dropPeer',
    'btStatus',
    'btRequestPermissions',
    'btRequestEnable',
    'btRequestDiscoverable',
    'btOpenSettings',
    'startBtHost',
    'joinBt',
  ];
  for (const key of required) {
    if (typeof plugin[key] !== 'function') return null;
  }
  return plugin as NativePlugin;
}

export function isNativeLinkAvailable(): boolean {
  return getNative() !== null;
}

function normalizeNativeError(error: unknown): LinkError {
  if (error && typeof error === 'object') {
    const e = error as { code?: unknown; message?: unknown };
    const code = typeof e.code === 'string' ? e.code : 'E_UNKNOWN';
    const message = typeof e.message === 'string' ? e.message : code;
    return new LinkError(code, message);
  }
  return new LinkError('E_UNKNOWN', String(error));
}

/** Maps transport error codes to player-facing Chinese hints. */
export function describeLinkError(error: unknown): string {
  if (!(error instanceof Error)) return '连接出现未知问题';
  const code = error instanceof LinkError ? error.code : '';
  switch (code) {
    case 'E_BT_PERM':
      return '需要“附近设备”权限：请允许揭棋使用蓝牙后重试。';
    case 'E_PERM':
      return '缺少所需权限，请在系统设置中允许后重试。';
    case 'E_BT_OFF':
      return '蓝牙尚未开启，请先开启蓝牙。';
    case 'E_BT_UNAVAILABLE':
      return '此设备不支持蓝牙（模拟器通常没有蓝牙适配器）。';
    case 'E_BT_NOT_PAIRED':
      return '这台设备还没有和对方配对：请先到系统蓝牙设置里配对两台手机，再回来刷新设备。';
    case 'E_BT_HOST': {
      // Keep the native detail (e.g. `IOException: Error: -1`) visible: it is the only clue for
      // diagnosing ROM-specific stack refusals from a user screenshot.
      const detail = error.message && error.message !== code ? `（${error.message}）` : '';
      return `蓝牙房间监听失败${detail}：请确认蓝牙已开启、已允许“附近设备”权限，重开蓝牙后再试，或改用局域网联机。`;
    }
    case 'E_BIND':
      return '无法创建房间：端口被占用，请关闭后再试。';
    case 'E_CONNECT':
      return '连接失败：请确认对方仍在等待，且两台设备已配对 / 在同一 Wi-Fi。';
    case 'E_DISCOVERY':
      return '搜索房间失败，可让房主报出屏幕上的 IP:端口手动连接。';
    case 'E_CONNECT_TIMEOUT':
      return '连接超时：请确认双方在同一 Wi-Fi，且路由器未开启 AP 隔离。';
    default:
      return error.message || '连接出现问题，请重试';
  }
}

class NativeTransport implements LinkTransport {
  readonly kind: LinkKind;
  private readonly lineCbs = new Set<(line: string) => void>();
  private readonly closeCbs = new Set<(error?: string) => void>();
  private closed = false;

  constructor(
    readonly id: string,
    readonly role: 'hostPeer' | 'client',
    kind: LinkKind,
    private readonly channel: NativeChannel,
  ) {
    this.kind = kind;
  }

  send(line: string): void {
    if (this.closed) throw new LinkError('E_CLOSED', '连接已关闭');
    if (line.includes('\n')) throw new LinkError('E_BAD_INPUT', '一行只能发送一条消息');
    void this.channel.send(this.id, line).catch((error: unknown) => {
      if (this.closed) return;
      // The native side refused the write (the socket is already gone). Tell the session now so it
      // fails cleanly with a visible message instead of waiting for a reply that can never arrive.
      this.emitClose(error instanceof Error ? error.message : 'send-failed');
    });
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
    this.channel.closeTransport(this);
  }

  emitLine(line: string): void {
    for (const cb of [...this.lineCbs]) cb(line);
  }

  emitClose(error?: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const cb of [...this.closeCbs]) cb(error);
  }

  isClosed(): boolean {
    return this.closed;
  }
}

class NativeChannel {
  host: NativeHostEndpoint | null = null;
  private readonly transports = new Map<string, NativeTransport>();
  private readonly buffers = new Map<string, string[]>();
  private readonly closedEarly = new Map<string, string | undefined>();
  private watching = false;

  constructor(private readonly native: NativePlugin) {}

  ensureWatch(): void {
    if (this.watching) return;
    this.watching = true;
    this.native.watch((event) => this.onEvent(event));
  }

  private onEvent(event: NativeEvent): void {
    const id = event.id;
    if (!id) return;
    switch (event.event) {
      case 'peer': {
        const host = this.host;
        if (!host || host.closed) {
          void this.native.dropPeer({ id }).catch(() => {});
          return;
        }
        const transport = new NativeTransport(id, 'hostPeer', host.kind, this);
        this.transports.set(id, transport);
        host.emitPeer(transport);
        // Lines that arrived before the peer event was dispatched must not be lost: replay them now
        // that the host session has attached its listeners.
        this.replayBuffered(transport);
        return;
      }
      case 'message': {
        const transport = this.transports.get(id);
        if (transport) transport.emitLine(event.data ?? '');
        else {
          const list = this.buffers.get(id) ?? [];
          list.push(event.data ?? '');
          this.buffers.set(id, list);
        }
        return;
      }
      case 'closed': {
        const transport = this.transports.get(id);
        if (transport) {
          this.transports.delete(id);
          transport.emitClose(event.error);
        } else {
          this.closedEarly.set(id, event.error);
        }
        return;
      }
      default:
        return;
    }
  }

  claimClient(kind: LinkKind, id = 'client'): NativeTransport {
    const transport = new NativeTransport(id, 'client', kind, this);
    this.transports.set(id, transport);
    this.replayBuffered(transport);
    return transport;
  }

  /** Delivers anything the native side reported for `id` before the transport object existed. */
  private replayBuffered(transport: NativeTransport): void {
    const id = transport.id;
    const buffered = this.buffers.get(id) ?? [];
    this.buffers.delete(id);
    const closed = this.closedEarly.has(id);
    const closeError = this.closedEarly.get(id);
    this.closedEarly.delete(id);
    if (buffered.length > 0 || closed) {
      setTimeout(() => {
        if (transport.isClosed()) return;
        for (const line of buffered) transport.emitLine(line);
        if (closed) transport.emitClose(closeError);
      }, 0);
    }
  }

  send(id: string, line: string): Promise<void> {
    return this.native.send({ id, data: line });
  }

  dropPeer(id: string): void {
    this.transports.delete(id);
    void this.native.dropPeer({ id }).catch(() => {});
  }

  stopAll(): void {
    this.host = null;
    this.transports.clear();
    this.buffers.clear();
    this.closedEarly.clear();
    void this.native.stop().catch(() => {});
  }

  closeTransport(transport: NativeTransport): void {
    if (transport.role === 'hostPeer') {
      this.dropPeer(transport.id);
    } else {
      this.transports.delete(transport.id);
      void this.native.stop().catch(() => {});
    }
  }
}

class NativeHostEndpoint implements HostEndpoint {
  readonly kind: LinkKind;
  closed = false;
  private readonly peerCbs = new Set<(peer: LinkTransport) => void>();

  constructor(
    kind: LinkKind,
    readonly endpoints: readonly string[],
    private readonly channel: NativeChannel,
  ) {
    this.kind = kind;
  }

  onPeer(cb: (peer: LinkTransport) => void): () => void {
    this.peerCbs.add(cb);
    return () => this.peerCbs.delete(cb);
  }

  emitPeer(peer: LinkTransport): void {
    for (const cb of [...this.peerCbs]) cb(peer);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.channel.host === this) this.channel.stopAll();
  }
}

class NativeLanApi implements LinkApi {
  readonly kind = 'lan' as const;
  constructor(
    private readonly channel: NativeChannel,
    private readonly native: NativePlugin,
  ) {}

  async startHost(mode: GameMode): Promise<HostEndpoint> {
    if (this.channel.host) this.channel.host.close();
    let result: { port: number; endpoints: string[] };
    try {
      result = await this.native.startLanHost({ mode });
    } catch (error) {
      throw normalizeNativeError(error);
    }
    const endpoint = new NativeHostEndpoint('lan', result.endpoints ?? [], this.channel);
    this.channel.host = endpoint;
    return endpoint;
  }

  async discoverLan(timeoutMs = 1500): Promise<DiscoveredRoom[]> {
    try {
      const result = await this.native.discoverLan({ timeoutMs });
      return parseDiscoveryReplies(result.rooms ?? []);
    } catch (error) {
      throw normalizeNativeError(error);
    }
  }

  async joinLan(host: string, port: number): Promise<LinkTransport> {
    let result: unknown;
    try {
      result = await this.native.joinLan({ host, port });
    } catch (error) {
      throw normalizeNativeError(error);
    }
    return this.channel.claimClient('lan', clientLinkId(result));
  }

  stop(): void {
    this.channel.stopAll();
  }
}

class NativeBluetoothApi implements LinkApi {
  readonly kind = 'bluetooth' as const;
  constructor(
    private readonly channel: NativeChannel,
    private readonly native: NativePlugin,
  ) {}

  async btStatus(): Promise<BluetoothStatus> {
    try {
      const status = await this.native.btStatus();
      return {
        available: !!status.available,
        enabled: !!status.enabled,
        permission: status.permission === 'granted' ? 'granted' : 'missing',
        devices: Array.isArray(status.devices) ? status.devices : [],
      };
    } catch (error) {
      throw normalizeNativeError(error);
    }
  }

  async btRequestPermissions(): Promise<boolean> {
    try {
      return !!(await this.native.btRequestPermissions()).granted;
    } catch (error) {
      throw normalizeNativeError(error);
    }
  }

  async btRequestEnable(): Promise<boolean> {
    try {
      return !!(await this.native.btRequestEnable()).enabled;
    } catch (error) {
      throw normalizeNativeError(error);
    }
  }

  async btRequestDiscoverable(): Promise<number> {
    try {
      const result = await this.native.btRequestDiscoverable({ seconds: 300 });
      return Number(result.seconds) || 0;
    } catch (error) {
      throw normalizeNativeError(error);
    }
  }

  btOpenSettings(): void {
    void this.native.btOpenSettings().catch(() => {});
  }

  async startHost(_mode: GameMode): Promise<HostEndpoint> {
    if (this.channel.host) this.channel.host.close();
    try {
      await this.native.startBtHost();
    } catch (error) {
      throw normalizeNativeError(error);
    }
    const endpoint = new NativeHostEndpoint('bluetooth', [], this.channel);
    this.channel.host = endpoint;
    return endpoint;
  }

  async joinBluetooth(address: string): Promise<LinkTransport> {
    let result: unknown;
    try {
      result = await this.native.joinBt({ address });
    } catch (error) {
      throw normalizeNativeError(error);
    }
    return this.channel.claimClient('bluetooth', clientLinkId(result));
  }

  stop(): void {
    this.channel.stopAll();
  }
}

let sharedChannel: NativeChannel | null = null;

/**
 * Returns a link API for `kind`, or null when this build has no transport for it (production web for
 * Bluetooth, production web for LAN too). Dev builds get the BroadcastChannel LAN link.
 */
export async function createLinkApi(kind: LinkKind): Promise<LinkApi | null> {
  const native = getNative();
  if (native) {
    if (!sharedChannel) {
      sharedChannel = new NativeChannel(native);
      sharedChannel.ensureWatch();
    }
    return kind === 'lan'
      ? new NativeLanApi(sharedChannel, native)
      : new NativeBluetoothApi(sharedChannel, native);
  }
  if (import.meta.env.DEV) {
    const dev = await import('./link-dev');
    return dev.createDevLinkApi(kind);
  }
  return null;
}
