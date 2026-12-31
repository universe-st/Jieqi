# 揭棋 · JieQi

> 用 **Phaser 4 + phaser-mvvm** 写的**揭棋**（中国象棋变种）游戏：人机对战，以及**同一 Wi-Fi / 蓝牙的
> 两台手机面对面联机**。竖屏手机画面、中国古风，通过 **Cordova** 打包成签名的 Android APK。

![对局](docs/screenshot.png)

| 开始与选择玩法 | 结算面板 |
| --- | --- |
| ![开始界面](docs/screenshot-start.png) | ![结算面板](docs/screenshot-result.png) |

| 复盘回放 · 红方视角 | 复盘回放 · 黑方视角 | 复盘回放 · 全视角 |
| --- | --- | --- |
| ![红方视角](docs/screenshot-replay-red.png) | ![黑方视角](docs/screenshot-replay-black.png) | ![全视角](docs/screenshot-replay-full.png) |

| 联机大厅（1.10） | 加入局域网房间 | 联机结算 · 终局校验通过 |
| --- | --- | --- |
| ![联机大厅](docs/screenshot-online-lobby.png) | ![加入房间](docs/screenshot-online-rooms.png) | ![联机结算](docs/screenshot-online-result.png) |

| 复盘回放 · 迷雾红方视角（此手不可见） | 复盘回放 · 迷雾全视角（同一手） |
| --- | --- |
| ![迷雾红方视角](docs/screenshot-replay-fog-red.png) | ![迷雾全视角](docs/screenshot-replay-fog-full.png) |

揭棋的趣味在于**你连自己的子是什么都不知道**：开局除将帅外全部背面朝上随机摆放，走到哪一步
才知道翻出来的是什么。所以这里的 AI 不是普通的象棋 AI —— 它必须在一个**信息集**上做决策。

三种玩法，开局时任选：

- **标准玩法** —— 双方各执十五枚暗子，翻开的永远是自己人，暗子只知道格位、不知道身份；
- **混斗玩法** —— 红黑 30 枚棋子混洗成一池、逐格背面朝上。**己方半场的暗子暂时归你**（可以走、可以吃），
  但翻开若是敌方棋子，**该子当场易主**：它停在落点上，从那一刻起由对方使用；
- **迷雾玩法** —— 只看得到己方棋子视野内的格子，雾里的落子与吃子不留痕迹；只有吃掉对方将帅才能获胜，
  将帅在可见直线上照面可发起「一骑讨」。

**联机对战（1.10）**：两台 Android 手机在同一 Wi-Fi（自动搜索房间，或手动输入房主屏幕上的 `IP:端口`）
或已配对的蓝牙设备上对弈；支持标准 / 混斗 / 迷雾三种玩法，房主选择玩法与执子，终局后可「再来一局」并自动
交换执色。对局中不提供悔棋、提示、和棋与观战，联机战绩不计入本地人机纪录。

## 快速开始

```bash
pnpm install --frozen-lockfile
pnpm dev                          # http://127.0.0.1:5180
pnpm test                         # 230 项规则 / AI / 统计 / 托盘 / 复盘回放 / 联机协议单测
pnpm test:ui                      # 系统 Chrome 驱动，4 个视口的真实交互冒烟
pnpm test:ui:online               # 双页面联机冒烟（开发模式 BroadcastChannel 传输）
pnpm selfplay -- --difficulty hard --opponent normal --games 2 --plies 140 --seed 1001
./build-android-release.sh        # 签名 release APK（见「Android 打包」）
```

## 特性

- **三套完整玩法**：标准揭棋（R1–R13）、**混斗**（M1–M5）、**迷雾**（V1–V3、F1、F4–F6，含一骑讨）；
  禁止循环追棋、困毙判负、空步判和与吃子 / 送将提示全部在规则层可测
- **AI 1.11**：**标准玩法**接入开源 **PikaJieQi**（Pikafish 揭棋分支）的 WebAssembly 引擎，在 Web Worker
  里按「当前行棋方已知的信息池」构造 FEN 再搜索（看不到任何暗子真身）；简单 / 普通 / 困难三档分别
  对应 深度 2 / 0.4 秒 / 1.2 秒搜索。**混斗 / 迷雾**继续使用自研信息集 AI（阶段化评估 + PVS / 迭代加深 /
  静态搜索 / 将军延伸 + 两阶段 PIMC 精确细化）。标准玩法在 WASM 无法启动时自动回退到 PIMC。
  来源与许可见 [public/pikajieqi/NOTICE.txt](public/pikajieqi/NOTICE.txt)。
- **完整产品闭环**：首次「三步上手」引导、开始页直接选玩法、本地战绩与连胜、终局结算面板、
  终局翻开 + **逐步复盘回放**、再来一局、提示箭头、思考进度条、棋谱按回合高亮
- **复盘回放 1.9**：结算面板 →「复盘回放」进入专属回放工作区；从开局到终局逐步回放，
  `开局 / 上一步 / 播放·暂停·重播 / 下一步 / 终局`（850ms 一步，终局自动停，终局播放自动从开局重播）；
  **红方 / 黑方 / 全视角** 三视角：红/黑按该方当时所见（迷雾按该方视野，暗子保持暗面，未见落子不进棋谱、
  不画上一步标记），全视角揭开全部暗子并显示全量棋谱；棋谱随当前步高亮并自动滚动
- **局域网 / 蓝牙联机对战 1.10**：房主权威 + 客机影子棋局；发牌脱敏（暗子身份不上网，混斗连颜色都不上），
  吃暗子只有吃子方收到真值；客机每一步本地重算并与房主公开结果比对，不一致自动向房主重新同步；
  终局由房主公开 nonce，客机用开局 commit + 双方 nonce 重建种子、从发牌快照重放全谱并核对终局 Zobrist 键
  （commit-reveal，防房主终局改谱）。原生传输是自带的 Cordova 插件 `cordova-plugins/jieqi-link`
  （TCP 44721 + UDP 44722 发现 + 蓝牙经典 RFCOMM，仅连接已配对设备；Android 12+ 只申请
  `BLUETOOTH_CONNECT` / `BLUETOOTH_ADVERTISE`，不申请定位 / 扫描权限）
- **手机原生体验**：触感反馈开关（`navigator.vibrate` + `VIBRATE` 权限）、Android 返回键分层处理、
  前后台切换自动暂停 / 恢复音乐与计时
- **可感知的古风质感**：纯代码烘焙的漆木 / 水墨 UI、木纹棋盘、象牙棋子与宝相花暗子，发牌 / 抬起 /
  落子弹跳 / 翻子 / 吃子 / 终局花瓣动效；BGM 淡入淡出与暂停恢复、14 个音效、重绘的启动图标
- **工程门禁**：224 项单测（其中 39 项联机相关：协议 / 封存 / 脱敏 / 影子引擎 / 双端会话 / 发现解析 / 版本与插件一致性 / 联机文案）、4 视口浏览器冒烟、
  双页面联机冒烟、GitHub Actions CI、APK badging / 签名 / 权限 / 包内版本校验脚本、`selfplay` 基准 CLI

## 技术栈

Phaser 4 · TypeScript · phaser-mvvm · Vite · Vitest · playwright-core · Cordova (Android)

```
src/core      规则引擎（零 Phaser、零 DOM，纯 Node 可单测）
src/ai        PIMC 评估与搜索
src/ui        程序化贴图 · 棋子/棋盘视图 · 动画库 · 主题
src/audio     AudioDirector（交叉淡化 / 暂停恢复 / 14 音效）· haptics
src/net      联机纯逻辑：协议 / 封存校验 / 脱敏 / 影子棋局 / 发现 / 房主与客机会话
src/platform  Cordova 返回键 / 生命周期桥接 · 联机传输适配（原生插件 / 开发模式 BroadcastChannel）
src/vm        ViewModel · 偏好 · 本地战绩 · 托盘与引导规则
src/scenes    Boot → Start → OnlineLobby（联机大厅）→ Draw（定先后）→ Game
src/debug     验收后门 window.__JIEQI__
cordova-plugins/jieqi-link   本地 Cordova 插件：TCP/UDP + 蓝牙 RFCOMM（Java）
```

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `pnpm run typecheck` | TypeScript 严格类型检查 |
| `pnpm test` | 224 项单测（`test/_scratch/**` 已从默认测试排除） |
| `pnpm test:ui` | 4 视口真实 Chrome 冒烟（可加 `-- --quick` 只跑桌面；截图默认在 `/tmp/jieqi-ui-smoke`） |
| `pnpm test:ui:online` | 双页面联机冒烟：大厅建房 / 发现 / 接受、走子、认输、终局校验、再来一局换色、中途退出（截图默认在 `/tmp/jieqi-online-smoke`；`UI_URL=…` 可复用已启动的 dev server） |
| `pnpm selfplay -- --difficulty hard --opponent normal --games 2 --plies 140 --seed 1001` | 双档自对弈 / 耗时与节点基准 |
| `pnpm run build` | Vite 生产构建到 `dist/` |
| `./scripts/verify-release.sh release/jieqi-1.10.2-release.apk --expect-version 1.10.2 --expect-code 32` | 校验 APK badging、权限、原生联机插件、签名与包内版本 |

## Android 打包

```bash
./build-android-release.sh            # 签名 release APK（含 Web 构建）
./build-android-release.sh --skip-web # 复用已有 dist/
./build-android-release.sh --debug    # 未签名 debug APK
```

> **versionCode 跟着 package.json 走**：当前由 `"androidVersionCode": 32` 决定；每次发布同时提升
> `version` 与 `androidVersionCode`。重打旧版时用 `JIEQI_VERSION_NAME=1.7.1 JIEQI_VERSION_CODE=27 ./build-android-release.sh --skip-web`。
> 构建脚本以 `pnpm install --frozen-lockfile` 安装依赖，不会在出包途中改写锁文件。
>
> **联机插件**：`cordova-plugins/jieqi-link` 是仓库内的本地 Cordova 插件，构建脚本每次都会重新安装它
> （`cordova/plugins`、`cordova/platforms` 照例是生成物，不入库），并把 TCP/UDP/蓝牙所需权限合并进 manifest。
> 只连接系统蓝牙里**已配对**的设备，不做 BLE 扫描；模拟器通常没有蓝牙适配器，联机功能请以真机为准。
>
> 🔐 **签名密钥和口令不在仓库里**：默认保存在 `~/.config/jieqi-signing/`
> （`jieqi-release.keystore` + 权限 600 的 `keystore.env`），首次构建会自动生成随机强密码。
> 也可用 `JIEQI_KEYSTORE` / `JIEQI_KEYSTORE_PASSWORD` / `JIEQI_SIGNING_DIR` 覆盖。请勿提交 keystore
> 或口令；2026-12-29 已轮换密钥，旧版 APK 与新签名不兼容，升级需卸载重装。

## 文档

- [docs/PRODUCT_1.8_PLAN.md](docs/PRODUCT_1.8_PLAN.md) — 1.8 产品化计划、工作流拆分与验收记录
- [docs/DESIGN.md](docs/DESIGN.md) — 规则基线（含与 Pikafish 揭棋分支的交叉印证）、AI 设计、架构、美术与边界
- [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) — 每版验收记录（命令、读数、修掉的缺陷）
- [CHANGELOG.md](CHANGELOG.md) — 版本历史

## 已知边界（简）

- **背景音乐与音效的授权无法在本仓库内核实**，对外发布前请自行确认素材的使用许可
  （来源见 `scripts/build-audio.sh`）。
- **Android 已在 API 36 模拟器上完成安装 / 启动 / 渲染与权限检查**（见 1.8 验收记录）；尚未覆盖所有厂商
  真机与低端机型的帧率 / 触感差异，困难档在低端机可能少完成几个采样世界。
- 标准玩法使用 PikaJieQi（GPL-3.0-or-later）WASM 引擎，混斗 / 迷雾仍用 PIMC；PIMC 为不完全信息下的
  近似策略：高方差暗子局面与时限波动已在 `docs/DESIGN.md` 与 1.8 验收记录中说明。
- **联机对战只覆盖 Android 真机 / 局域网与已配对蓝牙**：Web 生产构建没有任何联机传输（仅 Vite 开发模式
  提供 BroadcastChannel 供双页自测）；不支持局中重连、观战、聊天、和棋、悔棋与提示。
- **联机信任边界**：房主是行棋与终局结果的唯一权威，客机在局中防不住房主故意给出错误的公开结果；
  终局 commit-reveal 只能证明「房主没有在终局改谱 / 换种子」。迷雾模式沿用单机同款信任边界（引擎侧
  持真值，显示层按可见性过滤），因此不把迷雾模式当作防作弊的对局环境。

## 许可

本项目（含 Web / Android 整包）以 **GPL-3.0-or-later** 许可提供，© 2026 universe-st，
许可证全文见 [LICENSE](LICENSE)。

**第三方组件**：
- `public/pikajieqi/` 与 `vendor/pikajieqi/` 包含 **PikaJieQi**（Pikafish `jieqi_old` 分支 + brianhliou 的
  WASM 补丁 + 本项目单线程适配），同为 **GPL-3.0-or-later**（见
  [public/pikajieqi/COPYING.txt](public/pikajieqi/COPYING.txt) 与 [NOTICE.txt](public/pikajieqi/NOTICE.txt)）；
  对应完整源码就在本仓库 `vendor/pikajieqi/src/` 与 `scripts/build-pikajieqi-wasm.sh`。
- `vendor/phaser-mvvm/` 是 [phaser-mvvm](https://github.com/universe-st/phaser-mvvm)（MIT, © universe-st）
  的源码副本，许可证一并带上；`phaser` 作为 peer dependency 从 npm 引入（MIT）。
