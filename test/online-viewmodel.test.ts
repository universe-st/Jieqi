import { describe, expect, it } from 'vitest';
import { GameViewModel } from '../src/vm/GameViewModel';

describe('GameViewModel online wording and controls', () => {
  it('speaks of 对手 instead of 电脑 and names the link', () => {
    const vm = new GameViewModel();
    vm.setPlayer('red');
    vm.reset();
    expect(vm.aiName.value).toBe('电脑 · 黑方');
    expect(vm.onlineLabel.value).toBe('');
    expect(vm.status.value).toBe('红方先行，请落子');

    vm.setOnline('lan');
    expect(vm.online.value).toBe(true);
    expect(vm.aiName.value).toBe('对手 · 黑方');
    expect(vm.onlineLabel.value).toBe('局域网联机');

    vm.setOnline('bluetooth');
    expect(vm.onlineLabel.value).toBe('蓝牙联机');

    vm.setPlayer('black');
    vm.reset();
    expect(vm.status.value).toBe('等待对手执红方先行…');
    expect(vm.aiName.value).toBe('对手 · 红方');
    expect(vm.turnLabel.value).toBe('红方行棋');
  });

  it('hides undo while online and reports the host-confirmation wait', () => {
    const vm = new GameViewModel();
    vm.setPlayer('red');
    vm.reset();
    vm.pushMove({ key: '1', index: 1, color: 'red', notation: '炮二平五' });
    expect(vm.canUndo.value).toBe(true);

    vm.setOnline('lan');
    expect(vm.canUndo.value).toBe(false);

    vm.turn.value = 'black';
    expect(vm.turnHeadline.value).toBe('等待对方行棋');
    expect(vm.thinkingText.value).toBe('黑方行棋');

    vm.awaitingHost.value = true;
    expect(vm.turnHeadline.value).toBe('等待房主确认');
    expect(vm.thinkingText.value).toBe('等待确认中');

    // Turning online off clears the transient wait flag and restores AI wording.
    vm.setOnline(null);
    expect(vm.awaitingHost.value).toBe(false);
    expect(vm.aiName.value).toBe('电脑 · 黑方');
    expect(vm.canUndo.value).toBe(true);
  });
});
