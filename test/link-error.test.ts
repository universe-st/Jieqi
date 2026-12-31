import { describe, expect, it } from 'vitest';
import { describeLinkError, LinkError } from '../src/platform/link';

describe('describeLinkError — transport hints', () => {
  it('keeps the native listen failure detail for E_BT_HOST so ROM errors are diagnosable', () => {
    const text = describeLinkError(new LinkError('E_BT_HOST', 'IOException: Error: -1'));
    expect(text).toContain('蓝牙房间监听失败');
    expect(text).toContain('（IOException: Error: -1）');
    expect(text).toContain('局域网联机');
  });

  it('does not print an empty detail when the native side gave none', () => {
    expect(describeLinkError(new LinkError('E_BT_HOST'))).toBe(
      '蓝牙房间监听失败：请确认蓝牙已开启、已允许“附近设备”权限，重开蓝牙后再试，或改用局域网联机。',
    );
  });

  it('maps the bluetooth permission, power and pairing codes to their own hints', () => {
    expect(describeLinkError(new LinkError('E_BT_PERM'))).toContain('附近设备');
    expect(describeLinkError(new LinkError('E_BT_OFF'))).toContain('蓝牙尚未开启');
    expect(describeLinkError(new LinkError('E_BT_NOT_PAIRED'))).toContain('配对');
  });

  it('falls back to the error message for unmapped codes and non-errors', () => {
    expect(describeLinkError(new LinkError('E_CUSTOM', '自定义错误'))).toBe('自定义错误');
    expect(describeLinkError('boom')).toBe('连接出现未知问题');
  });
});
