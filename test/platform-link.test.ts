import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HostSession } from '../src/net/host';
import { createLinkApi, type LinkApi } from '../src/platform/link';
import { waitFor } from './support/net';

interface FakePlugin {
  watch: (cb: (event: Record<string, unknown>) => void) => void;
  startLanHost: ReturnType<typeof vi.fn>;
  discoverLan: ReturnType<typeof vi.fn>;
  joinLan: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  dropPeer: ReturnType<typeof vi.fn>;
  btStatus: ReturnType<typeof vi.fn>;
  btRequestPermissions: ReturnType<typeof vi.fn>;
  btRequestEnable: ReturnType<typeof vi.fn>;
  btRequestDiscoverable: ReturnType<typeof vi.fn>;
  btOpenSettings: ReturnType<typeof vi.fn>;
  startBtHost: ReturnType<typeof vi.fn>;
  joinBt: ReturnType<typeof vi.fn>;
}

function installFakeNative(): {
  plugin: FakePlugin;
  emit: (event: Record<string, unknown>) => void;
} {
  const watchers: Array<(event: Record<string, unknown>) => void> = [];
  const plugin: FakePlugin = {
    watch: (cb) => {
      watchers.push(cb);
    },
    startLanHost: vi.fn(async () => ({ port: 44721, endpoints: ['192.168.1.5:44721'] })),
    discoverLan: vi.fn(async () => ({ rooms: [] })),
    joinLan: vi.fn(async () => ({ id: 'client-1' })),
    stop: vi.fn(async () => {}),
    send: vi.fn(async () => {}),
    dropPeer: vi.fn(async () => {}),
    btStatus: vi.fn(async () => ({
      available: false,
      enabled: false,
      permission: 'missing',
      devices: [],
    })),
    btRequestPermissions: vi.fn(async () => ({ granted: false })),
    btRequestEnable: vi.fn(async () => ({ enabled: false })),
    btRequestDiscoverable: vi.fn(async () => ({ seconds: 0 })),
    btOpenSettings: vi.fn(async () => {}),
    startBtHost: vi.fn(async () => {}),
    joinBt: vi.fn(async () => ({ id: 'client-bt-1' })),
  };
  (globalThis as { cordova?: unknown }).cordova = { plugins: { jieqiLink: plugin } };
  return { plugin, emit: (event) => watchers.forEach((cb) => cb(event)) };
}

let api: LinkApi;
const fake = installFakeNative();

beforeEach(async () => {
  // The bridge keeps one shared channel for the page's lifetime; only the call log is reset.
  for (const fn of Object.values(fake.plugin)) {
    if (typeof fn === 'function' && 'mockClear' in fn) (fn as { mockClear: () => void }).mockClear();
  }
  api = (await createLinkApi('lan'))!;
  expect(api).not.toBeNull();
});

describe('原生 link 桥', () => {
  it('replays a line that arrived before its peer event (host join request is not lost)', async () => {
    const endpoint = await api.startHost('standard');
    const host = new HostSession({
      endpoint,
      mode: 'standard',
      hostColor: 'red',
      appVersion: '1.11.2',
      heartbeat: { pingMs: 0 },
    });
    let joined = '';
    let ready = 0;
    host.setListener({
      onJoinRequest: (info) => {
        joined = info.appVersion;
      },
      onReady: () => {
        ready += 1;
      },
    });

    // Out-of-order delivery from the native plugin: the guest's join line before the peer event.
    fake.emit({
      event: 'message',
      id: 'peer-1',
      data: JSON.stringify({ v: 1, t: 'join', appVersion: '1.11.2' }),
    });
    fake.emit({ event: 'peer', id: 'peer-1' });

    await waitFor(() => joined === '1.11.2', 1000, 'buffered join replayed');
    expect(ready).toBe(0);
    expect(host.acceptJoin()).toBe(true);
    expect(fake.plugin.send).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'peer-1', data: expect.stringContaining('"t":"welcome"') }),
    );
    await host.dispose();
  });

  it('uses the native client connection id so stale closed events cannot kill the next join', async () => {
    fake.plugin.joinLan.mockResolvedValueOnce({ id: 'client-7' });
    const first = await api.joinLan!('192.168.1.5', 44721);
    first.send('{"v":1,"t":"ping","ts":1}');
    expect(fake.plugin.send).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'client-7' }),
    );
    let firstClosed = 0;
    first.onClose(() => {
      firstClosed += 1;
    });
    first.close();
    expect(firstClosed).toBe(0); // our own close is not reported back through onClose

    // The native reader reports the old connection's close a moment later.
    fake.emit({ event: 'closed', id: 'client-7', error: 'io' });

    fake.plugin.joinLan.mockResolvedValueOnce({ id: 'client-8' });
    const second = await api.joinLan!('192.168.1.5', 44721);
    second.send('{"v":1,"t":"ping","ts":2}');
    expect(fake.plugin.send).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'client-8' }),
    );
    let secondClosed = 0;
    second.onClose(() => {
      secondClosed += 1;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(secondClosed).toBe(0);
  });

  it('surfaces a native send failure as a closed transport instead of swallowing it', async () => {
    fake.plugin.joinLan.mockResolvedValueOnce({ id: 'client-9' });
    const transport = await api.joinLan!('192.168.1.5', 44721);
    fake.plugin.send.mockRejectedValueOnce(new Error('connection is not open'));
    let closed = 0;
    transport.onClose(() => {
      closed += 1;
    });
    expect(() => transport.send('{"v":1,"t":"ping","ts":1}')).not.toThrow();
    await waitFor(() => closed === 1, 1000, 'transport closed after send rejection');
  });
});
