import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { APP_VERSION } from '../src/app-version';

const root = new URL('../', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), 'utf8');

describe('release metadata', () => {
  it('keeps the app version and Android version code in lockstep', () => {
    const pkg = JSON.parse(read('package.json')) as { version: string; androidVersionCode: number };
    const config = read('cordova/config.xml');
    expect(APP_VERSION).toBe(pkg.version);
    expect(APP_VERSION).toBe('1.10.0');
    expect(pkg.androidVersionCode).toBe(30);
    expect(config).toContain(`version="${pkg.version}" android-versionCode="${pkg.androidVersionCode}"`);
  });

  it('declares the link plugin and its Android networking permissions', () => {
    const cordovaPkg = JSON.parse(read('cordova/package.json')) as {
      cordova?: { plugins?: Record<string, unknown> };
      devDependencies?: Record<string, string>;
    };
    expect(cordovaPkg.cordova?.plugins?.['jieqi-link']).toBeDefined();
    expect(cordovaPkg.devDependencies?.['jieqi-link']).toBe('file:../cordova-plugins/jieqi-link');
    const pluginXml = read('cordova-plugins/jieqi-link/plugin.xml');
    for (const permission of [
      'android.permission.INTERNET',
      'android.permission.BLUETOOTH_CONNECT',
      'android.permission.BLUETOOTH_ADVERTISE',
    ]) {
      expect(pluginXml).toContain(permission);
    }
    // SCAN is deliberately absent: JieQi only connects to devices bonded in system settings.
    expect(pluginXml).not.toContain('BLUETOOTH_SCAN');
    expect(pluginXml).toContain('com.jieqi.link.JieqiLinkPlugin');
  });
});
