import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PORT,
  parseDiscoveryReply,
  parseDiscoveryReplies,
  parseEndpoint,
} from '../src/net/discovery';

describe('manual endpoint and discovery payload parsing', () => {
  it('parses ip:port, host:port and bare IPv4', () => {
    expect(parseEndpoint('192.168.1.20:44721')).toEqual({ host: '192.168.1.20', port: 44721 });
    expect(parseEndpoint('  192.168.1.20:5000  ')).toEqual({ host: '192.168.1.20', port: 5000 });
    expect(parseEndpoint('192.168.1.20')).toEqual({ host: '192.168.1.20', port: DEFAULT_PORT });
    expect(parseEndpoint('phone.local:45000')).toEqual({ host: 'phone.local', port: 45000 });
  });

  it('rejects empty, malformed and out-of-range entries', () => {
    for (const bad of ['', '   ', ':44721', '1.2.3.4:', '1.2.3.4:0', '1.2.3.4:99999', 'bad host', 'http://1.2.3.4', 'a b', '1.2.3.4:abc', '-x:10']) {
      expect(parseEndpoint(bad), bad).toBeNull();
    }
  });

  it('accepts only well-formed jieqi discovery replies', () => {
    const good = { app: 'jieqi', proto: 1, port: 44721, mode: 'mixed', name: '揭棋房间' };
    expect(parseDiscoveryReply(good, '192.168.1.5')).toEqual({
      host: '192.168.1.5',
      port: 44721,
      mode: 'mixed',
      name: '揭棋房间',
    });
    expect(parseDiscoveryReply({ ...good, name: '' }, '10.0.0.2')?.name).toBe('揭棋房间');
    expect(parseDiscoveryReply({ ...good, app: 'other' }, '10.0.0.2')).toBeNull();
    expect(parseDiscoveryReply({ ...good, proto: 2 }, '10.0.0.2')).toBeNull();
    expect(parseDiscoveryReply({ ...good, port: 70000 }, '10.0.0.2')).toBeNull();
    expect(parseDiscoveryReply({ ...good, mode: 'cheat' }, '10.0.0.2')).toBeNull();
    expect(parseDiscoveryReply(null, '10.0.0.2')).toBeNull();
    expect(parseDiscoveryReply(good, '')).toBeNull();
  });

  it('dedupes discovered rooms by host:port', () => {
    const payload = { app: 'jieqi', proto: 1, port: 44721, mode: 'standard', name: 'A' };
    const rooms = parseDiscoveryReplies([
      { host: '10.0.0.2', payload },
      { host: '10.0.0.2', payload },
      { host: '10.0.0.3', payload: { ...payload, mode: 'fog' } },
      { host: '10.0.0.4', payload: { broken: true } },
    ]);
    expect(rooms.map((r) => `${r.host}:${r.port}:${r.mode}`)).toEqual([
      '10.0.0.2:44721:standard',
      '10.0.0.3:44721:fog',
    ]);
  });
});
