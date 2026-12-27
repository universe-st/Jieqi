# 揭棋 · JieQi

> 用 **Phaser 4 + phaser-mvvm** 写的**揭棋**（中国象棋变种）人机对战游戏。竖屏手机画面、
> 中国古风，通过 **Cordova** 打包成签名的 Android APK。

![对局](docs/screenshot.png)

| 开始与选择玩法 | 结算面板 |
| --- | --- |
| ![开始界面](docs/screenshot-start.png) | ![结算面板](docs/screenshot-result.png) |

| 复盘回放 · 红方视角 | 复盘回放 · 黑方视角 | 复盘回放 · 全视角 |
| --- | --- | --- |
| ![红方视角](docs/screenshot-replay-red.png) | ![黑方视角](docs/screenshot-replay-black.png) | ![全视角](docs/screenshot-replay-full.png) |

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

## 快速开始

```bash
pnpm install --frozen-lockfile
pnpm dev                          # http://127.0.0.1:5180
pnpm test                         # 185 项规则 / AI / 统计 / 托盘 / 复盘回放单测
pnpm test:ui                      # 系统 Chrome 驱动，4 个视口的真实交互冒烟
pnpm selfplay -- --difficulty hard --opponent normal --games 2 --plies 140 --seed 1001
./build-android-release.sh        # 签名 release APK（见「Android 打包」）
```

## 特性

- **三套完整玩法**：标准揭棋（R1–R13）、**混斗**（M1–M5）、**迷雾**（V1–V3、F1、F4–F6，含一骑讨）；
  禁止循环追棋、困毙判负、空步判和与吃子 / 送将提示全部在规则层可测
- **信息集 AI 1.8**：阶段化评估（子力位置、王安全、车炮机动、兵形、协同与悬子、暗子错配）+ PVS /
  迭代加深 / 静态搜索 / 将军延伸 + **两阶段 PIMC 精确细化**；简单 / 普通 / 困难三档，固定种子可复现
- **完整产品闭环**：首次「三步上手」引导、开始页直接选玩法、本地战绩与连胜、终局结算面板、
  终局翻开 + **逐步复盘回放**、再来一局、提示箭头、思考进度条、棋谱按回合高亮
- **复盘回放 1.9**：结算面板 →「复盘回放」进入专属回放工作区；从开局到终局逐步回放，
  `开局 / 上一步 / 播放·暂停·重播 / 下一步 / 终局`（850ms 一步，终局自动停，终局播放自动从开局重播）；
  **红方 / 黑方 / 全视角** 三视角：红/黑按该方当时所见（迷雾按该方视野，暗子保持暗面，未见落子不进棋谱、
  不画上一步标记），全视角揭开全部暗子并显示全量棋谱；棋谱随当前步高亮并自动滚动
- **手机原生体验**：触感反馈开关（`navigator.vibrate` + `VIBRATE` 权限）、Android 返回键分层处理、
  前后台切换自动暂停 / 恢复音乐与计时
- **可感知的古风质感**：纯代码烘焙的漆木 / 水墨 UI、木纹棋盘、象牙棋子与宝相花暗子，发牌 / 抬起 /
  落子弹跳 / 翻子 / 吃子 / 终局花瓣动效；BGM 淡入淡出与暂停恢复、14 个音效、重绘的启动图标
- **工程门禁**：185 项单测、4 视口浏览器冒烟、GitHub Actions CI、APK badging / 签名 / 包内版本校验脚本、
  `selfplay` 基准 CLI

## 技术栈

Phaser 4 · TypeScript · phaser-mvvm · Vite · Vitest · playwright-core · Cordova (Android)

```
src/core      规则引擎（零 Phaser、零 DOM，纯 Node 可单测）
src/ai        PIMC 评估与搜索
src/ui        程序化贴图 · 棋子/棋盘视图 · 动画库 · 主题
src/audio     AudioDirector（交叉淡化 / 暂停恢复 / 14 音效）· haptics
src/platform  Cordova 返回键 / 生命周期桥接
src/vm        ViewModel · 偏好 · 本地战绩 · 托盘与引导规则
src/scenes    Boot → Start → Draw（定先后）→ Game
src/debug     验收后门 window.__JIEQI__
```

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `pnpm run typecheck` | TypeScript 严格类型检查 |
| `pnpm test` | 185 项单测（`test/_scratch/**` 已从默认测试排除） |
| `pnpm test:ui` | 4 视口真实 Chrome 冒烟（可加 `-- --quick` 只跑桌面；截图默认在 `/tmp/jieqi-ui-smoke`） |
| `pnpm selfplay -- --difficulty hard --opponent normal --games 2 --plies 140 --seed 1001` | 双档自对弈 / 耗时与节点基准 |
| `pnpm run build` | Vite 生产构建到 `dist/` |
| `pnpm verify:apk -- release/jieqi-1.9.0-release.apk --expect-version 1.9.0 --expect-code 29` | 校验 APK badging、签名与包内版本 |

## Android 打包

```bash
./build-android-release.sh            # 签名 release APK（含 Web 构建）
./build-android-release.sh --skip-web # 复用已有 dist/
./build-android-release.sh --debug    # 未签名 debug APK
```

> **versionCode 跟着 package.json 走**：当前由 `"androidVersionCode": 29` 决定；每次发布同时提升
> `version` 与 `androidVersionCode`。重打旧版时用 `JIEQI_VERSION_NAME=1.7.1 JIEQI_VERSION_CODE=27 ./build-android-release.sh --skip-web`。
> 构建脚本以 `pnpm install --frozen-lockfile` 安装依赖，不会在出包途中改写锁文件。
>
> ⚠️ **密钥库与口令是提交进仓库的**（一条命令出包，适合演示）；正式上架请自行生成密钥库、
> 移出版本控制，改用环境变量传凭据（`JIEQI_KEYSTORE` 等）。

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
- PIMC 为不完全信息下的近似策略：高方差暗子局面与时限波动已在 `docs/DESIGN.md` 与 1.8 验收记录中说明。

## 许可

MIT（见 [LICENSE](LICENSE)）。`vendor/phaser-mvvm/` 是 [phaser-mvvm](https://github.com/universe-st/phaser-mvvm)
（MIT, © universe-st）的源码副本，许可证一并带上。`phaser` 作为 peer dependency 从 npm 引入（MIT）。
