/**
 * 联机对战大厅 — choose LAN / Bluetooth, host or join a room, then hand the live session to GameScene.
 *
 * All networking logic lives in `src/net` and `src/platform/link`; this scene only renders the steps
 * and routes the session callbacks:
 *   choose → (hostConfig → hostWait | joinLan | joinBt | joinBt devices) → game
 *
 * A completed handshake calls `enterGame()`: the session is handed off to GameScene and this scene
 * stops without disposing it (SHUTDOWN only cleans up when nothing was handed off).
 */

import Phaser from 'phaser';
import { ref } from '@phaser-mvvm/core';
import {
  Button,
  Column,
  Divider,
  List,
  Panel,
  Row,
  Scroll,
  Spacer,
  Text,
  TextField,
  render,
} from '@phaser-mvvm/widgets/compose';

import { APP_VERSION } from '../app-version';
import { audioDirector, type AudioDirector } from '../audio/AudioDirector';
import { haptics } from '../audio/haptics';
import { MODE_NAME, type GameMode } from '../core/types';
import { parseEndpoint } from '../net/discovery';
import { GuestSession } from '../net/guest';
import { HostSession } from '../net/host';
import type { OnlineSession, SessionListener } from '../net/session';
import type { DiscoveredRoom, LinkKind, LinkTransport, PairedDevice } from '../net/transport';
import { installNativeBridge } from '../platform/native';
import {
  createLinkApi,
  describeLinkError,
  type LinkApi,
} from '../platform/link';
import { drawCurtain } from '../ui/backdrop';
import { C, TITLE_STACK } from '../ui/palette';
import { applyRenderScale } from '../ui/render-scale';
import { buildTextures } from '../ui/textures';
import { loadMode, saveMode } from '../vm/prefs';
import { announceScreen } from './screen';

type LobbyStep = 'choose' | 'hostConfig' | 'hostWait' | 'joinLan' | 'joinBt';
type SeatChoice = 'red' | 'black' | 'random';

const MODE_ORDER: readonly GameMode[] = ['standard', 'mixed', 'fog'];
const SEAT_CHOICES: ReadonlyArray<{ value: SeatChoice; label: string }> = [
  { value: 'red', label: '执红先行' },
  { value: 'black', label: '执黑后行' },
  { value: 'random', label: '随机执子' },
];

export interface LobbySnapshot {
  step: LobbyStep;
  link: LinkKind | null;
  busy: boolean;
  status: string;
  error: string;
  mode: GameMode;
  seat: SeatChoice;
  rooms: number;
  devices: number;
  joinRequest: boolean;
  endpoints: string[];
  lanSupported: boolean;
  btSupported: boolean;
}

export class OnlineLobbyScene extends Phaser.Scene {
  private audio!: AudioDirector;
  private detachBridge: (() => void) | null = null;
  private alive = false;
  private handedOff = false;
  private leaving = false;

  private readonly step = ref<LobbyStep>('choose');
  private readonly link = ref<LinkKind | null>(null);
  private readonly mode = ref<GameMode>('standard');
  private readonly seat = ref<SeatChoice>('random');
  private readonly status = ref('');
  private readonly error = ref('');
  private readonly busy = ref(false);
  private readonly scanning = ref(false);
  private readonly rooms = ref<DiscoveredRoom[]>([]);
  private readonly devices = ref<PairedDevice[]>([]);
  private readonly manualIp = ref('');
  private readonly joinRequest = ref<{ appVersion: string } | null>(null);
  private readonly hostEndpoints = ref<string[]>([]);
  private readonly lanSupported = ref(false);
  private readonly btSupported = ref(false);
  private readonly btAvailable = ref(true);
  private readonly btEnabled = ref(true);
  private readonly btPermission = ref<'granted' | 'missing'>('granted');
  private readonly discoverableLeft = ref(0);

  private lanApi: LinkApi | null = null;
  private btApi: LinkApi | null = null;
  private api: LinkApi | null = null;
  private session: OnlineSession | null = null;
  private scanToken = 0;
  /** Generation of the latest create/join attempt; stale async results are discarded. */
  private flowToken = 0;
  private scanTimer: Phaser.Time.TimerEvent | null = null;
  private countdownTimer: Phaser.Time.TimerEvent | null = null;

  constructor() {
    super('lobby');
  }

  preload(): void {
    this.audio = audioDirector(this);
    this.audio.preload(this);
  }

  create(): void {
    announceScreen('lobby');
    applyRenderScale(this);
    buildTextures(this);
    this.audio.setBgm('menu');
    this.audio.start(this);
    this.cameras.main.setBackgroundColor(C.backdrop);
    drawCurtain(this, { gate: false });

    // Phaser reuses the scene object on every visit — reset every field we mutate.
    this.alive = true;
    this.handedOff = false;
    this.leaving = false;
    this.session = null;
    this.api = null;
    this.lanApi = null;
    this.btApi = null;
    this.scanToken += 1;
    this.flowToken += 1;
    this.step.value = 'choose';
    this.link.value = null;
    this.mode.value = loadMode();
    this.seat.value = 'random';
    this.status.value = '';
    this.error.value = '';
    this.busy.value = false;
    this.scanning.value = false;
    this.rooms.value = [];
    this.devices.value = [];
    this.manualIp.value = '';
    this.joinRequest.value = null;
    this.hostEndpoints.value = [];
    this.lanSupported.value = false;
    this.btSupported.value = false;
    this.btAvailable.value = true;
    this.btEnabled.value = true;
    this.btPermission.value = 'granted';
    this.discoverableLeft.value = 0;

    this.buildLayout();
    this.installBack();

    this.countdownTimer = this.time.addEvent({
      delay: 1000,
      loop: true,
      callback: () => {
        if (this.discoverableLeft.value > 0) this.discoverableLeft.value -= 1;
      },
    });

    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      this.alive = false;
      this.stopTimers();
      this.detachBridge?.();
      this.detachBridge = null;
      if (!this.handedOff) {
        this.session?.dispose();
        this.session = null;
        this.api?.stop();
      }
    });

    this.cameras.main.fadeIn(220, 0, 0, 0);
    void this.detectTransports();
  }

  /** Called by the backdoor. */
  snapshot(): LobbySnapshot {
    return {
      step: this.step.value,
      link: this.link.value,
      busy: this.busy.value,
      status: this.status.value,
      error: this.error.value,
      mode: this.mode.value,
      seat: this.seat.value,
      rooms: this.rooms.value.length,
      devices: this.devices.value.length,
      joinRequest: this.joinRequest.value !== null,
      endpoints: [...this.hostEndpoints.value],
      lanSupported: this.lanSupported.value,
      btSupported: this.btSupported.value,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Transport detection / Bluetooth gates
  // ---------------------------------------------------------------------------------------------

  private async detectTransports(): Promise<void> {
    try {
      const [lan, bt] = await Promise.all([createLinkApi('lan'), createLinkApi('bluetooth')]);
      if (!this.alive) return;
      this.lanApi = lan;
      this.btApi = bt;
      this.lanSupported.value = lan !== null;
      this.btSupported.value = bt !== null;
    } catch {
      if (this.alive) {
        this.lanSupported.value = false;
        this.btSupported.value = false;
      }
    }
  }

  private btBlocked(): boolean {
    return (
      !this.btSupported.value ||
      !this.btAvailable.value ||
      this.btPermission.value !== 'granted' ||
      !this.btEnabled.value
    );
  }

  private btGateText(): string {
    if (!this.btSupported.value) return '当前版本不支持蓝牙联机（请在 Android 版中使用）。';
    if (!this.btAvailable.value) return '未检测到蓝牙适配器（模拟器通常没有蓝牙）。';
    if (this.btPermission.value !== 'granted') return '需要授予“附近设备”权限，才能列出已配对设备并连接。';
    if (!this.btEnabled.value) return '蓝牙尚未开启，请先开启蓝牙。';
    return '蓝牙已就绪。首次使用请先在系统蓝牙里配对两台手机。';
  }

  private async refreshBtStatus(): Promise<void> {
    const api = this.btApi;
    if (!api?.btStatus) return;
    try {
      const s = await api.btStatus();
      if (!this.alive) return;
      this.btAvailable.value = s.available;
      this.btEnabled.value = s.enabled;
      this.btPermission.value = s.permission;
      this.devices.value = [...s.devices];
    } catch (error) {
      if (this.alive) this.error.value = describeLinkError(error);
    }
  }

  private async requestBtPermissions(): Promise<void> {
    const api = this.btApi;
    if (!api?.btRequestPermissions || this.busy.value) return;
    this.busy.value = true;
    this.error.value = '';
    try {
      const granted = await api.btRequestPermissions();
      if (!this.alive) return;
      if (!granted) this.error.value = '未获得“附近设备”权限，无法使用蓝牙。';
      await this.refreshBtStatus();
    } catch (error) {
      if (this.alive) this.error.value = describeLinkError(error);
    } finally {
      if (this.alive) this.busy.value = false;
    }
  }

  private async requestBtEnable(): Promise<void> {
    const api = this.btApi;
    if (!api?.btRequestEnable || this.busy.value) return;
    this.busy.value = true;
    this.error.value = '';
    try {
      const enabled = await api.btRequestEnable();
      if (!this.alive) return;
      if (!enabled) this.error.value = '蓝牙未开启。';
      await this.refreshBtStatus();
    } catch (error) {
      if (this.alive) this.error.value = describeLinkError(error);
    } finally {
      if (this.alive) this.busy.value = false;
    }
  }

  private async requestBtDiscoverable(): Promise<void> {
    const api = this.btApi;
    if (!api?.btRequestDiscoverable || this.busy.value) return;
    this.busy.value = true;
    this.error.value = '';
    try {
      const seconds = await api.btRequestDiscoverable();
      if (!this.alive) return;
      if (seconds > 0) {
        this.discoverableLeft.value = seconds;
        this.status.value = `本机可在 ${seconds} 秒内被其他设备发现`;
      } else {
        this.error.value = '未允许本机被发现；已配对设备仍可直接连接。';
      }
    } catch (error) {
      if (this.alive) this.error.value = describeLinkError(error);
    } finally {
      if (this.alive) this.busy.value = false;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Step transitions
  // ---------------------------------------------------------------------------------------------

  private chooseLink(kind: LinkKind): void {
    if (this.busy.value) return;
    this.link.value = kind;
    this.error.value = '';
    this.status.value = '';
    if (kind === 'bluetooth') void this.refreshBtStatus();
  }

  private goHost(): void {
    if (!this.link.value) return;
    if (this.link.value === 'lan' && !this.lanApi) return;
    if (this.link.value === 'bluetooth' && !this.btApi) return;
    this.api = this.link.value === 'lan' ? this.lanApi : this.btApi;
    this.error.value = '';
    this.status.value = '';
    this.step.value = 'hostConfig';
    if (this.link.value === 'bluetooth') void this.refreshBtStatus();
  }

  private goJoin(): void {
    if (!this.link.value) return;
    if (this.link.value === 'lan' && !this.lanApi) return;
    if (this.link.value === 'bluetooth' && !this.btApi) return;
    this.api = this.link.value === 'lan' ? this.lanApi : this.btApi;
    this.error.value = '';
    this.status.value = '';
    this.joinRequest.value = null;
    if (this.link.value === 'lan') {
      this.step.value = 'joinLan';
      this.rooms.value = [];
      this.startScanLoop();
      void this.scanRooms();
    } else {
      this.step.value = 'joinBt';
      this.devices.value = [];
      void this.refreshBtStatus();
    }
  }

  private backToChoose(): void {
    this.stopScanLoop();
    this.scanToken += 1;
    this.flowToken += 1;
    this.leaveSession();
    this.joinRequest.value = null;
    this.scanning.value = false;
    this.error.value = '';
    this.status.value = '';
    this.busy.value = false;
    this.step.value = 'choose';
  }

  private startScanLoop(): void {
    this.stopScanLoop();
    this.scanTimer = this.time.addEvent({
      delay: 4000,
      loop: true,
      callback: () => {
        if (this.alive && this.step.value === 'joinLan' && !this.busy.value && !this.scanning.value) {
          void this.scanRooms();
        }
      },
    });
  }

  private stopScanLoop(): void {
    this.scanTimer?.remove(false);
    this.scanTimer = null;
  }

  private stopTimers(): void {
    this.scanTimer?.remove(false);
    this.scanTimer = null;
    this.countdownTimer?.remove(false);
    this.countdownTimer = null;
  }

  // ---------------------------------------------------------------------------------------------
  // Host flow
  // ---------------------------------------------------------------------------------------------

  private async createHost(): Promise<void> {
    const api = this.api;
    if (!api || this.busy.value || this.session) return;
    if (this.link.value === 'bluetooth' && this.btBlocked()) return;
    const token = ++this.flowToken;
    this.busy.value = true;
    this.error.value = '';
    this.status.value = '正在创建房间…';
    try {
      const endpoint = await api.startHost(this.mode.value);
      if (!this.alive || token !== this.flowToken || this.step.value !== 'hostConfig') {
        endpoint.close();
        if (this.alive && token === this.flowToken) this.busy.value = false;
        return;
      }
      this.hostEndpoints.value = [...endpoint.endpoints];
      const session = new HostSession({
        endpoint,
        mode: this.mode.value,
        hostColor: this.seat.value,
        appVersion: APP_VERSION,
      });
      session.setListener(this.hostListener());
      this.session = session;
      this.step.value = 'hostWait';
      this.status.value = '';
      this.joinRequest.value = null;
    } catch (error) {
      if (this.alive && token === this.flowToken) {
        this.error.value = describeLinkError(error);
        this.status.value = '';
        // Bluetooth may have been switched off / revoked while the room was being created.
        if (this.link.value === 'bluetooth') void this.refreshBtStatus();
      }
    } finally {
      if (this.alive && token === this.flowToken) this.busy.value = false;
    }
  }

  private hostListener(): SessionListener {
    return {
      onJoinRequest: (info) => {
        if (!this.alive || this.handedOff) return;
        this.error.value = '';
        this.joinRequest.value = { appVersion: info.appVersion };
        this.status.value = '有玩家请求加入';
      },
      onReady: () => this.enterGame(),
      onPeerLeft: () => {
        if (!this.alive || this.handedOff) return;
        this.joinRequest.value = null;
        this.status.value = '对方已离开，继续等待…';
      },
      onError: (err) => {
        if (!this.alive || this.handedOff) return;
        this.error.value = err.message;
      },
      onStatus: (text) => {
        if (this.alive && !this.handedOff) this.status.value = text;
      },
    };
  }

  private acceptJoin(): void {
    if (!(this.session instanceof HostSession) || !this.joinRequest.value) return;
    const accepted = this.session.acceptJoin();
    this.joinRequest.value = null;
    if (!accepted) {
      this.status.value = '';
      this.error.value = '对方已离开，请等待对方重新加入。';
      return;
    }
    this.error.value = '';
    this.status.value = '正在与对方握手…';
  }

  private declineJoin(): void {
    if (!(this.session instanceof HostSession)) return;
    this.joinRequest.value = null;
    this.status.value = '';
    this.session.declineJoin();
  }

  private cancelHost(): void {
    this.leaveSession();
    this.joinRequest.value = null;
    this.status.value = '';
    this.error.value = '';
    this.step.value = 'hostConfig';
  }

  private leaveSession(): void {
    const session = this.session;
    this.session = null;
    session?.dispose();
  }

  // ---------------------------------------------------------------------------------------------
  // Guest flow
  // ---------------------------------------------------------------------------------------------

  private async scanRooms(): Promise<void> {
    const api = this.lanApi;
    if (!api?.discoverLan || this.scanning.value) return;
    if (this.step.value !== 'joinLan') return;
    const token = ++this.scanToken;
    this.scanning.value = true;
    try {
      const found = await api.discoverLan(1200);
      if (!this.alive || token !== this.scanToken || this.step.value !== 'joinLan') return;
      this.rooms.value = found;
    } catch (error) {
      if (this.alive && token === this.scanToken) this.error.value = describeLinkError(error);
    } finally {
      if (this.alive && token === this.scanToken) this.scanning.value = false;
    }
  }

  private async connectLanRoom(host: string, port: number): Promise<void> {
    if (this.busy.value || this.session) return;
    const api = this.lanApi;
    if (!api?.joinLan) {
      this.error.value = '当前版本不支持局域网联机。';
      return;
    }
    const token = ++this.flowToken;
    this.busy.value = true;
    this.error.value = '';
    this.status.value = '正在连接房间…';
    try {
      const transport = await api.joinLan(host, port);
      if (!this.alive || token !== this.flowToken || this.step.value !== 'joinLan' || this.session) {
        transport.close();
        if (this.alive && token === this.flowToken) this.busy.value = false;
        return;
      }
      this.beginGuest(transport);
    } catch (error) {
      if (this.alive && token === this.flowToken) {
        this.error.value = describeLinkError(error);
        this.status.value = '';
        this.busy.value = false;
      }
    }
  }

  private async connectManual(): Promise<void> {
    if (this.busy.value) return;
    const parsed = parseEndpoint(this.manualIp.value);
    if (!parsed) {
      this.error.value = '地址格式应为 IP:端口，例如 192.168.1.20:44721';
      return;
    }
    await this.connectLanRoom(parsed.host, parsed.port);
  }

  private async connectBluetooth(address: string): Promise<void> {
    if (this.busy.value || this.session) return;
    const api = this.btApi;
    if (!api?.joinBluetooth) {
      this.error.value = '当前版本不支持蓝牙联机。';
      return;
    }
    if (this.btBlocked()) return;
    const token = ++this.flowToken;
    this.busy.value = true;
    this.error.value = '';
    this.status.value = '正在通过蓝牙连接…';
    try {
      const transport = await api.joinBluetooth(address);
      if (!this.alive || token !== this.flowToken || this.step.value !== 'joinBt' || this.session) {
        transport.close();
        if (this.alive && token === this.flowToken) this.busy.value = false;
        return;
      }
      this.beginGuest(transport);
    } catch (error) {
      if (this.alive && token === this.flowToken) {
        this.error.value = describeLinkError(error);
        this.status.value = '';
        this.busy.value = false;
        // The player may have just paired the other phone in system settings; pick it up.
        void this.refreshBtStatus();
      }
    }
  }

  private beginGuest(transport: LinkTransport): void {
    const session = new GuestSession({ transport, appVersion: APP_VERSION });
    session.setListener(this.guestListener());
    this.session = session;
    this.status.value = '已连接，等待房主确认…';
  }

  private guestListener(): SessionListener {
    return {
      onReady: () => this.enterGame(),
      onRefused: (reason) => {
        if (!this.alive || this.handedOff) return;
        const text =
          reason === 'protocol'
            ? '双方版本不一致，请更新到同一版本后再试。'
            : reason === 'declined'
              ? '房主拒绝了加入请求。'
              : '房间已被占用，请稍后再试。';
        this.guestFailed(text, false);
      },
      onPeerLeft: (info) => {
        if (!this.alive || this.handedOff) return;
        this.guestFailed(info.reason === 'protocol' ? '双方版本不一致或连接异常，请重试。' : '连接已断开，请重试。', false);
      },
      onError: (err) => {
        if (!this.alive || this.handedOff) return;
        if (err.code === 'protocol' || err.code === 'timeout') {
          this.guestFailed(err.message, false);
        }
      },
      onStatus: (text) => {
        if (this.alive && !this.handedOff) this.status.value = text;
      },
    };
  }

  private guestFailed(message: string, dispose: boolean): void {
    this.error.value = message;
    this.status.value = '';
    this.busy.value = false;
    if (dispose) this.session?.dispose();
    this.session = null;
  }

  // ---------------------------------------------------------------------------------------------
  // Hand-off & leaving
  // ---------------------------------------------------------------------------------------------

  private enterGame(): void {
    if (!this.alive || this.handedOff || !this.session) return;
    this.handedOff = true;
    const session = this.session;
    this.session = null;
    this.stopTimers();
    try {
      this.audio.play('click');
    } catch {
      // audio is best-effort
    }
    this.cameras.main.fadeOut(200, 0, 0, 0);
    this.cameras.main.once(Phaser.Cameras.Scene2D.Events.FADE_OUT_COMPLETE, () => {
      this.scene.start('game', {
        player: session.myColor,
        mode: session.mode,
        online: session,
      });
    });
  }

  private leaveToStart(): void {
    if (this.leaving) return;
    this.leaving = true;
    this.flowToken += 1;
    this.stopTimers();
    this.leaveSession();
    this.api?.stop();
    this.audio.play('click');
    haptics.pulse('light');
    this.cameras.main.fadeOut(220, 0, 0, 0);
    this.cameras.main.once(Phaser.Cameras.Scene2D.Events.FADE_OUT_COMPLETE, () => {
      this.scene.start('start');
    });
  }

  private installBack(): void {
    this.detachBridge?.();
    this.detachBridge = installNativeBridge({
      onBack: () => this.handleBack(),
      onPause: () => {
        this.audio.pause();
        this.session?.setForeground(false);
      },
      onResume: () => {
        this.audio.resume();
        this.session?.setForeground(true);
        if (this.link.value === 'bluetooth' && this.step.value === 'joinBt') {
          void this.refreshBtStatus();
        }
      },
    });
  }

  handleBack(): boolean {
    if (this.mvvm.modal.depth > 0) {
      this.mvvm.modal.closeTop();
      return true;
    }
    if (this.leaving) return true;
    if (this.step.value === 'hostWait') {
      this.cancelHost();
      return true;
    }
    if (this.step.value === 'hostConfig' || this.step.value === 'joinLan' || this.step.value === 'joinBt') {
      this.backToChoose();
      return true;
    }
    if (this.busy.value) return true;
    if (this.link.value !== null) {
      this.link.value = null;
      this.error.value = '';
      this.status.value = '';
      return true;
    }
    this.leaveToStart();
    return true;
  }

  // ---------------------------------------------------------------------------------------------
  // Layout
  // ---------------------------------------------------------------------------------------------

  private tap(run: () => void): () => void {
    return () => {
      try {
        this.audio.play('click');
      } catch {
        // audio is best-effort
      }
      try {
        haptics.pulse('light');
      } catch {
        // haptics is best-effort
      }
      run();
    };
  }

  private stageHintText(): string {
    switch (this.step.value) {
      case 'choose':
        return this.link.value
          ? '选择“创建房间”或“加入房间”。'
          : '与好友在同一 Wi-Fi 或已配对蓝牙下对弈。';
      case 'hostConfig':
        return '选择玩法与你的执子，然后创建房间等待对方。';
      case 'hostWait':
        return '同一 Wi-Fi 的玩家可自动搜到本房间；蓝牙需先在系统里配对。';
      case 'joinLan':
        return '选择同一 Wi-Fi 下的房间，或手动输入房主屏幕上的地址。';
      case 'joinBt':
        return '选择一台已配对的设备发起连接。';
      default:
        return '';
    }
  }

  private buildLayout(): void {
    render(this.mvvm, () => {
      Column(
        {
          width: 'fill',
          height: 'fill',
          gap: 8,
          alignItems: 'center',
          padding: { left: 20, right: 20, top: 34, bottom: 22 },
        },
        () => {
          Row({ width: 'fill', alignItems: 'center', gap: 8 }, () => {
            Text('联机对战', {
              size: 34,
              name: 'lobbyTitle',
              style: { fontFamily: TITLE_STACK },
            });
            Spacer({ flex: true });
            Text(
              () =>
                this.link.value === 'bluetooth'
                  ? '蓝牙'
                  : this.link.value === 'lan'
                    ? '局域网'
                    : '选择方式',
              { size: 'xs', tone: 'muted', name: 'lobbyLinkLabel' },
            );
          });
          Text(() => this.stageHintText(), {
            size: 'xs',
            tone: 'muted',
            align: 'center',
            width: 'fill',
            wrap: true,
            name: 'lobbyStageHint',
          });

          Panel(
            {
              variant: 'surface',
              radius: 12,
              padding: 12,
              width: 'fill',
              height: 'fill',
              name: 'lobbyPanel',
            },
            () => {
              Scroll(
                { direction: 'vertical', width: 'fill', height: 'fill', name: 'lobbyScroll' },
                () => {
                  Column({ width: 'fill', gap: 12 }, () => {
                    this.buildChoose();
                    this.buildHostConfig();
                    this.buildHostWait();
                    this.buildJoinLan();
                    this.buildJoinBt();
                  });
                },
              );
            },
          );

          Text(() => this.status.value, {
            size: 'xs',
            tone: 'muted',
            align: 'center',
            width: 'fill',
            maxLines: 2,
            ellipsis: true,
            visible: () => this.status.value.length > 0,
            name: 'lobbyStatus',
          });
          Text(() => this.error.value, {
            size: 'sm',
            tone: 'danger',
            align: 'center',
            width: 'fill',
            wrap: true,
            maxLines: 4,
            visible: () => this.error.value.length > 0,
            name: 'lobbyError',
          });

          Row({ width: 'fill', gap: 8, alignItems: 'center' }, () => {
            Button('返回', {
              variant: 'secondary',
              size: 'md',
              width: 96,
              name: 'lobbyFooterBack',
              onClick: this.tap(() => this.handleBack()),
            });
            Spacer({ flex: true });
            Text(`揭棋联机 · v${APP_VERSION}`, {
              size: 'xs',
              tone: 'muted',
              name: 'lobbyFooterNote',
            });
          });
        },
      );
    });
  }

  private buildChoose(): void {
    Column(
      { width: 'fill', gap: 10, visible: () => this.step.value === 'choose', name: 'lobbyChoose' },
      () => {
        Button('局域网对战', {
          variant: () => (this.link.value === 'lan' ? 'primary' : 'secondary'),
          size: 'lg',
          width: 'fill',
          name: 'lobbyLan',
          label: '局域网对战：同一 Wi-Fi 内的两台手机',
          disabled: () => !this.lanSupported.value || this.busy.value,
          onClick: this.tap(() => this.chooseLink('lan')),
        });
        Text(
          () =>
            this.lanSupported.value
              ? '同一 Wi-Fi 内的两台手机，可自动搜索房间或手动输入 IP。'
              : '当前版本不支持局域网联机（请在 Android 版中使用）。',
          { size: 'xs', tone: 'muted', wrap: true },
        );
        Button('蓝牙对战', {
          variant: () => (this.link.value === 'bluetooth' ? 'primary' : 'secondary'),
          size: 'lg',
          width: 'fill',
          name: 'lobbyBluetooth',
          label: '蓝牙对战：两台已配对的手机',
          disabled: () => !this.btSupported.value || this.busy.value,
          onClick: this.tap(() => this.chooseLink('bluetooth')),
        });
        Text(
          () =>
            this.btSupported.value
              ? '两台手机需先在系统蓝牙中配对；无需连接 Wi-Fi。'
              : '当前版本不支持蓝牙联机（请在 Android 版中使用，模拟器通常无蓝牙）。',
          { size: 'xs', tone: 'muted', wrap: true },
        );

        Column(
          { width: 'fill', gap: 8, visible: () => this.link.value !== null },
          () => {
            Button('创建房间', {
              variant: 'primary',
              size: 'lg',
              width: 'fill',
              name: 'lobbyHost',
              disabled: () => this.busy.value,
              onClick: this.tap(() => this.goHost()),
            });
            Button('加入房间', {
              variant: 'secondary',
              size: 'lg',
              width: 'fill',
              name: 'lobbyJoin',
              disabled: () => this.busy.value,
              onClick: this.tap(() => this.goJoin()),
            });
          },
        );

        Panel(
          {
            variant: 'surfaceAlt',
            radius: 10,
            padding: 10,
            width: 'fill',
            gap: 4,
            name: 'lobbyHowTo',
          },
          () => {
            Text('怎么联机', { size: 'xs', tone: 'warning' });
            Text(
              '① 房主选“创建房间”，确定玩法与执子。\n' +
                '② 对方在同一 Wi-Fi 下选“加入房间”，自动搜到房间后点一下即可；也可以手动输入房主屏幕上的 IP:端口。\n' +
                '③ 房主接受后开局；终局后可以“再来一局”，双方自动交换执色。\n' +
                '蓝牙：先在系统蓝牙里配对两台手机，再由房主创建房间、对方在“已配对设备”里选择本机。',
              { size: 'xs', tone: 'muted', wrap: true },
            );
          },
        );
      },
    );
  }

  private buildHostConfig(): void {
    Column(
      {
        width: 'fill',
        gap: 10,
        visible: () => this.step.value === 'hostConfig',
        name: 'lobbyHostConfig',
      },
      () => {
        Text('选择玩法', { size: 'xs', tone: 'warning' });
        Row({ width: 'fill', gap: 6, alignItems: 'center' }, () => {
          for (const m of MODE_ORDER) {
            Button(() => `${MODE_NAME[m]}${this.mode.value === m ? ' ✓' : ''}`, {
              variant: () => (this.mode.value === m ? 'primary' : 'secondary'),
              size: 'sm',
              grow: 1,
              name: `lobbyMode_${m}`,
              label: `${MODE_NAME[m]}玩法`,
              onClick: this.tap(() => {
                this.mode.value = m;
                saveMode(m);
              }),
            });
          }
        });
        Text('你的执子', { size: 'xs', tone: 'warning' });
        Row({ width: 'fill', gap: 6, alignItems: 'center' }, () => {
          for (const choice of SEAT_CHOICES) {
            Button(choice.label, {
              variant: () => (this.seat.value === choice.value ? 'primary' : 'secondary'),
              size: 'sm',
              grow: 1,
              name: `lobbySeat_${choice.value}`,
              onClick: this.tap(() => {
                this.seat.value = choice.value;
              }),
            });
          }
        });

        Column(
          {
            width: 'fill',
            gap: 6,
            visible: () => this.link.value === 'bluetooth',
            name: 'lobbyHostBtGates',
          },
          () => {
            Text(() => this.btGateText(), { size: 'xs', tone: 'muted', wrap: true });
            Row({ width: 'fill', gap: 6 }, () => {
              Button('允许使用蓝牙', {
                visible: () => this.btPermission.value !== 'granted',
                variant: 'secondary',
                size: 'sm',
                grow: 1,
                name: 'lobbyBtPerm',
                onClick: this.tap(() => void this.requestBtPermissions()),
              });
              Button('开启蓝牙', {
                visible: () =>
                  this.btPermission.value === 'granted' && !this.btEnabled.value,
                variant: 'secondary',
                size: 'sm',
                grow: 1,
                name: 'lobbyBtEnable',
                onClick: this.tap(() => void this.requestBtEnable()),
              });
            });
          },
        );

        Button('创建并等待', {
          variant: 'primary',
          size: 'lg',
          width: 'fill',
          name: 'lobbyCreate',
          disabled: () =>
            this.busy.value || (this.link.value === 'bluetooth' && this.btBlocked()),
          onClick: this.tap(() => void this.createHost()),
        });
        Button('返回', {
          variant: 'secondary',
          size: 'md',
          width: 'fill',
          name: 'lobbyConfigBack',
          onClick: this.tap(() => this.backToChoose()),
        });
      },
    );
  }

  private buildHostWait(): void {
    Column(
      {
        width: 'fill',
        gap: 10,
        visible: () => this.step.value === 'hostWait',
        name: 'lobbyHostWait',
      },
      () => {
        Text(
          () => (this.link.value === 'bluetooth' ? '等待对方通过蓝牙加入…' : '等待对方加入…'),
          { size: 'md', name: 'lobbyWaitTitle' },
        );

        Column(
          {
            width: 'fill',
            gap: 4,
            visible: () => this.link.value === 'lan',
            name: 'lobbyLanWait',
          },
          () => {
            Text('同一 Wi-Fi 下的玩家在“加入房间”里会看到本房间，也可以手动输入下面的地址：', {
              size: 'xs',
              tone: 'muted',
              wrap: true,
            });
            List(
              {
                items: () => this.hostEndpoints.value,
                key: (endpoint) => endpoint,
                width: 'fill',
                name: 'lobbyEndpoints',
                container: { gap: 2 },
                empty: () => Text('正在获取本机地址…', { size: 'xs', tone: 'muted' }),
              },
              (endpoint, index) => {
                Text(endpoint, {
                  size: 'lg',
                  name: `lobbyEndpoint${index}`,
                  align: 'center',
                });
              },
            );
          },
        );

        Column(
          {
            width: 'fill',
            gap: 6,
            visible: () => this.link.value === 'bluetooth',
            name: 'lobbyBtWait',
          },
          () => {
            Text(() => this.btGateText(), { size: 'xs', tone: 'muted', wrap: true });
            Row({ width: 'fill', gap: 6 }, () => {
              Button('允许使用蓝牙', {
                visible: () => this.btPermission.value !== 'granted',
                variant: 'secondary',
                size: 'sm',
                grow: 1,
                name: 'lobbyBtPerm2',
                onClick: this.tap(() => void this.requestBtPermissions()),
              });
              Button('开启蓝牙', {
                visible: () =>
                  this.btPermission.value === 'granted' && !this.btEnabled.value,
                variant: 'secondary',
                size: 'sm',
                grow: 1,
                name: 'lobbyBtEnable2',
                onClick: this.tap(() => void this.requestBtEnable()),
              });
              Button(
                () =>
                  this.discoverableLeft.value > 0
                    ? `可被发现（${this.discoverableLeft.value} 秒）`
                    : '允许本机被发现',
                {
                  visible: () =>
                    this.btPermission.value === 'granted' && this.btEnabled.value,
                  variant: 'secondary',
                  size: 'sm',
                  grow: 1,
                  name: 'lobbyBtDiscoverable',
                  onClick: this.tap(() => void this.requestBtDiscoverable()),
                },
              );
            });
            Text('请让对方在“加入房间 → 蓝牙”的已配对设备列表中选择本机。', {
              size: 'xs',
              tone: 'muted',
              wrap: true,
            });
          },
        );

        Panel(
          {
            variant: 'surfaceAlt',
            radius: 10,
            padding: 10,
            width: 'fill',
            gap: 8,
            visible: () => this.joinRequest.value !== null,
            name: 'lobbyJoinRequest',
          },
          () => {
            Text('有玩家请求加入', { size: 'md', name: 'lobbyJoinRequestTitle' });
            Text(
              () =>
                this.joinRequest.value
                  ? `客户端版本 ${this.joinRequest.value.appVersion} · 接受后立即开局`
                  : '',
              { size: 'xs', tone: 'muted' },
            );
            Row({ width: 'fill', gap: 8 }, () => {
              Button('拒绝', {
                variant: 'ghost',
                size: 'md',
                grow: 1,
                name: 'lobbyHostDecline',
                onClick: this.tap(() => this.declineJoin()),
              });
              Button('接受', {
                variant: 'primary',
                size: 'md',
                grow: 1,
                name: 'lobbyHostAccept',
                onClick: this.tap(() => this.acceptJoin()),
              });
            });
          },
        );

        Button('取消房间', {
          variant: 'secondary',
          size: 'md',
          width: 'fill',
          name: 'lobbyCancelHost',
          onClick: this.tap(() => this.cancelHost()),
        });
      },
    );
  }

  private buildJoinLan(): void {
    Column(
      {
        width: 'fill',
        gap: 10,
        visible: () => this.step.value === 'joinLan',
        name: 'lobbyJoinLan',
      },
      () => {
        Text('加入局域网房间', { size: 'md' });
        Row({ width: 'fill', gap: 8, alignItems: 'center' }, () => {
          Text(
            () =>
              this.scanning.value
                ? '正在搜索同一 Wi-Fi 下的房间…'
                : this.rooms.value.length > 0
                  ? `找到 ${this.rooms.value.length} 个房间，点一下即可加入`
                  : '暂未找到房间，可刷新或手动输入地址',
            { size: 'xs', tone: 'muted', grow: 1, wrap: true, name: 'lobbyScanLabel' },
          );
          Button('刷新', {
            variant: 'secondary',
            size: 'sm',
            width: 76,
            name: 'lobbyRefresh',
            disabled: () => this.scanning.value || this.busy.value,
            onClick: this.tap(() => void this.scanRooms()),
          });
        });

        List(
          {
            items: () => this.rooms.value,
            key: (room) => `${room.host}:${room.port}`,
            width: 'fill',
            name: 'lobbyRooms',
            container: { gap: 6 },
            empty: () => Text('暂时没有搜到房间', { size: 'xs', tone: 'muted' }),
          },
          (room, index) => {
            Button(`${room.name} · ${MODE_NAME[room.mode]}`, {
              variant: 'secondary',
              size: 'md',
              width: 'fill',
              name: `lobbyRoom${index}`,
              label: `加入房间 ${room.name}`,
              disabled: () => this.busy.value,
              onClick: this.tap(() => void this.connectLanRoom(room.host, room.port)),
            });
          },
        );

        Divider({});
        Text('或手动输入房主屏幕上显示的地址', { size: 'xs', tone: 'muted' });
        Row({ width: 'fill', gap: 8, alignItems: 'center' }, () => {
          TextField({
            value: this.manualIp,
            placeholder: '192.168.1.20:44721',
            name: 'lobbyManualIp',
            label: '房主 IP 和端口',
            maxLength: 64,
            grow: 1,
            onSubmit: () => void this.connectManual(),
          });
          Button('连接', {
            variant: 'primary',
            size: 'md',
            width: 84,
            name: 'lobbyConnect',
            disabled: () => this.busy.value,
            onClick: this.tap(() => void this.connectManual()),
          });
        });
        Button('返回', {
          variant: 'secondary',
          size: 'md',
          width: 'fill',
          name: 'lobbyJoinBack',
          onClick: this.tap(() => this.backToChoose()),
        });
      },
    );
  }

  private buildJoinBt(): void {
    Column(
      {
        width: 'fill',
        gap: 10,
        visible: () => this.step.value === 'joinBt',
        name: 'lobbyJoinBt',
      },
      () => {
        Text('加入蓝牙房间', { size: 'md' });
        Text(() => this.btGateText(), { size: 'xs', tone: 'muted', wrap: true });
        Row({ width: 'fill', gap: 6 }, () => {
          Button('允许使用蓝牙', {
            visible: () => this.btPermission.value !== 'granted',
            variant: 'secondary',
            size: 'sm',
            grow: 1,
            name: 'lobbyBtPerm3',
            onClick: this.tap(() => void this.requestBtPermissions()),
          });
          Button('开启蓝牙', {
            visible: () =>
              this.btPermission.value === 'granted' && !this.btEnabled.value,
            variant: 'secondary',
            size: 'sm',
            grow: 1,
            name: 'lobbyBtEnable3',
            onClick: this.tap(() => void this.requestBtEnable()),
          });
          Button('刷新设备', {
            visible: () =>
              this.btPermission.value === 'granted' && this.btEnabled.value,
            variant: 'secondary',
            size: 'sm',
            grow: 1,
            name: 'lobbyRefreshDevices',
            onClick: this.tap(() => void this.refreshBtStatus()),
          });
        });

        List(
          {
            items: () => this.devices.value,
            key: (device) => device.address,
            width: 'fill',
            name: 'lobbyDevices',
            container: { gap: 6 },
            empty: () =>
              Text(
                () =>
                  this.btEnabled.value && this.btPermission.value === 'granted'
                    ? '暂无已配对设备，请先在系统蓝牙设置中配对'
                    : '完成上面的蓝牙准备步骤后即可选择已配对设备',
                { size: 'xs', tone: 'muted', wrap: true },
              ),
          },
          (device, index) => {
            Button(`${device.name} · ${device.address}`, {
              variant: 'secondary',
              size: 'md',
              width: 'fill',
              name: `lobbyDevice${index}`,
              label: `连接蓝牙设备 ${device.name}`,
              disabled: () => this.busy.value,
              onClick: this.tap(() => void this.connectBluetooth(device.address)),
            });
          },
        );

        Button('打开系统蓝牙设置', {
          variant: 'ghost',
          size: 'sm',
          width: 'fill',
          name: 'lobbyBtSettings',
          onClick: this.tap(() => this.api?.btOpenSettings?.()),
        });
        Button('返回', {
          variant: 'secondary',
          size: 'md',
          width: 'fill',
          name: 'lobbyJoinBtBack',
          onClick: this.tap(() => this.backToChoose()),
        });
      },
    );
  }
}
