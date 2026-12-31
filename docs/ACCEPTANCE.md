# 验收记录

本文件记录**实际跑过**的东西与读数，不是计划。命令、读数、结论一一对应。

## 1. 规则引擎

```
pnpm test
```

`test/rules.test.ts` 31 条 + `test/ai.test.ts` 9 条 = **40 条，全绿**。

> 加入开始界面与定先后的那一轮（见 §7）之后：`rules` 32 + `ai` 9 + `tray` 5 + `spin` 10 = **56 条，全绿**。
>
> 加入霞鹜文楷、加载页与终局揭示的那一轮（见 §8）之后：`rules` 32 + `ai` 9 + `tray` 6 + `spin` 10 = **57 条，全绿**。

其中最有分量的一条是 **走法/攻击检测的正交校验**：`isSquareAttacked()` 是一个为了速度写的手工扫描
（四条射线 + 马腿 + 兵的三个来源 + 斜行子），而 `generateMoves()` 是直白的走法生成。测试用前者
无法作弊的口径做 oracle：**在待测格子上放一个敌方棋子，再问"有谁吃得掉它"** ——
这正好给出"能否被吃"的语义（炮需要炮架，车不需要）。两者在 **6 局随机对局的 50 步里、每个格
子、每一方**逐一比对，实测比对次数 **> 5000**，全部一致。

这条校验在本轮开发中抓出了一个真 bug：象的"象眼"在攻击检测里算错了位置（算成 `3×偏移`
而不是中点），导致飞象的攻击范围整体错位。修好后 oracle 立刻转绿。

其他关键用例：

| 规则 | 用例 |
| ---- | ---- |
| R2/R3 摆子 | 32 子、30 暗、将帅明子落在原点、身份多重集守恒 |
| R4 暗子按格位走 | 车位的暗子整条线可走；兵位的暗子只能前进一步（**且用镜像局面做阳性对照**：兵身份的暗子在车位能像车一样滑） |
| R4 不变式 | 每个暗子的 `homeKind` 恒等于它所在格的种类（这正是 Zobrist 不需要哈希 `homeKind` 的原因） |
| R5 走子即翻开 | 翻开后 `hidden=false`，且**该身份从信息池里消失**（池 15 → 14） |
| R7 吃暗子不公开 | `captured.kind === null`，身份仍留在对方池里，永远无法定位 |
| R8 明仕/明相过河 | 明仕出九宫、明相跳河都成立 |
| R9 暗仕/暗相受限 | 暗仕不能出九宫；暗相不能过河 |
| R10 困毙判负 | 手工构造的困毙局面（两个过河兵封住九宫、一个兵挡住将帅照面）判红胜 |
| 白脸将 | 同列无阻挡即非法；被挡住即合法 |
| 牵制 | 被车牵住的马一步都不能走，而**抽掉车后同一个马立刻恢复自由**（阳性对照） |
| 信息池守恒 | 三局随机对局每一步断言 `|池| = 盘上暗子 + 被吃的暗子` |
| 悔棋 | 悔完棋盘、Zobrist 键、信息池、回合、结果全部回滚 |

### 1.1 与 Pikafish 揭棋分支的交叉印证

规则解释最容易出错的地方是"暗子按格位走"这条。本仓库另外对照了**生产级引擎**凤凰（Pikafish）
的 `jieqi` 分支（开源客户端 JieqiBox 用的引擎），四处关键代码与本实现逐条吻合：

| Pikafish | 本仓库 |
| -------- | ------ |
| `DarkPieces("RNBAKABNR"…)`：暗子类型 = 所在格位的类型 | `Piece.homeKind`，由 `START_SQUARES` 在发牌时定下 |
| `type_of(piece_on(from)) == ADVISOR && move_dark(m) && !(Palace & to)`：**暗**仕受九宫限制 | `MovementMode = 'classic'` for hidden advisors |
| `st->captureDark = is_dark(to)`：被吃的暗子只清 DARK 位、不翻面 | `MoveEvent.captured.kind = null` |
| `Zobrist::psq[DARK_PIECE][from]`：暗子按格位哈希 | `homeKind` 恒等于格位类型 → 不进 Zobrist 键 |

这是"规则解释没错"这件事最有力的一条外部证据：一个被广泛使用的引擎独立地做了同样的建模。

## 2. AI

```
pnpm test -- test/ai.test.ts
```

| 判据 | 读数 |
| ---- | ---- |
| 一步杀找得到 | 构造局面下选出唯一杀着，评分 `> MATE - 50`，`apply` 后 `result.kind === 'checkmate'` |
| 白吃车 | 构造局面下吃掉无保护的车 |
| 永不走非法着 | 三局随机游走中每 3 步插入一次 AI 决策，逐个与 `legalMoves()` 对照 |
| 可复现 | 同 seed 的两次决策着法与评分完全一致 |
| 随机性存在但很小 | 12 个 seed 下选出至少 2 种不同着法；且每次选择距离最优不超过 200 厘兵 |
| 自对弈 | 6 局 `easy` 全部跑到终局，无一非法着、无异常 |
| **有智商** | `normal` 对随机走子 **6 胜 0 负 0 和** |

延迟（桌面 Chrome，`vitest` 计时）：

| 难度 | 每步耗时（中位 / 最大） | 节点数 | 世界数 × 深度 |
| ---- | ---------------------- | ------ | ------------- |
| 简单 | 26 ms / 67 ms | 7 k | 6 × 2 |
| 普通 | 341 ms / 762 ms | 92 k | 10 × 3 |
| 困难 | 1622 ms / 1803 ms | 397 k | 12 × 4 |

困难档一秒多不能冻住画面，所以 `chooseMoveAsync()` 在**每个采样世界之间**让出一帧
（PIMC 天然是"若干独立样本求平均"，让出点就在这里）。世界之间互不影响，让出改变了卡顿的粒度，
不改变答案。

## 3. 浏览器验收（Playwright）

两轮：开发服务器（`pnpm dev` → `:5180`）一轮，**构建产物**（`vite preview` → `:4174`）一轮。
第二轮更重要 —— 它跑的就是打进 APK 的那份 bundle。竖屏视口 640×960，画布 480×960。

### 3.1 真实指针走一步

不做任何"绕过 UI"的调用，直接用 `page.mouse` 点画布坐标（坐标由后门 `__JIEQI__.point()` 给出）：

| 步骤 | 读数 |
| ---- | ---- |
| `mouse.move/down/up` 点 `(4,6)` | `state().selection === "4,6"` |
| 再点 `(4,5)` | 着法成立 |
| 等动画结束 | `ply = 2`，`history = ["暗兵五进一", "暗炮二进七"]`，`turn = "red"` |
| 运行时错误 | **0** |

`暗兵五进一` 与 QQ 官方《揭棋开局攻略》推荐的首着写法逐字一致 —— 记谱、暗子按格位命名、
以及"走完才翻开"这条链是通的。

### 3.2 整局

```
await __JIEQI__.autoPlay(25, 'easy')   // 逐段推进，直到终局
```

| 服务 | 难度 | 总步数 | 结果 | 运行时错误 | 耗时 |
| ---- | ---- | ------ | ---- | ---------- | ---- |
| `pnpm dev`（:5180） | 简单 | **58** | `红方被将死` | **0** | 33.7 s |
| `vite preview`（:4174，即 APK 里的那份） | 简单 | **74** | `红方被将死` | **0** | 40.7 s |
| `pnpm dev`（:5180），竖屏 420×880 | **普通** | **96** | `红方被将死` | **0**（控制台 188 条消息、**错误 0**、警告 0） | 49.5 s |

三局都在两个不同的竖屏尺寸（640×960 与 420×880）下跑通：**棋盘、HUD、棋谱在两种尺寸下都没有
重叠或越界**，按钮与文字都完整可读。

开发档终局局面用后门逐子核对过：黑车在 `(8,9)` 沿底线将军，红帅在 `(4,9)` 被自己的相 `(4,8)`
堵住退路，`(3,9)` 也是自己的暗子，`(5,9)` 仍在车的射程内，红方 23 个合法着法全部消失 ——
确实是将死，不是误判。

### 3.3 按钮链路（构建产物上实测）

| 动作 | 读数 |
| ---- | ---- |
| `hint()` | 返回排名着法（`暗车一平二` 43 分 / `暗炮八进七` 3 分），棋盘上高亮最佳着法 |
| `undo()` | `ply` 2 → **0**，棋盘、信息池、棋谱、被吃子托盘一起回滚 |
| 真实点击走子 | `selection === "4,6"` → 落子 → `history[0] === "暗兵五进一"`（与点击前算出的记谱逐字一致） |
| 浏览器控制台 | 198 条消息，**错误 0**（构建产物下框架的开发期日志已静默） |

### 3.4 本轮的缺陷与修复

| # | 现象 | 根因 | 修法 |
| - | ---- | ---- | ---- |
| V1 | `settle()` 报 "timed out" | `settled` 用"零 tween"作判据，而**合法落点的脉动光圈与将军红光本身是无限循环 tween**，粒子也要多活几百毫秒 | `BoardView` 自己数"在飞的棋子动画"（`pending`），`settled = 流程空闲 && 棋子静止`；装饰性 tween 不再参与判定 |
| V2 | 象的攻击范围整体错位 | `isSquareAttacked` 里象眼算成 `攻击者 + 偏移` 而不是中点 | 由 §1 的 oracle 抓出并修好 |
| V3 | 飞将规则污染了"能否被吃"的语义 | 把白脸将当作"将沿列攻击"，于是任意两将之间的空格都被判为"被攻击" | 拆成 `kingsFaceEachOther()` 与 `isSquareAttacked()` 两个独立概念，由 `isKingSafe()` 组合 |
| V4 | 长对局里棋谱列表无限增长 | `List` 未开虚拟化 | `virtualize: true` + `itemExtent` |
| V5 | 「新局」和「认输」看起来一模一样 | 主题里 `primary` 与 `danger` 都是红 | `primary` 改成青玉 |

## 4. 音乐与音效

`scripts/build-audio.sh` 生成 `public/audio/`：背景音乐（m4a → mp3，3:03，44.1 kHz 立体声 128 kbps）
与十一段音效（GameBurp WAV 母版 → mp3）。实测 12 个文件全部落在 `dist/audio/`，共 3.2 MB。

### 4.1 播放链路（Chrome，Playwright）

| 判据 | 读数 |
| ---- | ---- |
| 音频文件解码 | `cache.audio` 里 **12** 个 key |
| 自动播放策略 | 首次真实点击前 `sound.locked = true`；点击后 **`false`**，`AudioContext.state = "running"` |
| 背景音乐 | `bgm` 存在、`isPlaying = true`、`loop = true`、音量跟随设置 |
| 音效触发 | 用真实点击走一步棋，`sound.play` 收到 `["sfx-pick", "sfx-reveal", "sfx-place", "sfx-reveal", "sfx-place"]`（选子 → 红方翻开落子 → 黑方翻开落子） |
| 按钮点击音 | 新局开局后逐个真实点击 HUD 按钮，`hintButton`/`volumeButton`/`difficultyButton`/`resignButton` **各收到 `sfx-click`** |
| 终局音 | 整局 96 步里共出现 `sfx-capture`、`sfx-place`、`sfx-reveal`、`sfx-check`×9、`sfx-lose` —— 玩家被将死，响的是 `lose` 而不是 `win` |
| 控制台 | 37 条消息，**错误 0**（V11 修掉 favicon 404 之后，首次做到零错误） |
| 音效与画面对齐 | `reveal` 在翻转那一帧、`place` 在棋子落地（扬尘）那一帧、`capture` 在冲击波那一帧 —— 由 `BoardView` 的 cue 回调给出，不是在补间排队时 |

### 4.2 音量对话框

顶栏「音量」按钮 → 模态（真实鼠标点击按钮打开）。控件齐全：`volume`、
`volume.scrim`、`volumeTitle`、`musicVolumeSlider`、`sfxVolumeSlider`、`muteToggle`、`volumeClose`。

| 动作 | 音乐增益 | 持久化的值 |
| ---- | -------- | ---------- |
| 刚打开（默认） | 1.000 | `{"music":1,"sfx":1,"muted":false}` |
| 点轨道 25% 处 | **0.250** | `{"music":0.25,…}` |
| 点「静音」 | **0.000** | `{"music":0.25,…,"muted":true}` |
| 再点一次 | **0.250** | `{"muted":false}` |
| 点「关闭」 | 0.250（继续播放） | 不变 |

滑杆映射（修好下面的 V8 之后，逐个位置点轨道）：

| 点击轨道位置 | 0% | 25% | 50% | 75% | 100% |
| ------------ | -- | --- | --- | --- | ---- |
| 读到的值 | **0** | **0.25** | **0.5** | **0.75** | **1** |

### 4.3 本轮修掉的缺陷

| # | 现象 | 根因 | 修法 |
| - | ---- | ---- | ---- |
| **V8** | 音量滑杆点**正中间**读出 **0.75**，点左边缘读出 0.20 | **上游 phaser-mvvm 的缺陷**：`Slider#localXOf` 累加所有**祖先**容器的 `x`，却漏掉控件**自己**的 `x`，所以任何不在父容器 x=0 的滑杆整体偏移。用框架自己的公式复算 190px 宽、x=44 的滑杆：点 128 → 0.20、点 222 → 0.75、点 316 → 1.00，与实测**逐位吻合** | 把 `this.x` 计入偏移。因为是 vendor 源码，修复写进 `scripts/vendor-phaser-mvvm.sh` 的**显式补丁步骤**，上游若改动这段脚本会报错而不是悄悄丢掉修复 |
| V9 | 验收脚本在启动瞬间轮询 `state()` 抛 `Cannot read properties of undefined` | 后门在 `create()` 到发牌之间读 `scene.engine`，那个窗口里 `jieqi` 还没建 | `state()` 先做空值守卫，返回一个"启动中"的骨架（`busy: true`），轮询循环可以继续等 |
| V10 | 音效文件名带尾随空格（`capture .mp3`） | 转换脚本的对齐表格把 `name` 字段也补齐了，`${entry%%\|*}` 取出来带空格 | 每个字段 `xargs` 去空白后再用 |
| V11 | 控制台永久有 1 条 404 | 从来没有 favicon | `index.html` 里加一个内联 SVG data-URI 图标（朱砂圆牌 + 棋字），现在是**0 条错误** |

### 4.4 一次假警报（记下来，免得下次又追一遍）

第一轮按钮音效探测里 `hintButton` 与 `volumeButton` 都是**空的**，看着像"某些按钮不出声"。
实际原因是探测脚本自己的状态没摆对：那一局的棋已经下完，`hintButton`/`undoButton` 被
`canAct`/`canUndo` 关掉了（禁用按钮在 phaser-mvvm 里根本不激活，自然没有声音）；
而 `volumeButton` 前面刚点过「新局」，确认框还在淡出，`ModalLayer` 的 `blockPointer` 把这一击
吞掉了。重开一局、每个按钮之间等出退出转场之后，四个按钮**全部**收到 `sfx-click`。

结论：**不是缺陷**，是探测脚本没有先建立前置状态 —— 与 `AGENTS.md` 里那条
"比较计数前先 `refreshInteraction()`"是同一类错误。

## 5. 被吃子托盘改成棋子形态

### 5.1 规则口径的修正

原来实现的是「被吃的暗子**谁都不知道**」。重读 QQ 原文：

> 暗子被吃后，吃子方需要将该暗子**背面朝上放置**，**被吃子的一方**不能翻看。

被禁止翻看的是**被吃的一方**，不是吃子方 —— 吃子方是把子拿在手里翻过来的那个人。所以正确的模型是
**按观察者区分**，而不是「双方都瞎」：

```
pool(观察者, 某方) = 该方 15 个身份
                     − 被走子翻开过的（公开：双方都看着它翻）
                     − 这个观察者靠吃暗子学到的
```

第二项只可能落在**对方**的池子上（你吃不到自己的子），这正是规则描述的那种不对称。

不变式（`test/rules.test.ts` 断言）：对任意观察者，
`|pool(观察者, 某方)| = 该方盘上暗子数 + 该方被「观察者以外的人」吃掉的暗子数`。

### 5.2 三种显示

| 棋子怎么离场 | 托盘显示 |
| ------------ | -------- |
| 明着被吃（双方都看着） | **实心正面** |
| 暗着被吃，**且托盘主人吃的** | **半透明正面** —— 吃子方翻看过，所以给真面目；半透明表示「吃的时候它还是扣着的」 |
| 暗着被吃，**且对方吃的** | **背面朝上** —— 托盘主人是被吃方，规则不许翻看，身份根本不进视图 |

顺带把托盘从**一行文字**（`已吃 炮车马暗×2`）换成了**一排小棋子**：26px 的圆牌，正面牌带大字与
朱砂边，背面牌是紫檀底加云纹，与棋盘上的棋子同一套画风。

### 5.3 读数

三种形态在一次真实对局里都跑出来了（8 步之内）：

```
{ dimmedFace: true, back: true, solidFace: true, errors: [] }
```

`test/tray.test.ts` 5 条把三条分支逐条钉住，其中最后一条是**全盘不变式**：跑完一局后，
对每一个托盘 chip 反查它对应的 `MoveEvent`，断言
`chip.kind === (captured.hidden && 观察者不是吃子方 ? null : captured.kind)` 且
`chip.dimmed === (captured.hidden && 观察者是吃子方)` ——
「不许看的身份绝不出现在视图里」这条缝因此有测试兜着，而不是只靠截图看。

同一个规则还带来一个**不对**称：同一个被吃的暗子，吃子方的托盘显示半透明正面、被吃方的托盘显示背面。
测试里对同一步棋分别用两个观察者取托盘，断言一边 `kind` 有值、另一边为 `null`。

## 6. Android

```
./build-android-release.sh
```

全流程跑通：Vite 构建 → 建 Cordova 工程 → 加 android 平台 → 生成密钥库 →
`cordova build android --release` 签名 → `apksigner verify` → 拷进 `release/`。

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.0.0-release.apk` |
| 大小 | **6.0 MB**（3.0 MB 本体 + 3.0 MB 背景音乐；APK 内 `assets/www/audio/` 下 12 个 mp3 齐全） |
| 签名 | **V2 校验通过**，`CN=JieQi, OU=Games, O=JieQi, L=Guangzhou, ST=Guangdong, C=CN` |
| 证书 SHA-256 | `b0ec2bcd45f35795709a390e248c2931a40304552a654c4b91cb3a89ba1089c9` |
| 密钥 | RSA 2048，有效期 10000 天 |
| 包名 / 版本 | `com.jieqi.game` / 1.0.0（versionCode 1） |
| SDK | min 24 / target 35 / compile 35 |
| 应用名 | **揭棋** |
| 工具链 | JDK 21.0.11（Homebrew）+ Android SDK 35/36 + cordova-android 14.0.1 + Gradle 8.13 + AGP 8.7.3 |

### 6.1 本轮踩到的构建缺陷

| # | 现象 | 根因 | 修法 |
| - | ---- | ---- | ---- |
| V6 | Gradle `mergeReleaseResources` 失败：`Invalid <color> for given resource value`，报错文件却指向 `appcompat-1.7.0/res/values/values.xml:27` | `config.xml` 里写了 `BackgroundColor=0xff1b1210`。cordova-android 14 **原样**把它写进 `res/values/colors.xml`（`<color name="cdv_splashscreen_background">0xff1b1210</color>`），而 AAPT2 不认 Java 风格的 `0x` 字面量 | 改成 Android 自己的 `#ff1b1210`。报错文件指向 appcompat 是误导 —— 真正出错的是合并后的资源表 |
| V7 | APK 5.1 MB，其中 12 MB（压缩后约 2 MB）是 sourcemap | Vite `build.sourcemap: true`，而 Cordova 把 `dist/` 原样复制进 www | 默认关掉，需要时用 `JIEQI_SOURCEMAP=1`。APK 5.1 MB → **3.0 MB** |

### 6.2 未验证

**没有在真机或模拟器上安装试玩过。** 上面这些是构建期与产物级的证据
（签名校验、badging、包内容），不是"在手机上跑起来没问题"的证据。
README §7 也把这一条列在已知边界里。

---

## 7. 开始界面与「定先后」（本轮）

本轮加了三块内容：**开始界面**（开始游戏 / 难度设置 / 音量设置）、**定先后抽子动画**（棋子正反面
决定玩家执红还是执黑）、以及由此带来的**玩家颜色可变化**（此前 `GameScene` 里 `PLAYER` 是常量）。
命令、读数如下。

### 7.1 单测

```
pnpm test
```

```
✓ test/spin.test.ts (10 tests)
✓ test/tray.test.ts (5 tests)
✓ test/rules.test.ts (32 tests)
✓ test/ai.test.ts (9 tests)
Test Files  4 passed (4)      Tests  56 passed (56)
```

`test/spin.test.ts` 钉住的是**动画和判定必须说同一件事**，这是抽子唯一能悄悄坏掉的地方（棋子停在帅面、
程序却发黑方）：

| 判据 | 说明 |
| ---- | ---- |
| `faceAt` 与 `faceScale` | 0 与每个半圈处 `|cos|=1`，每个四分之一圈处被夹到下限 0.07；3000 个采样点里宽度恒在 `[0.07, 1]` —— **棋子永远不会消失** |
| 落定面 = 计划面 | 400 组随机数 × 两种奇偶，全部 `faceAt(plan.radians) === plan.face` |
| 转速不泄漏结果 | 每个可达圈数（6…13）都能通向两个面，两两配对后两个面都出现过 |
| 公平 | 20000 次抽样，红面占比与 0.5 的偏差 < 3%（能抓住奇偶写错一位这类真偏置） |
| 交接不跳速 | 对每个圈数断言 `π(n−1)/glide === 3π/settle`（容差 1e-9）—— 匀速段与减速段在交接处角速度相等 |

### 7.2 开始界面（开发服务器 `:5180`，竖屏 640×960）

用 `__JIEQI__.widgetPoint(name)` 取控件中心，再用**真实 `page.mouse.click`** 点击：

| 动作 | 读数 |
| ---- | ---- |
| 载入 | `screen() === "start"`；具名控件 `menuTitle / emblemSlot / startButton / menuDifficultyButton / menuVolumeButton` |
| 点「难度设置」 | 模态起来：`difficulty / difficulty.scrim / difficultyTitle / difficulty_easy|normal|hard / difficultyClose` |
| 点「困难」 | `difficulty() === "hard"`，`localStorage` = `{"difficulty":"hard"}`；按钮变 primary 并带 ✓ |
| 点「音量设置」 | `volume / volume.scrim / volumeTitle / musicVolumeSlider / sfxVolumeSlider / muteToggle / volumeClose` |
| 真实拖动音乐滑杆到轨道 75% | `localStorage` = `{"music":0.75,"sfx":1,"muted":false}` |
| 点「静音」→ 再点 | `muted:true` → `muted:false` |
| 关闭后 | 菜单按钮文案跟着变：`难度设置 · 困难`（音量入口**不再**带百分比 —— 见 §8.3） |

### 7.3 定先后（同一个 640×960 竖屏，每 120 ms 采样一次）

| 时刻 | `screen` | `shownFace` | `radians` | `settled` |
| ---- | -------- | ----------- | --------- | --------- |
| 0–250 ms | start | – | – | – |
| 375–751 ms | draw | red | 0.000 | false |
| 922 ms | draw | red | 0.834 | false |
| 1045 ms | draw | **black** | 1.702 | false |
| 1168–1289 ms | draw | red | 5.088 → 7.096 | false |
| … 每 200 ms 换一次面 … | | red/black 交替 | | |
| 3035–3164 ms | draw | black | 34.312 → 34.537 | false |
| 3288 ms | draw | black | **34.558 = 11π** | **true** |

- 转动全程 **2.4 s**（871 ms 起转到 3288 ms 停），`radians` 单调增到 **11π** —— **奇数**半圈 ⇒ 停在
  反面 **黑将**，与 `draw().outcome` 一致；
- 落定瞬间的动画读数与抽签结果一致：`shownFace === outcome === "black"`，判定文案
  `黑 将 你执黑方 · 电脑先行`；
- 若为偶数半圈（构建产物那轮）：`radians = 37.699 = 12π`，`outcome = shownFace = "red"`，
  判定 `红 帅 你执红方 · 先行`。

### 7.4 红先黑后（两个方向都跑到了）

| 抽到 | 棋盘读数 | 结论 |
| ---- | -------- | ---- |
| 黑将 | `player="black"`，`ply=1`，`turn="black"`，`history=["暗炮二平六"]` | 电脑**执红开局**，玩家后行 |
| 帅 | `player="red"`，`ply=0`，`turn="red"`，`history=[]` | 玩家先行，电脑**一手未走** |

HUD 跟着颜色走：抽到黑时上栏是 `电脑 · 红方`（头像为朱砂圆牌）、下栏 `你 · 黑方 后行`；抽到红时相反。
两个方向都是**连续抽子抽出来的**（第一次黑、退回菜单再抽得红），不是构造的。

### 7.5 真实指针 + 整局

| 项 | 读数 |
| -- | ---- |
| 点 `point(from)` | `state().selection === "0,0"` |
| 点 `point(to)` | 着法成立：`ply 1 → 3`，`history=["暗兵三进一","暗车一进一","炮三进五"]`（与点击前算出的记谱逐字一致，随后电脑应答） |
| 「提示」按钮 | 真实点击后棋盘高亮建议着法（`selection="4,0"`） |
| 「悔棋」按钮（玩家执黑） | `ply 3 → 1`，`history` 回滚到只有电脑的开局着 —— 玩家执黑时"悔一步"同样是退回到**自己**的回合 |
| 整局（开发服务器，`easy`） | `autoPlay` **41 步**走到 `黑方被将死`，**0 运行时错误** |
| 构建产物（`vite preview` `:4174`，即 APK 里那份） | 菜单 → 难度 → 抽子 → 棋盘 → 真实点一步 → 自对弈 12 步，控制台**错误 0**、`errors()` 为空 |
| 布局 | 640×960 / 420×880 / 390×844：控件**无越界**（`widgets()` 的矩形全部落在画布内） |

### 7.6 音效

```
game.sound.play 被包一层记录
```

15 个音频 key 全部解码：`bgm` + 14 个音效（新增 `sfx-spin` / `sfx-land` / `sfx-omen`，
出自 GameBurp：`SLIDER Swipe Drag Movement Heavy Long Rattle 02`（2.38 s，正好覆盖 2.4 s 的转动）、
`BONG Clunk Hit 02`、`SUCCESS CHIME Mystery Magic Spell Sparkle 04`）。

一次「菜单 → 抽子 → 棋盘」的完整链路，`sound.play` 依次收到：

```
sfx-click, sfx-spin, sfx-land, sfx-omen, sfx-deal, sfx-reveal, sfx-place
```

首次真实点击前 `sound.locked = true`，点击后 `false`；背景音乐 `isPlaying=true, loop=true`，
音量跟随设置（0.75）。

### 7.7 本轮修掉的缺陷

| # | 现象 | 根因 | 修法 |
| - | ---- | ---- | ---- |
| **V12** | 每次打包都打印 `res/values/colors.xml: No such file or directory`、`src: command not found`，且生成的 `cordova/config.xml` 注释里**少词**（"copies this preference straight into , and AAPT2 rejects"） | `cat > config.xml <<XML` 的 heredoc **没加引号**（`$VERSION_NAME` 之类必须展开），于是注释里被反引号包起来的文字被 shell 当成**命令替换**执行了 | 三处反引号转义为 `` \` ``；脚本里加了一段说明，讲清"为什么不能简单地把 heredoc 引起来"。构建日志因此回到干净 |
| **V13** | 从棋盘点「菜单」回到开始界面后，再点「开始游戏」**毫无反应** | Phaser **复用同一个 Scene 实例**，类字段只在构造时初始化一次：第一次离开时置的 `leaving = true` 一直留着，`beginGame()` 直接 return。同类问题还有抽子场景的 `handedOver` / 判定文案 ref，以及棋盘场景的 `busyDepth`（若在动画中途离开，回来时棋盘会**永久锁死**） | 三个场景在 `create()` / `init()` 里显式复位本次访问的状态；这条通过"连抽两次"的用例暴露出来（第一次黑、第二次红） |
| **V15** | harness 在「新局」之后紧接着的一次调用报 `the board is not on screen (screen = "draw")` | 后门的 `screen()` 用 `game.scene.isActive(key)` 推断，而**淡入淡出期间两个场景都是 active**：出场的棋盘还在，进场的抽子已经开始，于是"棋盘还在"的一帧里 harness 以为自己在棋盘上 | 三个场景在 `create()` 第一行 `announceScreen(...)`，后门改读 `src/scenes/screen.ts` 里的登记值。顺带把 `gameScene()` 与 `match()` 拆开："这个界面在不在"和"棋盘建好了没有"从此是两个独立的问题 |
| **V14** | 后门的 `point(square)` 喂给 `page.mouse.click` 点不中棋子 | 它返回的是**设计坐标**（450×900 空间里 `squareToScene()` 的结果），而页面里画布是 `Scale.FIT` 缩放 + 居中过的（640×960 视口下画布是 480×960、x 偏移 120），注释却写着"screen coordinates … feed these to a real mouse click" | `point()` 统一经过 `toPage()`（画布矩形 + 缩放）后再返回；新增 `widgetPoint(name)` 用同一套换算给控件坐标。修正后 `selection` 一次点中 |

一条**设计上**的坑，值得记下来（没有真的踩到，但在写之前就想清楚了）：`scene.sound` 与 `scene.cache`
是**游戏级**的，每个场景各建一个 `AudioDirector` 会让同一首背景音乐叠着播两份。所以
`AudioDirector` 改成模块级单例 `audioDirector(scene)`，场景相关的两件事（排队加载、等首次手势解锁）
改成**接收 scene 参数**，音乐于是能跨 菜单 → 抽子 → 棋盘 一路不断。

### 7.8 Android

```
JIEQI_VERSION_CODE=2 ./build-android-release.sh
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.1.0-release.apk` |
| 大小 | **6.2 MB**（含 15 个 mp3：背景音乐 2.9 MB + 音效约 0.3 MB） |
| 签名 | **V2 校验通过**，证书 SHA-256 `b0ec2bcd…89c9`（与上一版同一把密钥） |
| 包名 / 版本 | `com.jieqi.game` / 1.1.0（versionCode **2**） |
| SDK | min 24 / target 35 / compile 35 |
| 包内容 | `assets/www/` 下 18 项：`index.html` + 打包后的 js + **15 个音频文件**（`spin.mp3`/`land.mp3`/`omen.mp3` 都在） |

**仍未在真机或模拟器上安装试玩过** —— 与 §6.2 同一条边界，本轮没有变化。

### 7.9 「新局」重新定先后（本轮追加）

「新局」原先的语义是"重新摆子，仍执原方"，现在改成**重新抽子**：它把画面交还给同一个
`DrawScene`（和菜单「开始游戏」走的是同一个场景、同一段动画），抽到哪面就执哪方。

真实点击「新局」→「确定」（确认框标题 `重新定先后`）后连续 5 轮的读数：

| 轮次 | 确认框 | 点确定后 | 抽到 | 半圈数 | 落定后棋盘 |
| ---- | ------ | -------- | ---- | ------ | ---------- |
| 1 | `confirm/confirmCancel/confirmOk` | `draw` | 黑 | 7 | `player=black, ply=1`（AI 执红开局） |
| 2 | 同上 | `draw` | 黑 | 13 | `player=black, ply=1` |
| 3 | 同上 | `draw` | 红 | 10 | `player=red, ply=0, history=[]` |
| 4 | 同上 | `draw` | 黑 | – | `player=black` |
| 5 | 同上 | `draw` | 黑 | – | `player=black` |

每轮都满足 `draw.shownFace === draw.outcome === state().player`，运行时错误 **0**。

### 7.10 执黑时棋盘镜像

`BoardView` 新增 `flipped` 选项：抽到黑将时按 180° 视角画（`显示位置 = squareToLocal(89 - square)`）。
**引擎坐标不动** —— 记谱、AI、棋谱仍说那一套；翻的只是"这个格子画在哪"。

| 判据 | 读数 |
| ---- | ---- |
| 落点 | 执黑：`point("4,0")`（将）y=**610**（画布中线 480 之下）、`point("4,9")`（帅）y=**188**（之上）；执红时相反（188 / 610） |
| 点击往返 | 镜像棋盘上取三个格子（`0,0` / `1,2` / `8,3`）的 `point()` 用真实鼠标点击，`selection` **三次全部命中** |
| 真实走子 | 点 `from` → 点 `to`，`history` 里出现点击前算好的记谱（`暗车一进一`） |
| 悔棋 | 悔后回到 `ply=1, turn=black`（AI 的开局着之后） |
| 自对弈 | 镜像棋盘上再走 8 步，`flipped` 恒为 true，**0 错误** |
| 板面 | 截图核对：所有棋子字正着（没有倒过来的"帅"）、楚河汉界左右对调、被吃子托盘与棋谱正常 |

一条**顺带修掉**的探针缺陷（V15）：`screen()` 原先靠 `scene.isActive()` 推断，而一次淡入淡出期间
**两个场景都是 active 的** —— 点「新局」后的一帧里它仍报 `game`，harness 的下一句就会打到一个正在
退场的棋盘上（实测报 `the board is not on screen (screen = "draw")`）。现在三个场景在 `create()`
的第一行向 `src/scenes/screen.ts` **声明自己**，`screen()` 读的是一份被写下来的事实，而不是推断。

---

## 8. 霞鹜文楷、加载页与终局揭示（本轮）

三件事一起改的：游戏内字体换成霞鹜文楷、主菜单音量入口只留文案、对局结束时暗子全部翻开并压半透明。
前一件带来的连锁反应最大 —— 7.9 MB 的字库必须在**任何 canvas 烘焙之前**就位，于是多了一个加载页。

验证环境：`pnpm build` 产物（即 APK 里那一份）用 `pnpm preview` 起在 `:4174`，Chromium 通过
Playwright 驱动。字体与音乐走的是**真实网络请求**，没有 mock。

### 8.1 字体与加载页

`scripts/build-font.sh` 把 `LXGWWenKai-Regular.ttf`（25 MB）转成
`public/fonts/LXGWWenKai-Regular.woff2`（**7,925,896 字节**）。不做子集：任何新文案都不会掉字形。

用 CDP 把网络限到 **90 KB/s**（模拟慢速冷启动），从 0 秒起每秒采一次加载页读数：

| 秒 | `#boot-note` | 进度条 `style.width` | `aria-valuenow` | `screen()` |
| -- | ------------ | -------------------- | --------------- | ---------- |
| 1 | 正在载入字体 · 1% | 1% | 1 | boot |
| 2 | 正在载入字体 · 7% | 7% | 7 | boot |
| 3 | 正在载入字体 · 13% | 13% | 13 | boot |
| 4 | 正在载入字体 · 19% | 19% | 19 | boot |
| 5 | 正在载入字体 · 25% | 25% | 25 | boot |
| 6 | 正在载入字体 · 31% | 31% | 31 | boot |
| 7 | 正在载入字体 · 37% | 37% | 37 | boot |

进度是**按字节**的（`fetch` 流式读 + `Content-Length`），不是定时器估算。这一段时间里游戏**没有**开始
（`screen()` 恒为 `boot`，`__JIEQI__` 存在但棋盘查询会明确报"不在棋盘上"）。

不限速时同一页走到 `正在载入音乐 · 100%` → `#boot-veil.gone` → `screen() === "start"`，
`document.fonts.check('20px "LXGW WenKai"')` 为真，控制台**错误 0 警告 0**。

截图核对：菜单的「揭 棋」「开始游戏」、棋盘上的棋子与「楚河 / 汉界」、HUD 与棋谱全部是霞鹜文楷
（楷体的笔锋一眼可辨，不是原来的宋体回退）。

### 8.2 单测

```
pnpm test
```

**57 / 57 通过**（新增一条：`turns every face-down chip up once the match is over`）。

### 8.3 主菜单音量入口

| 动作 | 读数 |
| ---- | ---- |
| 菜单按钮文案 | `音量设置` —— **恒为这四个字**，不带音效/音乐百分比 |
| 难度入口 | 仍然带读数（`难度设置 · 简单`）：它是一个**选项值**，不是一个改不动的数 |
| 对话框内 | 两条滑杆的百分比仍在（`60%` / `40%`），值仍然写回 `AudioDirector` 与 `localStorage` |

菜单里的读数去掉了，`openVolumeDialog()` 也就没有了 `onChange` 这个唯一的用途 —— 一并删掉了，
免得留下一个"文档说它存在、其实没人调"的参数。

### 8.4 对局结束揭示暗子

`BoardView.revealHidden()` 在结算横幅落幕后触发：所有仍然 `hidden` 的子依次翻面（45 ms 一个，
最多 720 ms），翻完压到 `REVEALED_ALPHA = 0.6`；`reconcile()` 也认这个状态，否则下一次对账会把它们
按引擎的 `hidden` 又扣回去。

认输一局（引擎 29 个暗子）的读数：

| 判据 | 结束前 | 结束后 |
| ---- | ------ | ------ |
| 引擎里 `hidden` 的格子数 | 29 | 29 |
| 视图里 `alpha = 0.6` 的棋子数 | 0 | **29** |
| 视图里背面朝上的棋子数 | 29 | **0** |
| `board.isOver` | false | true |
| 状态栏 | 走子提示 | `黑方认输 · 所有暗子已翻开` |

截图核对：翻开的子明显比明着走出来的子透（棋盘同一行里两种子并排，可逐格对照）。

同一局里电脑托盘的变化（玩家执黑，被吃的是玩家的子）：

| 时刻 | 电脑托盘 | 玩家托盘 |
| ---- | -------- | -------- |
| 对局中 | `暗 暗 暗 暗 C A` | `E R E C P(淡) H(淡) R(淡)` |
| 对局后 | `H(淡) E(淡) P(淡) R(淡) C A` | 同上（本来就是半透明正面） |

即：R7 挡的是"下棋的时候偷看"，棋下完就没有什么可挡的了 —— 与棋盘上剩下的暗子同一个道理。
纯数据面的规则在 `test/tray.test.ts` 里直接驱动（`revealHidden` 选项），不靠截图。

### 8.5 未验证

- **字体在真机上的冷启动耗时**没有读数：桌面浏览器上 7.9 MB 几乎瞬间到位，低端手机上是几百毫秒
  量级还是秒级，本轮没有设备可测。加载页让这段等待可见，但不改变它有多长。
- APK 体积从 6.5 MB 涨到 14 MB，见 §8.6；同样**没有在真机上装过**（与 §6.2 同一条边界）。

### 8.6 Android

```
JIEQI_VERSION_CODE=3 ./build-android-release.sh
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.1.0-release.apk` |
| 大小 | **14 MB**（7.6 MB 字体 + 2.9 MB 背景音乐 + 1.6 MB js + 音效） |
| 签名 | **V2 校验通过**，证书 SHA-256 `b0ec2bcd…89c9`（与前两版同一把密钥） |
| 包名 / 版本 | `com.jieqi.game` / 1.1.0（versionCode **3**） |
| SDK | min 24 / target 35 / compile 35 |
| 包内容 | `assets/www/fonts/LXGWWenKai-Regular.woff2`（7,925,896 字节）+ `OFL.txt`，15 个 mp3 齐全 |

> **versionCode 得手工往上加**：上一版发的是 2，脚本默认是 1 —— 直接 `./build-android-release.sh`
> 会打出一个 Android 拒绝安装的降级包（`INSTALL_FAILED_VERSION_DOWNGRADE`）。本轮第一次构建就是这么
> 撞上的（`aapt2 dump badging` 读到 `versionCode='1'`），改成 3 重打。脚本现在在没传
> `JIEQI_VERSION_CODE` 时会把 versionName / versionCode 和这件事一起打出来。

---

## 9. 吃子提示与禁止全局同形（本轮）

本轮三件事：**难度设置里的「吃子提示」复选框**、它开出来的**红/绿光圈**、以及把长将/长捉换成
**禁止全局同形**（任何一方都不得让局面回到本局出现过的样子）。

### 9.1 三条判据的边界（单测）

`test/danger.test.ts`（6 条）逐条钉住"有危险"的定义，重点不在于找到一个白吃的车，而在于**否掉三个
似是而非的局面**：

| 用例 | 判据 | 期望 |
| ---- | ---- | ---- |
| 敌方车照着、无人保护的马 | 条件一二 | `isHanging = true` |
| 同一局面 + 己方车在马后面一格 | 条件二（有保护） | `false` |
| 黑将被自家车挡在 a 线上、红车瞄准该线：黑车吃旁边的红马会**送将** | 条件三 | `false`；**并且**先断言该吃法**在着法表里**（证明 `false` 是条件三给的，不是生成器偷偷漏掉） |
| 红帅被黑车照着且无人保护 | 将/帅不上色 | `isSquareAttacked(黑) = true`（是将军）但 `hangingSquares('red') = []` |
| 黑方**暗子**摆在车的初始格位（真身是兵） | 规则 R4 | 威胁按**格位**算 → 红马危险；把同一枚子翻成明兵 → `false` |
| 双方各有一枚白吃子 | 一次遍历 | `red = [右马]`、`black = [左马]`，互不多算 |

### 9.2 禁止全局同形（单测）

`test/rules.test.ts` 追加 3 条，用一局手工局面走完一个**四步循环**（红车出、黑车出、红车回、黑车回）：

| 读数 | 值 |
| ---- | -- |
| 循环第三步后 `repetitionCount(开局局面)` | 1 |
| 第四步（把开局局面走回来）在 `legalMoves()` 里 | **在** |
| 同上，`wouldRepeat()` / `isSelectable()` | `true` / `false` |
| 同上，`selectableMoves()` | **不含**（即 AI 的根着法表里没有它） |
| 同上，`apply()` | 抛 `禁止全局同形`，`ply` 停在 3 |
| `chooseMove()` 的候选 | 不含该着法，且选出来的一手 `isSelectable` 为真 |
| 悔棋一步后，被退回的局面 | 从记录里去掉 → 那一步又能走（`isSelectable = true`） |

```
pnpm test      # Test Files 5 passed · Tests 69 passed
```

即：规则 35 + AI 9 + 托盘 9 + 定先后 10 + **吃子提示 6** = **69 / 69**，`pnpm typecheck` 干净。

### 9.3 构建产物上的指针验收

服务 = `pnpm build && pnpm preview`（`:4174`，**APK 里就是这份 bundle**），浏览器 640×960，走真实鼠标。

| 动作 | 读数 |
| ---- | ---- |
| 菜单 →「难度设置」 | 模态里多了一行控件：`captureHintToggle`，文案 `☐ 吃子提示` + 说明行；DOM 里是真复选框：`role=checkbox`、`aria-checked=true`、`aria-label=吃子提示` |
| 真实点击复选框 | `captureHint() = true`；`localStorage["jieqi.hints.v1"] = {"captureHint":true}`；同一行的难度 key `{"difficulty":"easy"}` **没被动过**（两把 key 分开写） |
| 刷新页面 | 菜单上 `captureHint()` 仍为 `true`（从存储读回来），进棋盘后棋盘带着提示 |
| 开局 | `danger() = { mine: ["6,3"], theirs: [], marks: 1, on: true }` —— 我方一枚子已被电脑盯着；截图核对：该子底下是**红色**光圈 |
| 自对弈到同时出现两种 | `mine: ["8,3"], theirs: ["6,3"], marks: 2`；截图核对：左边缘黑子**红圈**、中间红相**绿圈**，都在棋子底下 |
| 关闭提示 | `marks = 0`，而 `mine/theirs` 的读数**不变**（关的是显示，不是判据） |
| 逐手一致性 | 自对弈 81 步，每一步都断言 `marks === mine.length + theirs.length`，**0 次不一致** |
| 终局 | `黑方困毙 · 所有暗子已翻开` 之后 `marks = 0`（局面结束了就不再指指点点） |

**禁止全局同形**用真实鼠标走了一整个循环（悔棋回到第 1 手 → 黑走一步无关的着法 → 帅出 → 将出 →
帅回），此时：

| 动作 | 读数 |
| ---- | ---- |
| 点「将」 | 状态栏 `将 · 可走 4 处，其中 1 处禁止全局同形` |
| 点那个会重复的落点 | 横幅 **「禁止全局同形」**（截图）；状态栏 `禁止全局同形：这一步会让局面回到本局已经出现过的样子` |
| `ply` | **5 → 5**（没落子）；`selection` 仍停在「将」上，可以改点别处 |
| `errors()` | `[]` |

> 上述链条在**最终 bundle**（`index-CsapqR_t.js`，多了"900 ms 内不重复弹横幅"这一层）上又跑了一遍：
> 这次玩家执红，循环是 `帅五进一 → 将五进一 → 帅五退一 → 将五退一`，读数完全相同 ——
> 选子是 `帅 · 可走 4 处，其中 1 处禁止全局同形`，点下去 `ply` 停在 4、横幅照旧，900 ms 内再点一次
> 不会叠出第二个横幅。

整局自对弈（`aiPly`，`normal`/`easy` 交替）**81 步**：逐手记录 `回合 + 可见棋盘` 作为局面签名，
**42 个签名互不相同**（即这局从未回到过任何一个出现过的局面 —— 可见棋盘不重复 ⇒ 完整局面必不重复），
`errors()` 为空、控制台错误 0。

> 三张截图（复选框关/开、棋盘上的红圈与绿圈、禁止横幅）逐张看过：复选框是方框 + `☑/☐`，
> 光圈在棋子底下且两种颜色分得清，横幅红字落在棋盘上方。与仓库惯例一致，截图不入库。

### 9.4 Android

```
JIEQI_VERSION_CODE=5 ./build-android-release.sh
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.2.0-release.apk` |
| 大小 | **14 MB**（14,450,415 字节） |
| 签名 | **V2 校验通过**，证书 SHA-256 `b0ec2bcd…89c9`（与前四版同一把密钥） |
| 包名 / 版本 | `com.jieqi.game` / 1.2.0（versionCode **5**） |
| SDK | min 24 / target 35 / compile 35 |
| 包内 | `assets/www/assets/index-C3U8nWc2.js`（1.6 MB）+ 15 个 mp3 + `fonts/LXGWWenKai-Regular.woff2` |
| 新功能确实在包里 | `unzip -p` 后在 bundle 里搜到 `禁止全局同形` 与 `吃子提示` |

### 9.5 未验证

- 光圈在**真机小屏**上的可读性（红圈压在朱砂色的红子上、绿圈压在墨色的黑子上）没有实机读数，
  桌面 640×960 上两种圈与棋子都分得清。
- `禁止全局同形` 与**揭棋平台的具体判罚**（有的平台把被迫重复判负而不是判和）没有逐条对齐：
  本作曾按 `循环重复，判和` 收场（保守侧）；**2026-09-14 用户拍板改为困毙判负**（轮到的一方无允许着法即输，
  与 R10 困毙同一种收场），见 §10 1.3.2。

---

## 10. 连续发布与渲染观感还原（2026-09-14）

今日三连发（产物都在 `release/`），签名全部同一把密钥：V2 校验通过，证书 SHA-256 `b0ec2bcd…89c9`，
包名 `com.jieqi.game`、应用名 揭棋、SDK min 24 / target 35 / compile 35。

| 版本 | versionCode | 产物 | 大小 | 内容 |
| ---- | ---- | ---- | ---- | ---- |
| 1.2.1 | 6 | `jieqi-1.2.1-release.apk` | 14,450,451 B | 设计分辨率渲染基线 |
| 1.2.2 | 7 | `jieqi-1.2.2-release.apk` | 14,451,023 B | 08:51–08:56 改动 UI/场景渲染 + main.ts，引入设备分辨率 pass（缓冲=设计×dpr、相机缩放） |
| 1.2.3 | 8 | `jieqi-1.2.3-release.apk` | 14,450,927 B | **还原 1.2.2 的设备分辨率 pass**（用户反馈锐利刺眼），回到设计分辨率渲染（`RENDER_SCALE=1` / `BAKE_SCALE=2`，浏览器放大 → 略糊） |
| 1.2.4 | 9 | `jieqi-1.2.4-release.apk` | 14,451,027 B | **恢复锐利渲染 + 柔和翻面揭示光**：还原设备分辨率 pass（回到 1.2.2 观感）；刺眼的元凶是落子翻面的揭示闪光（`PieceView.sweep`，`TEX.glow`），已调柔和——尺寸 `PIECE_RADIUS×2.8→2.0`、初始 alpha `0.9→0.5`、最大膨胀 `1.6→1.3` |
| 1.3.0 | 10 | `jieqi-1.3.0-release.apk` | 17,873,695 B | **BGM 状态管理器 + 吃子提示红绿分级 + 送将提示**：`AudioDirector.setBgm` 按状态切歌（menu/game/win/lose，新三曲各 ~1MB 入库，包内 `bgm-menu/win/lose.mp3` 确认存在）；选中棋子后落子会被白吃的目标格改画红圈（复用 `isHanging`），安全格保持绿圈；移动会暴露己方将帅的格画红叉（与吃子提示开关无关），点击弹「移动会送将」警告 |
| 1.3.1 | 11 | `jieqi-1.3.1-release.apk` | 17,873,687 B | **定先后界面切对局 BGM**：DrawScene 从 menu 曲改 game 曲（定先后即视为对局开始；GameScene 同状态 no-op 无缝延续） |
| 1.3.2 | 12 | `jieqi-1.3.2-release.apk` | 17,873,663 B | **全部合法着法都重复时按困毙判负**（用户 2026-09-14 拍板）：`computeResult` 的 `selectableMoves` 空分支由 `循环重复，判和`（winner=null）改为 `stalemate` 困毙判负（winner=对方）。旧串已从包内消失（grep `循环重复`=0） |

---

## 11. 混斗玩法（2026-09-14，1.4.0）

### 11.0 签名 release 包

```
JIEQI_VERSION_CODE=13 ./build-android-release.sh
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.4.0-release.apk`，**17,875,355 B** |
| badging | `com.jieqi.game`、versionName **1.4.0**、versionCode **13**、minSdk 24 / target 35 / compile 35、应用名 揭棋 |
| 签名 | V2 通过，证书 SHA-256 `b0ec2bcd…89c9`（与 1.2.1–1.3.2 同一把密钥） |
| 包内核对 | `assets/www/assets/index-dxRbx89F.js`（与 `pnpm build` 产物同名），串 `混斗玩法` / `翻出敌方` / `反 将` / `吃子 ` / `jieqi.mode.v1` 均在其中 |

下一版 versionCode 基线：**13**。

### 11.1 单测

```
pnpm test      # 6 个文件、95 条，全绿
pnpm run typecheck
pnpm run build
```

新增 `test/mixed.test.ts` **26 条**，覆盖：发子（32 子/30 暗/两军身份多重集守恒/暗子 `homeKind` 仍等于格位）、
半场归属（己方半场的暗子归自己、翻面后归真身）、**合法着法与暗子真身无关**（同一局面交换两枚暗子的真身，
着法表逐条相同）、翻开易主（落点、事件 `revealedColor`、双方信息池同步缩水、记谱按走子方读）、
**反将自身**（该步仍在 `legalMoves` 内、`selfCheck=true`、对方吃将后判将死、无将即被攻击）、
信息池守恒（`|池| = 盘上暗子 + 被他人吃掉的暗子`）、混斗托盘（按吃子方归档、只给吃子方看暗子的脸）、
落点危险提示按**走子方**读（`landsHangingAs`，不看翻开后的归属），以及混斗下的 AI 自对弈不产生非法着法。

### 11.2 自对弈压力跑（Node，临时脚本，已删除）

12 局（6 局混斗 + 6 局标准，easy/normal 混合）共 **915 步**：

| 读数 | 值 |
| ---- | -- |
| 翻开易主（`revealedColor !== color`） | **45** 次 |
| 反将自身（`selfCheck`） | **2** 次 |
| 将帅真的被吃（`kingSq < 0`）的局 | **2** 局 |
| 非法着法 / 不变式失败 | **0** |
| 结局 | 11 局将死或困毙结束，1 局标准玩法触到 300 步上限未终局 |

### 11.3 浏览器实跑（Playwright，dev server `127.0.0.1:5180`）

真鼠标点击走完整条链路，全部读 `window.__JIEQI__`：

1. 菜单 →「开始游戏」弹出**玩法弹窗**（`mode_standard` / `mode_mixed` / `modeCancel` 三个真实按钮）；
2. 点「混斗玩法」→ 定先后 → 棋盘：`state().mode === 'mixed'`、`pool = {red:15, black:15}`、
   `errors: []`；顶栏标题旁出现徽标「混斗玩法」；
3. `truth` 视图确认两军确实混在一起（例：黑方底线 9 格里 7 枚是红子），`view` 视图里除了将帅全是背面；
4. **真点击**选子与落子：选中己方半场暗子后状态栏 `暗车 · 可走 2 处`；落子后
   `黑 暗车一进一 · 翻出敌方兵 · 易主`，同时弹出横幅「易 主 / 兵已归红方」，落点上出现一枚红兵；
5. 一路 `autoPlay` 到终局：`红方被将死`，终局揭示把所有暗子翻开（红黑混杂）、托盘显示
   `吃子 4 枚` / `吃子 1 枚`（含被吃的红帅）；全程 `errors: []`、控制台 0 错误 0 警告；
6. 这局里真实出现过 M5 设计的那条路：红 `暗相七进五` 翻开是**黑车**（`revealedColor: black`、
   `selfCheck: true`），下一手黑 `车五进二` 直接吃掉红帅判将死 —— 与 §11.1 里手工构造的用例一致；
7. 刷新页面后菜单仍记得混斗（`localStorage` 的 `jieqi.mode.v1`）；改点「标准玩法」则照常按标准发子
   （20 步 `autoPlay`、池按红黑两侧计、0 错误），标准玩法没有回归。

**实跑抓出的一个真 bug**：`GameScene.onSquare` 用 `piece.color === player` 判断"这枚子能不能点"，
而混斗里暗子的 `piece.color` 是**真身**，于是整块己方暗子点不动（浏览器一跑就暴露，单测看不见）。
改为 `board.ownerAt(square) === player` 后正常。

> 渲染观感定论（2026-09-14）：**锐利渲染是对的**（1.2.4 恢复），当初"刺眼"是翻面揭示光过亮，不是清晰度。
> 项目自本轮起纳入 git 管理（2026-09-14 初始化，main 分支，暂无远程）。提交：`0106152`（1.2.2 基线）、
> `0e65c46`（1.2.3 还原）、`e950d46`（1.2.4 恢复锐利+柔和翻面光）、`61ec2d6`（1.3.0 BGM+提示增强）、
> `638f159`（1.3.1 定先后切对局曲）、`8e7bb3c`（1.3.2 重复困毙判负）。下一版 versionCode 基线从这里读：**12**。

---

## 12. 禁止循环追棋 + 混斗禁止立即吃将（2026-09-14，1.4.1）

### 12.0 签名 release 包

```
JIEQI_VERSION_CODE=14 ./build-android-release.sh
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.4.1-release.apk`，**17,875,627 B** |
| badging | `com.jieqi.game`、versionName **1.4.1**、versionCode **14**、minSdk 24 / target 35 / compile 35、应用名 揭棋 |
| 签名 | V2 通过，证书 SHA-256 `b0ec2bcd…89c9`（与 1.2.1–1.4.0 同一把密钥） |
| 包内核对 | 串 `禁止循环追棋` / `禁止立即吃将` / `翻出敌方` 均在 bundle 中，旧串 `禁止全局同形` 已清除 |

下一版 versionCode 基线：**14**。

### 12.1 规则改动（用户拍板）

1. **禁止循环追棋**（取代禁止全局同形）：同一局面**最多出现两次**，第三次重现的着法才禁止
   （`wouldRepeat` 判 `repetitionCount(key) >= 2`）；**走子方正被将军时完全豁免**
   （`wouldRepeat` 对 `inCheck()` 直接放行）。全部提示文案改为「禁止循环追棋」。
2. **混斗禁止立即吃将**：新增 `wouldEatGeneral()` —— 上一手是 `selfCheck`（翻出的敌方子照着自己将帅）时，
   对方**下一手不能用这枚翻出的子直接吃将**；被将军一方得一回合解将，走完那一手规则即失效。
   AI 根着法表（`selectableMoves`）过滤、`apply()` 兜底抛错、UI 横幅「禁止立即吃将」+ 状态栏
   `N 处禁止立即吃将` 计数。

### 12.2 单测（97/97 全绿）

```
pnpm test          # 6 个文件、97 条，全绿
pnpm run typecheck
```

- `test/rules.test.ts` 重构为**第三次重现判禁**（两圈循环局，`ply=7` 时 `wouldRepeat(收尾)=true`、
  `isSelectable=false`、`apply` 抛 `禁止循环追棋`）；**被将军豁免**用例（同一局面，`inCheck` 时放行 /
  不将军时禁）；悔棋重开；AI 不选禁着。
- `test/mixed.test.ts`：M5 用例改为**禁吃将**（`wouldEatGeneral(吃将)=true`、`isSelectable=false`、
  `apply` 抛 `禁止立即吃将`、黑方仍有其他着法）+ 新增"规则在一手后失效"用例（黑走一步将位移后
  `wouldEatGeneral` 恒 false）。

### 12.3 未重跑项（如实说明）

- §9 的 Playwright 实跑记录里出现过的旧文案（`禁止全局同形`、`其中 1 处禁止循环追棋` 的旧版本、
  M5 直接吃将判将死那条路）随规则改动已失效；本轮**未**跑浏览器端接受测试，新横幅/状态栏文案
  只经单测与包内串核对验证。上一版基线：`1fd2e03`（1.4.1 规则改动提交）。

---

## 13. 框架基线更新：焦点可见性（2026-09-14）

### 13.0 这次同步了什么

`pnpm vendor:mvvm` 从框架 checkout 重新同步 `vendor/phaser-mvvm/`，上游基线
**`02c24d4`**（`fix(phaser): separate focus visibility from focus (CSS :focus-visible)`，
决策见上游 `docs/adr/0012-focus-visible-ring.md`）。

对玩家可见的变化只有一处，而且正是这个项目以前一直没注意到的：**鼠标点过的控件不再留一个焦点框**。
框架原来用**同一个** `focused` 同时决定「谁持有焦点」与「要不要画焦点环」，所以点一下 HUD 按钮，
那一圈框会一直留着，直到焦点被别的东西拿走。现在采用 CSS `:focus-visible` 的规则：

| 来源 | 焦点是否移动 | 是否画环 |
| ---- | ------------ | -------- |
| 指针按下（鼠标 / 触摸） | 移动（`Tab` 从点过的地方继续） | **不画** |
| 键盘 `Tab` / 方向键 / 手柄 | 移动 | 画 |
| 文本域 | 移动 | 画（浏览器的例外，本项目没有文本域） |

同步的可核对的细节：

- `pnpm vendor:mvvm` 的**本地补丁步骤仍然生效**——Slider `localXOf` 的 `this.x` 修复（§4.3 的 V8）
  重放锚点 `let offset = 0;` 仍在上游源码里，脚本没有报错，`grep -n "let offset = this.x;"`
  在 vendored 文件里仍在（第 315 行）。
- vendored `src/` 与上游 `src/` 的差异**只有那一个文件的一处**（`Slider.ts` 的补丁）；本次更新的
  7 个文件（`Widget`/`focus`/`plugin`/`Button`/`Panel`/`Slider`/`TextInputBase`）其余部分与上游逐字节相同。
- 本次更新**没有**新增或改名任何框架导出名，`pnpm-lock.yaml` 未变（vendored 包的 `package.json`
  由脚本重写成同一形状）。

### 13.1 游戏内实测（Playwright，开发服务器 `:5180`，竖屏 640×960）

真实鼠标（CDP 点击）+ 真实键盘（CDP `Tab`），逐条读数：

| 步骤 | 真实输入 | 读数 | 是否画环 |
| ---- | -------- | ---- | -------- |
| 打开开始界面 | — | 镜像节点 3 个：`开始游戏` / `难度设置 · 困难` / `音量设置` | 无（基线） |
| 点「难度设置」 | 鼠标 (358, 654) | 难度对话框打开，镜像多出 `难度 简单/普通/困难`、`吃子提示`、`关闭` | 无 |
| 点「普通」 | 鼠标 (358, 436) | 选中标记 `✓` 从「困难」移到「普通」——点击确实落上了 | **无**（这是本次更新的重点） |
| 按 `Tab` | 键盘 Tab | `document.activeElement` = 镜像节点 **「难度 困难」** | **有**（主题金色环） |
| 点「简单」 | 鼠标 (358, 397) | 开始界面文案变为 `难度设置 · 简单`，`activeElement` = 「难度 简单」 | **无** |

第 3、5 行与第 4 行合起来就是这条规则的判据：**同一排同样三个按钮，鼠标点过的不带框、键盘走到的带框**。
点击是否真的到达控件由「选中标记 + 开始界面文案跟着变」证明（否则「没有环」也可能只是没点中）。

### 13.2 门禁

```
pnpm typecheck   # exit 0
pnpm test        # 6 个文件、97 条，全绿（17.97 s）
pnpm build       # vite build ✓ 142 modules；dist/assets/index-B2s3zFxq.js 1,651.29 kB（gzip 444.54 kB）
```

四轮重跑（第一次同步、V82 修复后、V83 修复后、关掉焦点环后）都是同一读数：typecheck 0 错、97/97、构建通过——框架侧的三次改动与这一行开关，一条都没碰到规则引擎与 AI。

97/97 与上一版逐条相同（这次同步的是框架源码，规则引擎与 AI 一条都没动）。

### 13.3 集成时抓到的两条框架缺陷（V82 / V83），以及它们修好之后的样子

这一节是这次集成最大的收获：**新版本在框架自己的门禁下是全绿的，但一放进这个游戏，用户看着屏幕就说出了两句话**。两条都记在框架仓库的 [`DEFECT-BACKLOG.md`](https://github.com/universe-st/phaser-mvvm/blob/main/docs/DEFECT-BACKLOG.md)（V82 / V83），修法在框架侧，这里不改任何游戏代码。

**第一条（V82）**：「我看这个滑杆还是带框啊」。查下来是两条独立的路，都藏在"早退"里：

| # | 现象 | 根因 |
| - | ---- | ---- |
| ① | 音量对话框打开时 `focusFirst` 已经把焦点给了音乐滑杆，**用户再点这个滑杆，框不消失** | `FocusManager#applyFocus` 在"焦点已经在这个控件上"时**直接早退**，指针按下连控件都没通知到——于是"可见性"从来没被降下来过 |
| ② | 键盘聚焦的滑杆上把 `focus: { ring: false }` 打开，**框还在屏幕上** | `Slider` 的重绘缓存键（`styleKey`）里有 `visualState` 却没有 `focusVisible`：这条路只改可见性、不改状态 → 键不变 → 不重画（切一次主题它自己就好了，这就是"陈旧画笔"的签名） |

判别手法值得记一笔：**只把指针移开**（焦点不变、只触发一次无关重画）框照样在 → 说明控件自己就认为"焦点可见"，不是陈旧画笔；**切一次主题**框就没了 → 那才是陈旧画笔。

**第二条（V83）**：「还是有框，我希望它没框」。这一次是**没有来源的焦点变化**：`Tab` 与指针按下都有显式来源，但**对话框 `focusFirst`、页面栈 `pop` 还原、`widget.focus()` 都没有**，而它们一律按"可见"处理。于是**触摸玩家点开音量对话框，第一个滑杆被自动聚焦并戴上一个框**——那一下框是**上一次点击的后果**，而点击已经说明发生了什么。修法是 `:focus-visible` 剩下的一半：没有来源时**跟随最后一次输入的模态**（触摸/鼠标 → 不画环；键盘/手柄 → 画环）。

修好之后在本游戏里实测（同一个 640×960 竖屏，开发服务器 `:5180`，真鼠标 + 真键盘）：

| 步骤 | 真实输入 | 焦点（镜像节点的 `activeElement`） | 画面 |
| ---- | -------- | ---------------------------------- | ---- |
| 打开音量对话框 | **真鼠标点「音量设置」** | `音乐音量` | **两个滑杆都没有框** ✅ |
| 再按一次 `Tab` | 真键盘 `Tab` | `音效音量` | 音效滑杆出现金色焦点环 ✅（键盘/手柄玩家照旧看得见） |
| 真鼠标点音乐滑杆 | 真鼠标（点它中点 → 值变 50%） | `音乐音量` | 点击后**框立即消失**，值照常生效 ✅ |

最后一行同时验证了①：**同一个滑杆**，先由对话框聚焦（无框）、再由键盘聚焦（有框）、再由鼠标点（框消失）——三次都是同一行像素，颜色却按输入来源变。

这三条状态在框架仓库里是**常驻像素门禁**（`visual-check` 的 `states.pointer` / `states.tab` / `states.pressFocused` / `states.ringGate` 四条臂，116 个像素检查 + 4 条输入断言），本仓库没有这样的门禁，所以**每次更新框架基线都要把上表重跑一遍**。

### 13.4 最终决定：这个游戏**不要任何焦点框**（`focus: { ring: false }`）

修好 V82/V83 之后剩下的最后一圈框，是**键盘焦点**的环：用户截图给出的那一张里，「音效」滑杆带着环——那是验证时按了一次 `Tab` 的结果，属于框架设计中的"键盘在这儿"提示。用户的原话是「我希望它没框」，而揭棋是**手指玩的游戏**（HUD 是唯一的 mvvm 界面），所以这个提示在本作里没有受众。

因此 `src/main.ts` 的插件配置里加了一行全局开关（框架侧早就提供了它，第 113 轮之前它是个只写不读的死选项 V79，由 V82 修好并配上 `states.ringGate` 门禁）：

```ts
MVVMPlugin.configure({
  designResolution: { width: DESIGN_WIDTH, height: DESIGN_HEIGHT },
  focus: { ring: false },   // 全游戏不画焦点环
});
```

**关掉的只是"画不画"，不是"焦点"**：`Tab`/方向键照旧移动焦点，`Enter` 照旧激活，无障碍镜像照旧报告当前聚焦的控件（读屏用户不受影响）；以后若要做键盘/手柄版本，删掉这一行就恢复。

实测（同一竖屏 640×960，真鼠标 + 真键盘）：

| 步骤 | 真实输入 | 焦点（`activeElement`） | 画面 |
| ---- | -------- | ----------------------- | ---- |
| 真鼠标点「音量设置」 | 真鼠标 | `音乐音量`（对话框 `focusFirst` 给的） | **没有框** ✅ |
| 再按一次 `Tab` | 真键盘 | `音效音量` | **仍然没有框** ✅（全局开关生效，且滑杆真的重画了——这正是 V82② 修的缓存键） |
| 真鼠标点音乐滑杆 | 真鼠标 | `音乐音量` | 没有框，值照常改变 ✅ |

### 13.5 签名 release 包（1.4.2）

```
JIEQI_VERSION_CODE=15 ./build-android-release.sh
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.4.2-release.apk`，**17,875,959 B** |
| badging | `com.jieqi.game`、versionName **1.4.2**、versionCode **15**、minSdk 24 / target 35 / compile 35、应用名 揭棋 |
| 签名 | V2 通过，证书 SHA-256 `b0ec2bcd…89c9`（与 1.2.1–1.4.1 同一把密钥） |
| 包内核对 | `assets/www/assets/index-B2s3zFxq.js`（1,651,296 B）——与本次 `vite build` 的产物**同名**；该 bundle 已用 `pnpm preview`（`:4174`）在浏览器里逐条验过：真鼠标点「音量设置」打开对话框**没有框**，随后按 `Tab`（焦点到「音效」）**仍然没有框**。所以"不画焦点环"这条读数适用于上架的包本身，而不只是开发服务器 |

下一版 versionCode 从 **16** 起（本次用了 15；上一节写的"基线 14"是笔误——基线应当是"已用过的最大值 + 1"）。

### 13.6 签名 release 包（1.4.3）— 棋子繁体化

```
JIEQI_VERSION_CODE=16 ./build-android-release.sh
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.4.3-release.apk`，**17,875,959 B** |
| badging | `com.jieqi.game`、versionName **1.4.3**、versionCode **16**、minSdk 24 / target 35 / compile 35、应用名 揭棋 |
| 签名 | V2 通过，证书 SHA-256 `b0ec2bcd…89c9`（与 1.2.1–1.4.2 同一把密钥） |
| 改动 | `KIND_NAME` 棋子字 帅/将/马/车 → 帥/將/馬/車（炮兵卒仕士相象繁简同形不变）；抽子判词 红 帥 / 黑 將（`spin.ts` 硬编码处）；notation 进→進、后→後，棋谱全繁体（車九進五 / 暗兵五進一）；`backdoor.ts` 后门版本号 1.4.1→1.4.3（上两版漏改，已修正） |
| 字体 | 霞鹜文楷 WOFF2 cmap 已核：帥將馬車全在，无缺字 |
| 门禁 | typecheck 0 错；`pnpm test` 97/97（5 处繁体断言更新：车九进五/马八进七/吃马/暗兵五进一×2） |
| 包内核对 | `assets/www/assets/index-BgHkWSTE.js`：帥×2、將×2、馬×1、車×1；仅剩 2 处简体为界面文案（送将提示、抽子说明），非棋子字 |

下一版 versionCode 从 **17** 起。

### 13.7 未验证 / 边界

- **焦点环的像素没有本仓库的门禁**：本项目的验收是"人看截图 + 读数"，像素级 A/B（真鼠标点击后
  按钮顶边必须与没被碰过的邻居同色、真 `Tab` 后必须读到环色）在**框架仓库**里常驻
  （上游 `scripts/visual-check.mjs` 的四条臂 `states.pointer`/`states.tab`/`states.pressFocused`/`states.ringGate`，116 个像素检查）。
  本仓库没有 `visual-check` 那样的像素门禁，所以框架再更新时要重跑一遍本节 13.1 与 13.3 的表。
- **触摸路径未在本仓库实测**：桌面 Chrome 上触摸同样走 `onPointerFocus`，行为应与鼠标一致，
  但没有在 Android 模拟器/真机上复跑 `android:release` 之外的输入验收。
- **本次同步未出 APK**：没有版本号变更、`release/` 未动；下一版打包时会带上这一变化
  （观感变化：全游戏不再有焦点框——见 §13.4）。
- **§13.3 的三条读数只在本机 Chrome（桌面窗口 640×960）上取过**：Android WebView 里的触摸路径没有复跑
  （框架侧的触摸与鼠标走同一个 `onPointerFocus`，但那是推断，不是实测）。

### 14.0 签名 release 包（1.5.0）— 迷雾玩法

```
JIEQI_VERSION_CODE=17 ./build-android-release.sh
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.5.0-release.apk`，**17,878,599 B** |
| badging | `com.jieqi.game`、versionName **1.5.0**、versionCode **17**、minSdk 24 / target 35 / compile 35、应用名 揭棋 |
| 签名 | V2 通过，证书 SHA-256 `b0ec2bcd…89c9`（与 1.2.1–1.4.3 同一把密钥） |
| 改动 | 新增第三种玩法「迷雾玩法」（用户拍板）：视野 = 自身格 + 周围八格 + 一步可达格（V1–V2，炮能看到隔山打的目标但看不到炮架）；暗子按格位算视野、翻开按真身（V3）；将帅碰头需连线全在受检方视野内（F1），迷雾驱散导致照面可直接飞将吃将获胜（F2）；吃子提示/送将/落点危险/将军提示全部按玩家视野门控，不提示看不到的信息；迷雾中的电脑行棋不进棋谱、状态只报「电脑在迷雾中行棋…」；AI 同样受视野限制——候选着法在 AI 视野棋盘生成、被真盘拒绝就顺延次优步、采样世界把看不见的敌子重摆到采样迷雾格（唯一例外：敌方将帅位置恒已知）。实现：`src/core/vision.ts`（视野 + Zobrist-key 全局缓存 + `foggedBoardFor`）、`moves.ts` `kingsFaceEachOtherFog` + 飞将吃将、`ai/engine.ts` `fogCandidates`/`sampleFogWorld`、`BoardView` 迷雾层（90 格瓦片 + 飘动雾团）、`GameScene` 可见性门控；`backdoor.ts` 版本同步 1.5.0 并新增 `fog()`/`log()` 探针 |
| 门禁 | typecheck 0 错；`pnpm test` **114/114**（新增 `test/vision.test.ts` 17 例：视野规则、迷雾照面、飞将吃将、迷雾 AI 候选与 3 局无卡死自对弈） |
| 浏览器实测 | `pnpm dev` 真机驱动：迷雾局开局即 37–49 格迷雾、截图确认灰蓝迷雾覆盖黑方半场；迷雾中电脑首步状态=「电脑在迷雾中行棋…」且棋谱只显示玩家可见的着法（ply 2 → 1 行）；吃子提示的标记全部落在玩家可见格（0 泄漏）；悔棋回退到 ply 0 且迷雾同步；认输后迷雾全消（tiles 0）；标准玩法 0 迷雾格；玩法对话框含 `mode_fog` 且真鼠标点击后按迷雾模式开局；全程 `errors()` 为 0 |
| 包内核对 | `assets/www/assets/index-Nm6rdqsu.js`：迷雾玩法×1、标准玩法 + 视野×1、电脑在迷雾中行棋×1、被迷雾覆盖×1、迷雾挡住将帅碰头×1、1.5.0×1 |

下一版 versionCode 从 **18** 起。

### 14.1 签名 release 包（1.5.1）— 迷雾三修正

```
JIEQI_VERSION_CODE=18 ./build-android-release.sh
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.5.1-release.apk`，**17,878,839 B** |
| badging | `com.jieqi.game`、versionName **1.5.1**、versionCode **18**、minSdk 24 / target 35 / compile 35、应用名 揭棋 |
| 签名 | V2 通过，证书 SHA-256 `b0ec2bcd…89c9`（与 1.5.0 同一把密钥） |
| 改动 | ① **F3 敌王按最后一次看见追踪**（用户拍板）：`JieqiGame.kingSeen` 记录各观察者上次见到敌方将帅的格子（默认敌王原位），每手按视野刷新、悔棋恢复；AI 的迷雾棋盘把敌王摆在 `kingSeen` 而非真位置 —— 取代 1.5.0 的「恒已知」例外，王真能藏进迷雾了（AI 会对着幻影王走棋，被真盘拒绝就顺延）。② **迷雾变实墙**：`TEX.fog` 瓦片内部全不透明（实体到半格 86% > 棋子半径 19），`BoardView.reconcile` 直接 `setVisible(false)` 雾格上的棋子视图（不是盖住、是不画），双重保险；`setFog(null)` 终局恢复显示全部。③ **「对方已落子」提示**：迷雾中电脑落子状态栏必报「对方已落子（迷雾中，看不清具体走法）」——视野信息完全没变时这是玩家知道对手走了一手的唯一信号 |
| 门禁 | typecheck 0 错；`pnpm test` **117/117**（新增 kingSeen 追踪不变量、敌王接管位置、占位不覆盖 3 例） |
| 浏览器实测 | **未完成**：本轮 headless 浏览器环境持续退化（vite + 全新浏览器也卡在 boot 场景、CDP daemon 反复断连），无法复跑迷雾局截图；引擎侧由 117 例单测覆盖（含迷雾 3 局无卡死自对弈），UI 三处改动为代码审阅 + `vite build` 编译通过。真机/桌面浏览器复核待用户确认 |
| 包内核对 | `assets/www/assets/index-vCZgLt7Z.js`：对方已落子（迷雾中，看不清具体走法）×1、kingSeen×16、迷雾玩法×1、1.5.1×1 |

下一版 versionCode 从 **19** 起。

### 14.2 签名 release 包（1.5.2）— 迷雾吃王棋 + 柔雾回退

```
JIEQI_VERSION_CODE=19 ./build-android-release.sh
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.5.2-release.apk`，**17,878,971 B** |
| badging | `com.jieqi.game`、versionName **1.5.2**、versionCode **19**、minSdk 24 / target 35 / compile 35、应用名 揭棋 |
| 签名 | V2 通过，证书 SHA-256 `b0ec2bcd…89c9`（与 1.5.0 同一把密钥） |
| 改动 | ① **F4 迷雾=吃王棋**（用户拍板「取消送将限制」）：`legalMoves` 在 fog 下返回伪合法着法（不做王安全过滤）；`computeResult` 在 fog 下只判「将帅被吃」（对方胜，文案含「被吃」）与「久无吃子判和」，将死/困毙不判负；搜索 `generateLegal`/`quiesce` 同跳过王过滤，`searchRoot`/`negamax` 吃将分支返回 `MATE`（第一次吃将即终局，不搜反吃）；场景 `sendsCheck` 迷雾下为空（红 X 与拦截消失）。② **F5 将军提示以「将军的棋」为门**（用户拍板）：`isCheckVisible` 扫敌方着法，凡终点=己方将帅格且起点在玩家视野内 → 看得见的将军才提示（高亮/状态栏/横幅）；`announceCheck`/`clearSelection`/`undo` 三处统一。③ **迷雾回退柔雾**（用户拍板「还是之前的样式就好，棋子隐藏就行」）：`drawFogTile` 回到 30 层 (1-t)²·2.4 渐变、瓦片 alpha 0.8↔0.96 呼吸；「棋子不画」保留（`reconcile` `setVisible(false)`） |
| 门禁 | typecheck 0 错；`pnpm test` **121/121**（新增 F4 一组 4 例：送将合法可落子、吃将即胜含「被吃」文案、将死局面在 fog 不判负、同局面标准模式仍判将死；迷雾 3 局无卡死自对弈仍绿） |
| 浏览器实测 | headless 实机跑通：`startGame('fog')` 后 mode=True、雾格 **39**（玩家黑方，90−51 可见）；截图确认**半透明柔雾**覆盖黑方半场、雾下棋子不显示（唯二可见顶行子为规则上合法的 (1,0)/(7,0) 车）；AI 落子后状态栏=「对方已落子（迷雾中，看不清具体走法）」；连续 5+ 手无卡死；`errors()` 全程 0。CDP daemon 反复崩断（环境问题），对局未跑到终局，吃将终局由单测覆盖 |
| 包内核对 | `assets/www/assets/index-*.js`：对方已落子×1、将帅被吃×1、迷雾×N、1.5.2×1 |

下一版 versionCode 从 **20** 起。

### 14.3 签名 release 包（1.5.3）—「对方已落子」升级为横幅

```
JIEQI_VERSION_CODE=20 ./build-android-release.sh
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.5.3-release.apk`，**17,879,023 B** |
| badging | `com.jieqi.game`、versionName **1.5.3**、versionCode **20**、minSdk 24 / target 35 / compile 35、应用名 揭棋 |
| 签名 | V2 通过，证书 SHA-256 `b0ec2bcd…89c9`（同一把密钥） |
| 改动 | 迷雾中电脑落子的「对方已落子」从状态栏一行字升级为完整三件套：蓝灰牌匾横幅（`banner`，`C.fog` 0x93a8c2）+ 全屏淡蓝灰蒙层（`screenWash` 0.14）+ `place` 提示音；状态栏文字保留；`afterMove` 不可见分支加 `!jieqi.result` 守卫（终局前不打扰）；调色板新增 `C.fog`。玩家自己可见的着法不受影响（着法终点必在玩家视野内，走不到该分支） |
| 门禁 | typecheck 0 错；`pnpm test` **121/121**（本轮纯 UI） |
| 浏览器实测 | headless 实测：迷雾局 AI（黑）落子后截图确认——居中的蓝灰牌匾「对方已落子 / 迷雾中，看不清具体走法」+ 整屏淡蓝灰蒙层 + 状态栏同步；玩家先行着法无横幅；`errors()` 0 |
| 包内核对 | `assets/www/assets/index-*.js`：对方已落子×1、迷雾中×1、1.5.3×1 |

下一版 versionCode 从 **21** 起。

### 14.4 签名 release 包（1.5.4）— 开局雾下棋子立刻隐藏 + 出雾渐显

```
JIEQI_VERSION_CODE=21 ./build-android-release.sh
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.5.4-release.apk`，**17,879,063 B** |
| badging | `com.jieqi.game`、versionName **1.5.4**、versionCode **21**、minSdk 24 / target 35 / compile 35、应用名 揭棋 |
| 签名 | V2 通过，证书 SHA-256 `b0ec2bcd…89c9`（同一把密钥） |
| 改动 | ① **开局立刻隐藏**（用户报告「电脑第一步雾里可见」）：`startNewGame` 原顺序 reconcile→applyFog 导致开局 `fogVisible` 为空、雾下棋子视图从未隐藏、AI 先行时首步在雾里被看光——改为 `applyFog()` 在 `deal()` 之前，`BoardView.deal()` 对雾格上的新视图立即 `setVisible(false)`（发牌期间就不显示）。② **出雾渐显**（用户拍板）：`reconcile` 里 `emerging = fogVisible!==null && !fogged && !view.visible`（上一帧被雾隐藏、现在落在可见格）→ alpha 0 渐显到 1（380ms Quad.easeOut），不再瞬间弹出；终局揭示（fogVisible===null）除外。③ backdoor `version` 同步 1.5.4（此前漏改停在 1.5.1） |
| 门禁 | typecheck 0 错；`pnpm test` **121/121**（纯渲染路径改动，规则未动） |
| 浏览器实测 | headless：迷雾局开局（AI 红已先行 ply 1）截图确认雾区无棋子透出、仅规则可见格有子；玩家移炮后红方底线一枚棋子半透明渐显（中途截图命中渐显态）；CDP daemon 反复崩断，渐显完成态对比图未取到，由代码路径覆盖 |
| 包内核对 | `assets/www/assets/index-*.js`：对方已落子×1、迷雾中×1、1.5.4×1 |

下一版 versionCode 从 **22** 起。

### 14.5 签名 release 包（1.5.5）— 出雾棋子改为移动中渐显

```
JIEQI_VERSION_CODE=22 ./build-android-release.sh
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.5.5-release.apk`，**17,879,119 B** |
| badging | `com.jieqi.game`、versionName **1.5.5**、versionCode **22**、minSdk 24 / target 35 / compile 35、应用名 揭棋 |
| 签名 | V2 通过，证书 SHA-256 `b0ec2bcd…89c9`（同一把密钥） |
| 改动 | 出雾渐显从「落点原地弹出」改为「移动过程中浮现」（用户拍板）：`PieceView.glideTo(x, y, {fadeIn})` 从 alpha 0 出发、alpha 渐显 tween 与滑行同时长同缓动（Sine.easeInOut），落点已全显；`BoardView.playMove` 判定 `emerges = !mover.visible && fogVisible!==null && fogVisible.has(move.to)`（mover.visible 记录走子前雾判、fogVisible 是走子后视野——scene 在 playMove 前已 applyFog）。静止被揭示的棋子（视野扩展、棋未动）保留 reconcile 380ms 原地渐显，两套并存。1.5.4 的 reconcile 落点渐显对移动棋子自动不触发（glideTo 已把视图置可见） |
| 门禁 | typecheck 0 错；`pnpm test` **121/121** |
| 浏览器实测 | headless 自对弈：第 7 手电脑红車（暗車一平二 · 翻出馬）走进玩家视野，滑行中途截图命中——紅車半透明、一边移动一边浮现；此前 5 手电脑雾内着法（落点仍雾）全程无棋子透出；`errors()` 0。自对弈偶见「对手的着法被禁止循环追棋拦下（内部错误）」——backdoor 自动走子路径的既有现象（UI 真人对局走不到：玩家侧 UI 先拦截、AI 侧 runAi 先 isSelectable 过滤），非本次改动引入，不影响真机对局 |
| 包内核对 | `assets/www/assets/index-*.js`：对方已落子×1、1.5.5×1 |

下一版 versionCode 从 **23** 起。

### 14.6 签名 release 包（1.5.6）— 迷雾落子无方框 + 雾中吃子短暂显形

```
JIEQI_VERSION_CODE=23 ./build-android-release.sh
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.5.6-release.apk`，**17,879,203 B** |
| badging | `com.jieqi.game`、versionName **1.5.6**、versionCode **23**、minSdk 24 / target 35 / compile 35、应用名 揭棋 |
| 签名 | V2 通过，证书 SHA-256 `b0ec2bcd…89c9`（同一把密钥） |
| 改动 | ① **迷雾落子不显示方框**（用户拍板）：`afterMove` 不可见分支 `setLastMove(event.move)` → `setLastMove(null)`——雾中着法不产生任何落子标记，不再把迷雾藏住的 from/to 指给玩家。② **雾中吃子短暂显形**（用户拍板）：`BoardView.playMove` 在动画+reconcile 后检测 `mistCapturer = captured!==null && captured.kind!=='K' && fogVisible!==null && !fogVisible.has(move.to)` → `flashCapturer`：150ms 渐显 + 保持 1s + 320ms 渐隐后 `setVisible(false)`（仍背面朝上，雾藏身份不藏事实），再 reconcile 恢复雾态；吃将（终局）除外 |
| 门禁 | typecheck 0 错；`pnpm test` **121/121** |
| 浏览器实测 | headless：① 迷雾中电脑落子静止后截图——**无金色落子方框**，棋盘正常；② 第 10 手电脑雾中吃子（状态=对方已落子、我方子数-1），吃子动画完成 +0.7s 截图命中吃子棋子**半透明渐显中**（1 秒显形窗口内）；CDP daemon 反复崩断，显形结束后的"重新隐入迷雾"态由代码路径保证（flashCapturer onComplete setVisible(false) + 末尾 reconcile） |
| 包内核对 | `assets/www/assets/index-*.js`：对方已落子×1、迷雾中×1、1.5.6×1 |

下一版 versionCode 从 **24** 起。

### 14.7 签名 release 包（1.6.0）— 一骑讨 + 仅剩将帅判和 + 「？」玩法介绍

```
JIEQI_VERSION_CODE=24 ./build-android-release.sh
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.6.0-release.apk`，**17,881,367 B** |
| badging | `com.jieqi.game`、versionName **1.6.0**、versionCode **24**、minSdk 24 / target 35 / compile 35、应用名 揭棋 |
| 签名 | V2 通过，证书 SHA-256 `b0ec2bcd…89c9`（同一把密钥） |
| 改动 | ① **一骑讨**（用户拍板，取代旧无风险飞将）：迷雾里视野中有对方将帅 + 双方将帅同竖线 + 中间无可见棋子阻挡时，可选己方将帅点对方将帅——横幅「一骑讨！」→ 连线视野全部亮出 → 己方将帅金色光晕加速冲锋；线上确实无子则直取敌帅获胜，藏着暗子则将帅阵亡判负。规则：`Board.makeMove` 检测「将飞将」按真盘查线（`DuelInfo` won/line/blocker），搜索逐采样世界生效（连线被采样暗子占住 = -MATE，AI 自己权衡赌）；`kingsFaceEachOtherFog` 保留为受检方将军判据。② **双方仅剩将帅判和**（用户拍板）：`computeResult` fog 分支加 `onlyKingsLeft` →「双方仅剩将帅，判和」。③ **「？」玩法介绍按钮**（所有玩法，菜单按钮左边）：`openModeHelpDialog` 弹当前玩法完整规则（MODE_RULES 可滚动）。④ 验收后门新增 `setPosition`（ASCII 图摆局，确定性构造特定局面） |
| 门禁 | typecheck 0 错；`pnpm test` **129/129**（新增 8 例：canDuelFog 可见/阻挡/迷雾赌局、apply 胜/负 duel、undo、fogCandidates、仅剩将帅判和与王+兵不判和） |
| 浏览器实测 | Playwright headless：①「？」按钮在菜单左边（x 907.9 < 942.4），点击弹「玩法介绍 · 迷雾玩法」弹窗（helpTitle/helpScroll/helpClose 均在）；② setPosition 构造胜局（红帥(4,9) 对 黑將(4,4) + 三红車照亮线）→ move 实走 → 视频帧 385 命中横幅「一骑讨！」+ 连线亮出，帧 390/395 红帥金光辉冲中腹，结算「黑方将帅被吃，红方胜」，棋谱「帅五进五」；③ 败局（红帥(4,9) 对 黑將(4,5) + 雾中黑車(4,6) 挡线）→ 横幅「一骑讨！」+ 连线亮出见黑車，结算「红方将帅被吃，黑方胜」；`errors()` 全程 0 |
| 包内核对 | `assets/www/assets/index-8_ygynIa.js`：一骑讨×1、双方仅剩将帅×1、1.6.0×10；旧词「飞将吃将」残留 **0** |

下一版 versionCode 从 **25** 起。

### 14.8 签名 release 包（1.6.1）— 「？」按钮圆形底

```
JIEQI_VERSION_CODE=25 ./build-android-release.sh
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.6.1-release.apk`，**17,881,591 B** |
| badging | `com.jieqi.game`、versionName **1.6.1**、versionCode **25**、minSdk 24 / target 35 / compile 35、应用名 揭棋 |
| 签名 | V2 通过，证书 SHA-256 `b0ec2bcd…89c9`（同一把密钥） |
| 改动 | **「？」按钮加圆形底**（用户反馈：ghost 幽灵字形不像按钮，看不出是四个操作按钮之一）：新增 `src/ui/CircleButton.ts`——继承库 `Button`，`refreshAppearance` 改画 `buttonSkinStyles(theme,'secondary',theme.radius.pill)` 皮肤（ProceduralSkin 把半径钳到半边长 → 32×32 方形盒即正圆），`secondary` 色板（surface 填充 + border 描边）与悔棋/提示/认输同族，焦点环随圆；GameScene 的「？」按钮从 ghost 变体换成 `CircleButton`（size sm、32×32），菜单/新局等其余按钮不变 |
| 门禁 | typecheck 0 错；`pnpm test` **134/134** |
| 浏览器实测 | Playwright headless：`startGame()` 进棋盘后取 helpButton widget 矩形 = **25.6×25.6（正方形，32 设计px×0.8 缩放）**，底行按钮区截图——「？」为**深色圆盘 + 金棕描边 + 白色问号居中**（圆形底实锤），旁边 菜单 仍是纯文字、认输（红）新局（绿）仍是圆角矩形，形状不受影响；`errors()` 0 |
| 包内核对 | `assets/www/assets/index-*.js`：`circleSkin`×3（CircleButton 代码已进包）、1.6.1×1、玩法介绍×2 |

下一版 versionCode 从 **26** 起。

### 14.9 签名 release 包（1.7.0 重打）— 撤回迷雾半透明效果

```
JIEQI_VERSION_CODE=26 ./build-android-release.sh
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.7.0-release.apk`，**17,881,591 B**（与 1.6.1 同字节数：代码等价，仅版本名 1.6.1→1.7.0 同长替换） |
| badging | `com.jieqi.game`、versionName **1.7.0**、versionCode **26**、minSdk 24 / target 35 / compile 35、应用名 揭棋 |
| 签名 | V2 通过，证书 SHA-256 `b0ec2bcd…89c9`（同一把密钥） |
| 改动 | **撤回 1.7.0 的迷雾半透明效果**（用户 2026-09-16 拍板：该效果把敌方视野本身暴露给玩家，泄露额外信息）。`git revert` 移除 `STEALTH_ALPHA`/`setStealth`/`dropIn targetAlpha` 与 DESIGN.md 该条规则，代码行为恢复 1.6.1；**版本号保留 1.7.0 / versionCode 26 不回退**（Android 拒绝装更低 code，若已装过含效果的 v2 仍可覆盖安装） |
| 门禁 | typecheck 0 错；`pnpm test` **134/134** |
| 包内核对 | `assets/www/assets/index-*.js`：**`stealth` 相关引用 0**（效果彻底出包）、circleSkin×3（1.6.1 圆形？按钮保留）、1.7.0×1 |

下一版 versionCode 从 **27** 起。

### 14.10 签名 release 包（1.7.1）— 修复 AI「送车吃暗子」评分虚高

```
JIEQI_VERSION_CODE=27 ./build-android-release.sh
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.7.1-release.apk`，**17,881,655 B** |
| badging | `com.jieqi.game`、versionName **1.7.1**、versionCode **27**、minSdk 24 / target 35 / compile 35、应用名 揭棋 |
| 签名 | V2 通过，证书 SHA-256 `b0ec2bcd…89c9`（同一把密钥） |
| 改动 | **修复 AI 把「送车吃暗子」当赚着**（用户 2026-09-16 报告：硬 AI 车吃暗马、落点贴脸暗车位，被暗车反吃）。根因不是搜索看不见反吃（R4 暗子按格位走，每个采样世界都生成且正确计价），而是**根节点 alpha-beta 上界混入 PIMC 平均**：`searchRoot` 对被截断的着法只返回上界（best−ROOT_SLACK），引擎当精确值平均，真值约 −700 的着法被虚报成 +54~+205，预算紧张时可能被选中。修复：`searchRoot` 返回 `{scores, bounds}`（`value <= alphaBefore - ROOT_SLACK` 判截断），引擎只累加非 bound 分；任何世界都无精确分的着法 = 每世界都比最优差 ≥120，垫底（−1,000,000），噪声/epsilon 只能在精确分着法里挑。commit `af15783` |
| 门禁 | typecheck 0 错；`pnpm test` **136/136**（新增 `test/dark-recapture.test.ts` 2 例：6 种子断言送车评分 <50 且永不被选） |
| 包内核对 | `assets/www/assets/index-*.js`：1.7.1×1，旧串 1.7.0 残留 **0** |

下一版 versionCode 从 **28** 起。

## 15. 1.8.0 — 产品化大版本（2026-12-27）

> 计划与工作流拆分见 [PRODUCT_1.8_PLAN.md](PRODUCT_1.8_PLAN.md)。五个子代理并行实现后由主代理集成、
> 补测与发布；本节是最终工作树（而非某个中间快照）的读数。

### 15.1 规则、AI 与质量门禁

| 项 | 读数 |
| ---- | -- |
| 类型检查 | `pnpm run typecheck` 通过（0 错） |
| 单元测试 | `pnpm test` — **10 文件 / 174 测试全过**（rules 36、AI 9 + 21 新增、mixed 27、vision 32、tray 10、stats 21、spin 10、danger 6、dark-recapture 2）；`test/_scratch/**` 已从默认收集排除 |
| Web 构建 | `pnpm run build` 通过：`dist/assets/index-STGEqKkH.js` 1,735.92 kB / gzip 470.26 kB；`dist/index.html` 3.53 kB |
| 浏览器冒烟 | `pnpm test:ui`（生产 preview，4 视口真实鼠标流程）：**4/4 PASS** — desktop 1280×900 51.7s、360×640 50.3s、390×844 51.3s、450×900 50.4s；所有视口 backdoor / console / page errors 均为 **0**。此轮在 `index.html` 加入 Cordova 条件加载器之前执行；该修改不改 JS bundle（同为 `index-STGEqKkH.js`），加入后另跑 `--quick` 桌面 40.3s 复验 PASS、errors 0 |
| 主代理终验 | `/tmp/jieqi-ui/final-review.mjs`：首次引导 → 关闭 → 音量弹窗触感开关（默认 true → false → true）→ 空战绩 → 三玩法切卡 → 开始 → 定先后 → 标准棋盘 → 提示箭头（`形势评估 +153`，非胜率）→ 真实走子 + AI 应手 → 认输 → 结算（`phase=result, modalOpen=true, settled=true`）→ 复盘（`phase=review, reviewing=true, settled=true`）→ 查看结算 → 返回菜单（`tutorialOpen=false`）；360×640 / 390×844 迷雾 `fogTiles=39/40`、无页面溢出；`errors=[]`、控制台 0 日志 |
| 新增交互覆盖 | 触感开关 `hapticsToggle` 持久化到 `jieqi.haptics.v1`；战绩 `jieqi.stats.v1` 仅存公开字段、单局只记一次、可二次确认清空；结算前完整播完终局翻开动画（`await BoardView.revealHidden`） |
| 隐私补强 | 迷雾进行中托盘改用 `visibleTrayEvents`：未看见的 AI 吃子不产生筹码也不改变吃子计数（新增 1 条托盘回归测试）；终局揭晓后才展示全量记录 |

**AI 1.8 基准（子代理在并行改动期实测，样本有限，仅作相对参考）**

| 项 | 读数 |
| ---- | -- |
| 决策质量（10 固定局面 ×3 seed，相对 depth 4 / 8 世界全精确均值） | hard 平均 loss 34.5 cp、>400cp 0/30；同评估/搜索的单阶段旧路径 hard 平均 loss 150.6 cp、>400cp 3/30、精确命中 33%→终版 63% |
| 自对弈（固定 seed，≤140 手，`--free-time` 节点预算） | hard vs normal 4 局 **4 胜 0 负**（63 / 50 / 129 / 52 手，均将死）；normal vs easy 6 局 2 胜 0 负 4 未完成（两胜均为普通执红，简单执红 3 局未取胜） |
| 默认时限单步（3 中局 ×2 seed） | easy 平均 28ms / 最大 58ms；normal 平均 172ms / 最大 273ms；hard 平均 734ms / 最大 1146ms（节点预算 330k，时限 1.2s） |
| 难度档 | easy 2 层 / 6 世界 / 55k 节点；normal 3 层 / 10 世界 / 150k；hard 4 层 / 12 世界 / 330k；两阶段细化 candidates 5/8/8；`scripts/selfplay.ts` 可复现 |

### 15.2 集成过程中修掉的问题

- **根上界 / 终局时序**：结算面板原先在 `revealHidden` 翻开波完成前打开，`resultState().settled` 在面板刚出现时为 false；改为等待翻开 Promise 完成后再开面板，主代理实测结算打开即 `settled=true`，且玩家能看见全部暗子翻开。
- **迷雾托盘泄露**：1.7 的托盘按全部 `moveEvents` 生成，AI 在雾里吃子会让筹码数与吃子计数凭空变化；1.8 起按 `visiblePlies` 过滤（非迷雾/混斗/终局公开时不过滤），纯函数测试覆盖缺失可见记录时的 fail-closed。
- **Cordova 桥未加载（模拟器实测发现）**：`dist/index.html` 原本没有任何 `cordova.js` 引用，导致真实 APK 中 `backbutton` / `pause` / `resume` 与 `navigator.app.exitApp` 全不存在，首次模拟器按键直接回到桌面。现在 `index.html` 仅在 WebView UA / `file:` 下同步加载 `cordova.js`，Web 端不发起 404 请求；重新出包后实测返回键进入「退出对局」确认、再按关闭弹窗、焦点保持 `MainActivity`。
- **Cordova `<config-file>` 的 XML 命名空间**：`VIBRATE` 权限片段会原样进入 `res/xml/config.xml`，必须给该元素声明 `xmlns:android="http://schemas.android.com/apk/res/android"`，否则 `mergeReleaseResources` 报 `AttributePrefixUnbound`；修正后 `aapt dump permissions` 确认 `android.permission.VIBRATE` 进包。
- **依赖与构建脚本**：`pnpm add playwright-core` 曾在 pnpm 10.34.5 上剪掉 `@rolldown/binding-darwin-arm64` / `lightningcss-freebsd-x64` 平台可选条目；锁文件已恢复为「仅新增 10 行」，`pnpm install --frozen-lockfile` 通过。构建脚本改用 `--frozen-lockfile`，并读取 `package.json.androidVersionCode`（不再默认 1），避免覆盖安装时 versionCode 回退。
- **仓库卫生**：移除误提交的 `scripts/__pycache__/build-icons.cpython-314.pyc`，`.gitignore` 补 `__pycache__/`、`*.pyc`、`.dsh-meow/`，更新 README 与三张 1.8 截图。

### 15.3 签名 APK（1.8.0 / versionCode 28）

```
pnpm run build
./build-android-release.sh --skip-web
./scripts/verify-release.sh release/jieqi-1.8.0-release.apk --expect-version 1.8.0 --expect-code 28
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.8.0-release.apk`，**18,024,179 B（17.19 MB）** |
| SHA-256 | `c8d029e0f7be38d4b3422e8b681ba47b8fe6b162187c8b2e821238420f9681b7` |
| badging | `com.jieqi.game`、versionName **1.8.0**、versionCode **28**、minSdk 24 / target 35、应用名 揭棋、启动 Activity `com.jieqi.game.MainActivity` |
| 签名 | V2 通过，1 个签名者，证书 SHA-256 `b0ec2bcd45f35795709a390e248c2931a40304552a654c4b91cb3a89ba1089c9`（同一把密钥） |
| 权限 | `android.permission.INTERNET`、`android.permission.VIBRATE`（`aapt dump permissions`；模拟器 `dumpsys package` 显示 granted=true） |
| 包内核对 | `assets/www` 23 项；`index.html`（3,530 B）含条件 `cordova.js` 加载器；`cordova.js` 63,747 B；`assets/index-STGEqKkH.js` 1,735,921 B；版本串 1.8.0 与核心文案「揭棋/标准/混斗/迷雾」全部命中；`verify-release.sh` **PASS** |

### 15.4 Android 模拟器实测（API 36 / 1080×2400 / headless）

AVD `pmvvm_api36`（android-36 google_apis arm64-v8a，端口 emulator-5554）：

| 步骤 | 结果 |
| ---- | -- |
| 安装 | `adb install -r release/jieqi-1.8.0-release.apk` → Success |
| 冷启动 | `am start -W` → Status ok / TotalTime 4898 ms（首次），WebView 加载 `https://localhost/index.html` |
| 首次引导 | 1080×2400 截图中「三步上手」完整显示（三步卡片 + 三玩法说明 + 关闭 / 开始对局），无裁切/溢出 |
| 开局 | 点「开始对局」真实 adb tap → 定先后 → 棋盘就绪（红方先行，44 个合法着法） |
| 真实落子 | 点选己方暗兵 → 显示可走绿点与选中金环；点合法落点 → 暗兵翻为红馬并滑到落位，AI 应手「黑暗炮二進七 · 翻出馬 · 吃暗子」，棋谱与托盘更新 |
| 硬件返回键（修复后） | 重新安装含 Cordova loader 的最终包并 force-stop 后冷启动：GameScene 按返回键 → 出现「退出对局 / 当前对局将结束，回到开始界面 / 取消 / 确定」，`mCurrentFocus` 仍为 `com.jieqi.game.MainActivity`（未退回桌面）；再按一次返回 → 弹窗关闭、回到棋盘，焦点仍在 App；logcat 出现 `WARNING: Back Button Default Behavior will be overridden. The backbutton event will be fired!` |
| 日志 | 应用 `chromium CONSOLE` 无 JS error / uncaught / FATAL；仅有 Cordova 查找未使用的 `www/cordova_plugins.js` 的原生 W 日志与系统/GMS 的 SSL 日志（非应用 JS 错误） |

**边界**：模拟器为软件 GPU / API 36，不代表真机帧率与触感强度；本轮未在实体手机上安装。宿主机网络对 Java 访问 Maven Central/Google Maven 的 TLS 握手不稳定，本次 Gradle 构建临时通过本机 `~/.gradle/init.d/jieqi-mirror.gradle` 指向阿里云镜像完成（该文件在仓库外，不属于提交内容）。

下一版 versionCode 从 **29** 起。

## 16. 1.9.0 — 复盘回放（2026-12-27）

### 16.1 做了什么

- **回放时间线（纯逻辑，`src/vm/replay.ts`）**：`ReplayTrack.build(initialBoard, events, mode)` 从发牌快照
  （`GameScene` 在 `startNewGame` / `resetAfterProbe` 时克隆）出发，用与规则相同的 `Board.makeMove` 逐手重放，
  得到 `0…total` 每手局面快照；迷雾模式下逐手记录红/黑各自在落子后能否看见落点（与实战 `visibleSquares` 同口径）。
  `frame(ply, perspective)` 输出棋盘快照、朝向、是否全揭示、该视角的雾格集合、上一步标记、可见的将军格、
  该步是否可见；`logRows(perspective)` 输出该视角棋谱；`caption(ply, perspective)` 输出现场说明。
- **棋盘视图（`BoardView`）**：新增 `showFrame(board, frame)` —— 运行时切换朝向（`setFlipped`，楚河汉界两套标签互换、
  雾层 / 选择 / 可走点 / 危险标记 / 将军光晕全部重建）、即时雾（`setFog(visible, true)`，瓦片不走淡入淡出）、
  无补间 `reconcile(board, true)`；新增 `fogTileCount` / `visiblePieceCount` / `faceUpCount` / `orientationFlipped`
  供验收探针读取实际画面。全视角复用 `over=true` 的半透明揭示语言（`REVEALED_ALPHA`）。
- **界面（`GameScene` + `GameViewModel`）**：复盘态顶部 132px 由回放控制条占据 ——
  第一行 `红方` / `黑方` / `全视角` 三个切换按钮 + `第 n / total 手`；第二行 `开局` / `上一步` /
  `▶ 播放·⏸ 暂停·▶ 重播` / `下一步` / `终局`；第三行着法说明（单行省略）。底部对局横幅与双方面板隐藏，
  棋谱面板撑满剩余高度并随当前步高亮 / 自动滚动（`setScrollOffset` 定位到当前行上方两行处）。
  `查看结算` / `？` / `菜单` / `新局` 保留。播放定时器 850ms / 步，终局自停；终局按播放先回开局；切视角不打断播放；
  上一步 / 下一步 / 开局 / 终局 / 打开结算 / 退后台 / 新局 / 场景关闭都会停表。
- **回放与结算 / 新局**：`openResult()` 在 `phase === 'review'` 时先 `restoreFinalBoard()`（玩家朝向、终局全揭示、
  无雾）并 `syncVm()` 还原玩家视角棋谱与托盘，再开结算；`enterReview()` 每次重建时间线并重置为终局 + 全视角；
  `startNewGame` / `resetAfterProbe` 清空回放状态并把棋盘朝向重置为玩家执色。
- **验收后门**：`window.__JIEQI__.replay()` 返回
  `{ active, ply, total, perspective, playing, flipped, fogTiles, visiblePieces, faceUpCount, caption, logRows, logOffset, logMaxOffset }`
  或 `null`；`state().flipped` 改为读取棋盘实际朝向（对局中等于玩家执黑，复盘中等于当前视角是否黑方）。

### 16.2 测试与浏览器实测

| 项 | 读数 |
| ---- | -- |
| 类型检查 | `pnpm run typecheck` 通过（0 错） |
| 单元测试 | `pnpm test` — **11 文件 / 185 条全过**；新增 `test/replay.test.ts` 11 条（标准 / 混斗 / 迷雾逐手快照与真实对局一致、越界钳制、悔棋后 6 手时间线、三视角朝向、迷雾不可见落子与棋谱缺行、迷雾将军可见性、吃暗子 / 吃暗車文案、混斗易主文案、非迷雾无雾、visibleSquares 与时间线一致） |
| Web 构建 | `pnpm run build` 通过：`dist/assets/index-C92e9WdC.js` 1,746.56 kB / gzip 473.26 kB；`dist/index.html` 3.53 kB |
| 专项浏览器验收 | `test/_scratch/replay-verify.mjs`（dev server，450×900@2x，**53 条检查 ALL PASS**）：真实点击 `resultReplay` / `replayPrev`×2 / `replayStart` / `replayNext` / `replayRed` / `replayBlack` / `replayFull` / `replayEnd` / `replayPlay`；标准局复盘（32 手）与迷雾局复盘（终局 14 手，红方视角 5/14 条棋谱、发现不可见落子「迷雾中落子 · 此视角不可见」，同手全视角说明为「黑 暗象七進九 · 翻出炮」）；播放 2.2s 后自动前进 ≥2 手、暂停后 1.1s 步数不变、播到终局自停并显示「终局」、终局播放先回开局、播放中切红方保持播放；复盘中途 `查看结算` 恢复玩家朝向终局盘（`replay()===null`），再进回放重置为终局全视角；播放中 `newGame(777)` 后新局朝向按玩家执色（player=red → flipped=false）且回放探针清空；backdoor / console 错误 0 |
| 四视口 UI 冒烟 | `pnpm test:ui`（自起 Vite dev server，4 视口真实鼠标全流程，含新增回放断言）：**4/4 PASS** — desktop 1280×900 54.9s、mobile 360×640 53.3s、390×844 53.0s、450×900 54.2s，全部 backdoor / console / page errors **0**。四个视口均在 `resultReplay` 后真实点击 `replayStart→0`、`replayNext→1`、`replayPrev→0`、`replayBlack/Red/Full`（校验 `perspective` 与 `flipped`）、`replayEnd→1`，随后 `resultButton→resultAgain` 流程照常通过。**0 手认输局**（悔棋回开局后认输）在第一轮冒烟中于 390×844 / 450×900 实际出现并暴露了 `replayPlay` 未禁用与断言过严；修复后脚本对 `total===0` 断言 `ply=0 / perspective=full / logRows=0` 并跳过步进；最终一轮四视口均为 ≥3 手局，走完完整步进断言 |
| 截图 | `docs/screenshot-replay-red.png` / `-black.png` / `-full.png`（标准局第 11 / 48 手，600×1200，由真实浏览器 900×1800@2x 截屏压缩）；`docs/screenshot-replay-fog-red.png` / `-fog-full.png`（迷雾局第 2 / 23 手红方视角 vs 全视角） |

**浏览器验收中修掉的问题**

- 回放控制条第二行 5 个按钮最初带 `◀◀ 开局` / `下一步 ▶` 等符号文案，4 个汉字的自然宽度把「终局」挤出 450 设计宽度；
  改为纯文字 `开局 / 上一步 / 下一步 / 终局` + 仅播放键带 `▶/⏸`，五个按钮等宽贴合。
- 棋谱自动跟随最初用 `children.getByName('logScroll')` 查找 ScrollView 返回 null（ScrollView 不在可命名查找路径上），
  且进入复盘的首帧棋谱视口尚未完成布局；改为在 `buildBottom` 直接保存 `ScrollView` 引用，并在 `scrollLogToCurrent`
  立即应用后追加 60ms 的延时重定位（回调读取当前步，不会回滚到旧步骤）。复验 `logOffset === logMaxOffset`（终局）/ `0`（开局）。
- 0 手认输局（悔棋回开局后认输）复盘时总时长为 0：`replayPlay` 增加 `total<=0` 禁用；`test:ui` 对 0 手局单独断言
  空时间线（最终 4/4 视口的实测局均 >0 手，走了完整步进断言）。
- 从黑方视角复盘直接 `newGame()` 复用同一 `BoardView` 时朝向会沿用黑方视角；`startNewGame` / `resetAfterProbe`
  显式 `board.setFlipped(player === 'black')`，浏览器专项验收覆盖（player=red → flipped=false）。

### 16.3 签名 APK（1.9.0 / versionCode 29）

```
./build-android-release.sh
./scripts/verify-release.sh release/jieqi-1.9.0-release.apk --expect-version 1.9.0 --expect-code 29
```

| 读数 | 值 |
| ---- | -- |
| 产物 | `release/jieqi-1.9.0-release.apk`，**18,027,175 B（17.19 MB）** |
| SHA-256 | `b1162e0f4f147ba013d94685237756af24f4932f899e7d7b958a3c34aba5ee09` |
| badging | `com.jieqi.game`、versionName **1.9.0**、versionCode **29**、minSdk 24 / target 35、应用名 揭棋 |
| 签名 | V2 通过，1 个签名者，证书 SHA-256 `b0ec2bcd45f35795709a390e248c2931a40304552a654c4b91cb3a89ba1089c9`（与 1.8.0 同一把密钥） |
| 包内核对 | `assets/www` 23 项；`assets/www/assets/index-C92e9WdC.js` 1,746,569 B（已确认包含「复盘回放 / 迷雾中落子 / 此视角不可见 / 全视角 / 重播」等 1.9 文案）；`cordova/config.xml` 由脚本按 `package.json` 重写为 1.9.0 / 29；`verify-release.sh` **PASS** |

### 16.4 Android 模拟器实测（AVD `pmvvm_api36`，最终 APK）

`adb install -r release/jieqi-1.9.0-release.apk` → Success；冷启动 `am start -W` Status ok / TotalTime 2447 ms，
`mCurrentFocus` 为 `com.jieqi.game/.MainActivity`。随后经 `adb forward tcp:9333 localabstract:webview_devtools_remote_8142`
接 WebView 页面调试协议，以真实触摸事件（`Input.dispatchTouchEvent`）与硬件返回键驱动已安装 APK（`test/_scratch/apk-emulator-replay.mjs`）：

| 检查 | 结果 |
| ---- | -- |
| 版本 / 首次引导 | 页面报告 version **1.9.0**；真实触摸 `tutorialClose` 关闭首次引导，抵达开始页 |
| 对局与入口 | `startGame('standard')` → `newGame(20261227)` → 8 次 `aiPly('easy')`（模拟器 WebView 上共 16 手，26.8s）→ 认输 → 结算；真实触摸 `resultReplay` 进入复盘 |
| 回放打开 | `{active:true, ply:16, total:16, perspective:'full', flipped:false, fogTiles:0, faceUpCount:26, visiblePieces:26}` |
| 步进 | 真实触摸 `上一步`×2 → 14；`开局` → 0（说明「开局布阵 · 红方先行」）；`下一步` → 1 |
| 三视角 | `红方` → perspective red / flipped false / 明子 3 of 32（未翻开的保持暗面）；`黑方` → perspective black / 棋盘翻转 / `state().flipped===true`；`全视角` → full / flipped false / 全部明子 |
| 自动播放 | `终局` → 16；`播放` → 立即回 0 且 playing=true；2.4s 后 ply=3 且仍在播放；`暂停` → playing=false，1.2s 后仍为 4 |
| 硬件返回键 | 复盘（暂停在第 4 手）按返回 → 结算面板，`replay()===null`；再按返回 → 重新进入复盘并重置为终局 16/16、全视角、未播放 |
| 运行错误 | 后门收集 0 条；CDP `Runtime.exceptionThrown` / console error 0 条 |

**边界**：模拟器为软件 GPU，不代表真机帧率 / 触感；本轮未在实体手机上安装。回放棋谱行本身不可点击跳转
（跳转由 开局 / 上一步 / 下一步 / 终局 / 播放 完成）；红/黑视角展示的是该方在当时所见（终局按全视角查看全部暗子）；
打包与镜像配置同 1.8.0（仓库外 `~/.gradle/init.d/jieqi-mirror.gradle` 不属于提交内容）。下一版 versionCode 从 **30** 起。

## 17. 1.10.0 — 局域网 / 蓝牙联机对战（2026-12-27）

### 17.1 做了什么

- **协议与信任模型**（`src/net/`，纯 TS，零 Phaser / DOM）：NDJSON 帧（上限 64 KiB、逐字段严格校验）；
  房主权威 `JieqiGame` + 客机影子 `JieqiGame`；脱敏发牌（暗子 `kind` 永不上网，混斗颜色改为半场占位色）；
  `redactEventFor` 让吃暗子的真值只到吃子方；客机 `apply(move, observed)` 本地重算并核对
  合法着法数 / 回合 / 将军 / 易主 / 一骑讨 / 终局 / 吃子形状，不一致或 intent 被拒即 `syncRequest → state` 重建。
- **终局 commit-reveal**：`welcome.commit = SHA-256("jieqi-commit-v1|hostNonce")`；`hello.guestNonce`；
  种子由双方 nonce 经 SHA-256 推出；终局 `final = {result, hostNonce, finalKey}`；客机校验 commit、重建
  `JieqiGame`、重放全谱、核对终局 Zobrist 键与结果后才采用全量真相棋局；失败时保留影子棋局并在结算面板
  明示。房主侧 `verification = 'host'`，客机成功 `'ok'`、失败 `'failed'`。
- **双端会话**（`session.ts` / `host.ts` / `guest.ts`）：`join → refuse / welcome → hello → start`；
  `intent(id, kind, ply, move)` 校验顺序为 阶段 → 客机行棋 → 手数 → `isSelectable` → `apply`；
  `reject(stale|notYourTurn|illegal|gameOver)` + 客机自动重同步；`over`、`state`、`syncRequest`；
  `rematchOffer/Accept/Decline` 在同一连接上重新握手并交换执色；`ping/pong` 心跳 5s、超时 20s；
  `bye`；前台恢复即同步。客机掉线 / 超时 → 房主判胜（「对方已断开，超时判负」）；房主断开 → 客机如实提示；
  中途退出按认输处理。会话全部可注入 `MemoryEndpoint` / 内存传输单测。
- **原生传输**：`cordova-plugins/jieqi-link`（`JieqiLinkPlugin.java` + `LineConnection.java`）——TCP 44721
  （被占用回退临时端口并在 `startLanHost` 结果回传真实端口）、UDP 44722 发现应答 / 广播探测（1.2s）、
  蓝牙经典 RFCOMM（固定 UUID，服务名 `JieQi`，仅已配对设备）、`btStatus / btRequestPermissions /
  btRequestEnable / btRequestDiscoverable / btOpenSettings / startBtHost / joinBt`；Android 12+ 运行时权限
  `BLUETOOTH_CONNECT` / `BLUETOOTH_ADVERTISE`，不申请 `BLUETOOTH_SCAN`；按连接 id 分发事件，支持同时
  在途的多个敲门者（协议层回 `busy`）。
- **适配与界面**：`src/platform/link.ts`（原生桥，缓存 `claimClient` 之前先到的消息）与 `link-dev.ts`
  （仅开发模式动态加载的 BroadcastChannel 模拟）；`OnlineLobbyScene`（选择方式 → 房主配置 → 等待 / 加入
  局域网 / 加入蓝牙，含「怎么联机」说明、自动扫描、手动 `IP:端口`、已配对设备、加入请求接受 / 拒绝、
  蓝牙权限 / 开关 / 可被发现）；开始页新增「联机对战」；`GameScene` 接入联机管线（串行动画队列、
  `playOnline`、重同步、断线提示、再来一局、结算文案、战绩隔离）；`GameViewModel` 增加
  `online / linkKind / awaitingHost` 与「对手」文案。
- **构建与验收工具**：构建脚本每次重装本地插件；`verify-release.sh` 增加权限 / `BLUETOOTH_SCAN` 缺席 /
  dex 类检查与 1.10 文案；新增 `scripts/ui-online-smoke.mjs`；后门增加 `state().online` 与 `lobby()`；
  版本 1.10.0 / versionCode 30。

### 17.2 测试与浏览器实测

| 检查 | 结果 |
| --- | --- |
| `pnpm run typecheck` | 通过，0 错误 |
| `pnpm test` | **18 文件 / 224 条全部通过**（原 185 + 新 39：`net-commit` 4 · `net-protocol` 4 · `net-discovery` 4 · `net-shadow` 10 · `net-session` 13 · `app-version` 2 · `online-viewmodel` 2） |
| 影子引擎随机整局 | `net-shadow` 对 标准 / 混斗 / 迷雾 × 客机红 / 黑 各跑一整局：逐手合法着法数、回合、将军、一骑讨、吃子、终局与权威完全一致；`verifyFinal` 正确拒绝改 nonce / 改棋谱 / 改 finalKey / 改结果 |
| 双端会话（内存链路） | `net-session` 13 条：三模式 × 房主红 / 黑整局；非法 / 非本方回合 / 旧手数 intent 被拒且不改变棋局；伪造 `move` 判协议错误并判房主胜；版本不符 / 拒绝加入 / 房间占用；双方认输；断线；同步；静默客机超时；互发心跳保持在线；双向再来一局与换色 |
| `pnpm run build` | 通过；`dist/assets/index-BKkiG3M8.js` 1,858.68 kB（gzip 503.80 kB），生产包**不含** `jieqi-dev-lan` 开发传输 |
| `pnpm test:ui`（4 视口回归） | **4/4 PASS**：desktop 1280×900、mobile 360×640、390×844、450×900；每视口 17–18 张截图，backdoor / console / page 错误均为 0；人机流程、复盘、再来一局、迷雾等原有断言全部保持 |
| `pnpm test:ui:online`（开发链路双页） | **PASS — 26 条检查**（390×844，host / guest 两个独立页面，真实鼠标点击）：开始页「联机对战」→ 大厅 → 房主选混斗创建 → 客机发现并加入 → 房主接受 → 双端开局（角色 / 传输 / 执色相反 / 玩法一致 / 红先 / 影子合法着法数一致）→ 双方交替走 6 手且手数、回合一致 → 客机认输 → 双端结算一致、客机 `verification === 'ok'`、房主 `'host'` → 房主发起再来一局、客机接受 → 执色互换、验证重置 `'pending'`、新局走 2 手 → 客机菜单退出按认输、房主判胜并看到对方离开 → 双端本地战绩 0 → 0 页面 / 控制台错误；截图存 `/tmp/jieqi-online-smoke-final` |
| 文档截图 | `docs/screenshot-online-lobby.png` / `screenshot-online-rooms.png` / `screenshot-online-result.png`（上述冒烟取帧） |
| CI | `.github/workflows/ci.yml` 的 UI job 在四视口冒烟后追加 `pnpm test:ui:online`，并上传 `ui-online-out` 截图产物（保留 7 天） |

### 17.3 集成过程中修掉的问题

1. **原生插件 Java 编译失败**：`discoverRooms` 调用 `JSONObject.put("rooms", …)` 抛出受检 `JSONException`
   而签名只声明 `throws IOException`；补 `throws IOException, JSONException`（`discoverLan` 的 `Runnable`
   外层 `catch (Exception)` 统一回 `E_DISCOVERY`）。
2. **`verify-release.sh` 的 dex 检查在 `set -o pipefail` 下误报**：`unzip -p … | grep -aq` 中 `grep -q`
   命中即退出导致 `unzip` 收到 SIGPIPE（141），整条管道判失败；改为 `grep -a -c` 读完整个 dex 再比较计数。
   同类修正：检查字符串从外层类描述符改为子串 `com/jieqi/link/JieqiLinkPlugin`（dex 里真正存在的形态是
   匿名内部类 `Lcom/jieqi/link/JieqiLinkPlugin$N;` 与源码名串）。
3. **大厅页脚溢出**：最初页脚说明文字在 450 设计宽度下被面板裁切；改为短版本标识 `揭棋联机 · v1.10.0`，
   并把联机步骤移入「怎么联机」说明面板。
4. **离线「等待对手」提示措辞**：`COLOR_NAME` 自带「方」字导致「执红方先行」；联机回合提示改为显式
   `红 / 黑 + 方`，`online-viewmodel` 单测钉住文案。
5. **联机冒烟脚本自身两处问题**（不是产品缺陷）：起步回合断言误把「红先」写成等于客机执色（房主随机
   执子为红时必挂）；换色后再来一局里客机退出按认输，胜方应是**换色后的房主执色**而非常量。均已改为按
   当前会话执色断言，并连跑通过。
6. **测试种子来源**：`net-shadow` 的整局与篡改用例最初用固定种子建局却给 `verifyFinal` 随机 nonce，必然
   重放非法；改为先抽 nonce、由 `deriveDealSeed(hostNonce, guestNonce)` 建局，与线上流程一致。

### 17.4 签名 APK（1.10.0 / versionCode 30）

```bash
./build-android-release.sh --skip-web     # 先 pnpm run build；脚本每次重装本地插件
./scripts/verify-release.sh release/jieqi-1.10.0-release.apk --expect-version 1.10.0 --expect-code 30
```

| 项目 | 结果 |
| --- | --- |
| 文件 | `release/jieqi-1.10.0-release.apk` — 18,068,783 B（17.23 MB） |
| SHA-256 | `cb74f98c5e530b0385c27ecfdca8dbc5f80409de2987c5526a797e09c5a666db` |
| badging | versionName **1.10.0** / versionCode **30** / package `com.jieqi.game` |
| 签名 | V2 有效；证书 `CN=JieQi, OU=Games, O=JieQi, L=Guangzhou, ST=Guangdong, C=CN`，SHA-256 `b0ec2bcd…89c9`（与 1.7–1.9 同证书） |
| 权限 | `INTERNET`、`ACCESS_NETWORK_STATE`、`BLUETOOTH`（maxSdk 30）、`BLUETOOTH_CONNECT`、`BLUETOOTH_ADVERTISE` 均在；**无** `BLUETOOTH_SCAN` |
| 原生插件 | `com/jieqi/link/JieqiLinkPlugin` 已编译进 `classes.dex`；`cordova/config.xml` 由脚本重写为 1.10.0 / 30 |
| 包内 web | `assets/www` 25 项；`index.html` 3,530 B；`assets/www/assets/index-BKkiG3M8.js` 1,858,687 B；版本串 `1.10.0` 与「揭棋 / 标准 / 混斗 / 迷雾 / 联机对战 / 局域网对战 / 蓝牙对战」全部命中 |
| 结论 | `verify-release.sh` **PASS** |

### 17.5 Android 模拟器实测（API 36 / AVD `pmvvm_api36` / 1080×2400）

安装最终签名 APK（`adb install -r`），经 WebView devtools 原始 CDP 驱动真实触摸，并配合宿主机
`adb forward` 上的**原始 TCP 客机**（独立 Node `net.Socket`）实测原生传输：

| # | 检查 | 结果 |
| --- | --- | --- |
| 1 | WebView `version` 报告 1.10.0；开始页出现「联机对战」 | 通过 |
| 2 | 开始页到达（首次引导用真实触摸关闭） |
| 3 | 原生插件桥存在全部 14 个方法（`watch / startLanHost / discoverLan / joinLan / send / dropPeer / stop / btStatus / btRequestPermissions / btRequestEnable / btRequestDiscoverable / btOpenSettings / startBtHost / joinBt`） | 通过 |
| 4 | 蓝牙状态回包结构正确（模拟器：`available:true, enabled:false, permission:"missing", devices:[]`） | 通过 |
| 5 | 开始页 → 联机大厅（真实触摸），检测到 `lanSupported / btSupported` 均为真 | 通过 |
| 6 | 房主选混斗、强制执红、创建 LAN 房间；等待页显示本机 IPv4 端点 `10.0.2.15:44721` / `10.0.2.16:44721` | 通过 |
| 7 | 原生 UDP 发现（同机）返回 2 个房间，载荷 `{app:"jieqi", proto:1, port:44721, mode:"mixed", name:"揭棋房间"}` | 通过 |
| 8 | 宿主机原始 TCP 客机连接 `adb forward tcp → tcp:44721`，发 `join`；房主大厅弹出加入请求（真实触摸「接受」） | 通过 |
| 9 | 客机收到 `welcome`：64 位 hex commit、`mode:"mixed"`、`hostColor:"red"` | 通过 |
| 10 | 客机发 `hello(guestNonce)` 后收到 `start`：`yourColor:"black"`、30 枚暗子、**隐藏子无 `kind` 字段**、混斗颜色均为半场占位色 | 通过 |
| 11 | 房主经大厅交接进入对局：角色 `host`、模式 `mixed`、执红且轮到自己、无忙碌态 | 通过 |
| 12 | 真实触摸点选起点 / 终点走子：客机经 TCP 收到脱敏 `move`（seq 1、`color:"red"`、`wasHidden:true`、含 `revealedKind`）；房主棋盘 ply=1 | 通过 |
| 13 | 真实触摸「认输 → 确定」：客机收到 `over`（winner black / kind resign）与 `final` 披露（32 位 hex `hostNonce` + 整数 `finalKey.h1/h2`） | 通过 |
| 14 | 房主结算面板出现（`resultAgain` 可点），`online.verification === "host"` | 通过 |
| 15 | 「返回菜单」回到开始页，客机收到 `bye` 或连接关闭；本地人机战绩 0 → 0 不变 | 通过 |
| 16 | 蓝牙入口：选蓝牙 → 创建配置页在未授权 / 未开启状态下拒绝建房（步骤留在 `hostConfig`） | 通过 |
| 17 | 硬件返回键逐级退栈 → 回到开始页 | 通过 |
| 18 | 全程页面异常 / 控制台错误 0 条 | 通过 |

截图（`adb exec-out screencap`，WebView 的 `Page.captureScreenshot` 抓不到 WebGL 合成层）：本机等待页、
加入请求、混斗对局与结算面板均正常；大厅页脚为 `揭棋联机 · v1.10.0`。

### 17.6 边界与未覆盖项

- **模拟器没有第二台物理蓝牙设备**：RFCOMM 服务端 / 客户端、运行时权限、允许被发现、已配对列表的代码路径
  已随 APK 编译并接线，权限与门控在模拟器上验证（`available:true / enabled:false / permission:"missing"`），
  但**未在两台真机之间完成一次真实蓝牙对局**；局域网在模拟器上以「UDP 本机发现 + 宿主机原始 TCP 客机」
  验证了原生套接字与握手/广播/披露全链路，**未在两台物理手机上实测**。双页开发链路（BroadcastChannel）
  完整跑通了包含整局走子、认输、再来一局、退出的 26 条检查。
- **联机信任边界**：房主是唯一权威，局中可作恶（给错公开结果）；终局 commit-reveal 仅防「终局改谱 / 换种子」，
  不防房主从一开始就按错误规则行棋；迷雾模式沿用单机信任边界，不作为防作弊对局环境。
- **范围外**：局中重连、观战、聊天、和棋、悔棋、提示；BLE；跨网段 / 互联网；自动更新。

## 18. 1.10.1 — Android 签名密钥轮换（2026-12-29）

### 18.1 背景

GitGuardian 告警指出公开仓库历史中存在 Android keystore 与默认口令。旧密钥（证书 SHA-256
`b0ec2bcd…89c9`）已作废；新生成 RSA 4096 密钥并改用 256-bit 随机口令，keystore 与口令保存在仓库外
`~/.config/jieqi-signing/`（600 权限）。仓库全部 36 个提交已重写并 force-push，全新克隆验证历史无
keystore/口令残留；GitHub 旧 SHA 缓存视图仍需联系 GitHub Support 清除。本版本功能与 1.10.0 相同，
仅提升版本号并用新密钥重新签名；新旧证书不兼容，旧版用户需卸载重装（本地战绩随卸载清除）。

### 18.2 签名 APK（1.10.1 / versionCode 31）

```bash
./build-android-release.sh
EXPECT_CERT_SHA256=76293735d6c5f81ff2a77eb40c8ca97d7f386dd597442d5c5ad3eb4adb064fa9 \
  ./scripts/verify-release.sh release/jieqi-1.10.1-release.apk --expect-version 1.10.1 --expect-code 31
```

| 项目 | 结果 |
| --- | --- |
| 文件 | `release/jieqi-1.10.1-release.apk` — 18,068,783 B（17.23 MB） |
| SHA-256 | `e06169ba53373777c481b09ee250d3da47e54a15fa7efa7f22553cd28f9872d5` |
| badging | versionName **1.10.1** / versionCode **31** / package `com.jieqi.game` / minSdk 24 / targetSdk 35 |
| 签名 | V2 有效，1 个签名者；证书 SHA-256 `76293735d6c5f81ff2a77eb40c8ca97d7f386dd597442d5c5ad3eb4adb064fa9`（新密钥，与旧证书 `b0ec2bcd…89c9` 不同） |
| 权限 | `INTERNET`、`ACCESS_NETWORK_STATE`、`BLUETOOTH`（maxSdk 30）、`BLUETOOTH_CONNECT`、`BLUETOOTH_ADVERTISE` 均在；**无** `BLUETOOTH_SCAN` |
| 原生插件 | `com/jieqi/link/JieqiLinkPlugin` 已编译进 APK |
| 包内 web | `assets/www` 25 项；`index.html` 3,530 B；`assets/www/assets/index-B2CyyQmP.js` 1,858,687 B；版本串 `1.10.1` 与「揭棋 / 标准 / 混斗 / 迷雾 / 联机对战 / 局域网对战 / 蓝牙对战」全部命中 |
| 结论 | `verify-release.sh` **PASS** |

### 18.3 检查与修复

- `pnpm run typecheck` 通过；`pnpm test` 18 文件 / 224 条全绿。
- 校验时发现 `scripts/verify-release.sh` 的 `EXPECT_CERT_SHA256` 比对使用 Bash 4 的 `${digest,,}`，
  macOS 自带 Bash 3.2 报 `bad substitution`；改为 `tr '[:upper:]' '[:lower:]'` 后复跑通过。
- 本轮未改业务代码，仅版本元数据/文档/校验脚本/签名；未重跑 UI 冒烟，沿用 1.10.0 验收记录。

## 19. 1.10.2 — 真机反馈：蓝牙联机加固与发热优化（2026-12-31）

### 19.1 背景

1.10.1 发布后群聊真机反馈：局域网联机可用（一部手机断网开热点、另一部连接热点也能局域网联机），
蓝牙联机连不上，联机对局后手机偏烫。此前 1.10.0/1.10.1 的蓝牙仅验证过编译、权限与门控，未在两台
真机之间完成 RFCOMM 对局。

### 19.2 改动

- **蓝牙 RFCOMM 加固**（`cordova-plugins/jieqi-link/src/android/com/jieqi/link/JieqiLinkPlugin.java`）：
  - 客机 `joinBt` 三级回退：安全 RFCOMM + SDP → 不安全 RFCOMM + SDP → 反射 `createRfcommSocket(1)`；
    每次尝试由 `connectWithTimeout` 限制 8 秒（超时关闭 socket 后进入下一级）。
  - 连接前检查 `getBondState() == BOND_BONDED`，未配对返回 `E_BT_NOT_PAIRED`；`describeLinkError`
    新增 `E_BT_NOT_PAIRED` / `E_BT_HOST` 的中文提示。
  - 房主 `startBtHost`：`accept()` 偶发异常不再关闭监听套接字（原 `isClosedQuietly` 会顺手关闭并静默退出）；
    监听循环用 `btGeneration` 与 `btListening` 标记，取消/重启房间时旧循环干净退出。
  - 大厅：蓝牙连接失败后刷新已配对设备；Android 回到前台且停在蓝牙加入页时自动刷新已配对列表。
- **发热优化**（`src/main.ts`）：Android 原生构建（能检测到原生 link 插件时）给 Phaser 设
  `fps: { target: 30, limit: 30 }`；`render.preserveDrawingBuffer` 改为仅 `import.meta.env.DEV` 为真
  （生产构建关闭，避免每帧保留/拷贝 WebGL 后台缓冲）。Web 开发/冒烟环境不变（60fps、保留缓冲）。
- 版本 1.10.2 / versionCode 32；`CHANGELOG.md` / `README.md` / `test/app-version.test.ts` 同步更新。

### 19.3 检查

| 检查 | 结果 |
| --- | --- |
| `pnpm run typecheck` | 通过，0 错误 |
| `pnpm test` | **18 文件 / 224 条全部通过** |
| `pnpm run build` | 通过；`dist/assets/index-DFSPWqvg.js` 1,859.12 kB（gzip 503.99 kB） |
| 插件 Java 编译 | `./gradlew :app:compileReleaseJavaWithJavac` 通过（仅过时 API 提示） |
| `./build-android-release.sh` | 成功，生成并签名 `release/jieqi-1.10.2-release.apk` |
| `verify-release.sh --expect-version 1.10.2 --expect-code 32` | **PASS** |

### 19.4 签名 APK（1.10.2 / versionCode 32）

| 项目 | 结果 |
| --- | --- |
| 文件 | `release/jieqi-1.10.2-release.apk` — 18,070,127 B（17.23 MB） |
| SHA-256 | `a466ce03c26cfa15eb795926edb077dec9f16a3194e9fcdf80fdfa09df0bb171` |
| badging | versionName **1.10.2** / versionCode **32** / package `com.jieqi.game` |
| 签名 | V2 有效，1 个签名者；证书 SHA-256 `76293735d6c5f81ff2a77eb40c8ca97d7f386dd597442d5c5ad3eb4adb064fa9`（与 1.10.1 相同，可直接覆盖安装） |
| 权限 | `INTERNET`、`ACCESS_NETWORK_STATE`、`BLUETOOTH`（maxSdk 30）、`BLUETOOTH_CONNECT`、`BLUETOOTH_ADVERTISE`；无 `BLUETOOTH_SCAN` |
| 原生插件 | `com/jieqi/link/JieqiLinkPlugin` 已编译进 APK（含本轮加固） |
| 包内 web | `assets/www` 25 项；`index.html` 3,530 B；`assets/www/assets/index-DPQyOSX8.js` 1,859,126 B；版本串 `1.10.2` 与联机文案全部命中 |
| 结论 | `verify-release.sh` **PASS** |

### 19.5 边界

- 本轮没有第二台真机可做 RFCOMM 复测：三级回退与未配对提示已编译进包，但真实蓝牙对局仍需群友用
  1.10.2 真机验证（安全套接字握手失败 / SDP 缓存问题是真机「连不上」的已知高发原因）。
- 发热优化未做真机温度量化；30fps 上限只作用于 Android 原生构建，Web 开发构建保持 60fps。
- 本轮未重跑 `test:ui` / `test:ui:online`（渲染配置改动仅影响原生构建，Web 冒烟路径不变）。

## 20. 1.11.1 — 真机反馈：蓝牙建房监听加固（2026-12-31）

### 20.1 背景

1.11.0 发布后群聊真机反馈：手机蓝牙「创建房间」报「蓝牙房间监听失败：请关闭蓝牙后再试，或者改用
局域网联机」。该提示由 `E_BT_HOST` 产生，源头是原生插件 `startBtHost` 调用
`listenUsingRfcommWithServiceRecord` 抛出的异常（Android 13+ 为 `IOException("Error: <errno>")`，
常见于蓝牙刚开启、上一间房刚关闭或协议栈瞬时拒绝）。原实现一次失败就直接报错，且不保留底层
异常信息。

### 20.2 改动

- `cordova-plugins/jieqi-link/src/android/com/jieqi/link/JieqiLinkPlugin.java`：
  - `startBtHost` 监听改为最多 6 次尝试，间隔 250 / 400 / 700 / 1100 / 1500 ms 退避；偶数次用
    安全 RFCOMM、奇数次用不安全 RFCOMM（客机端本就依次尝试两种连接方式）。
  - `SecurityException` 归类为 `E_BT_PERM`，尝试过程中蓝牙被关闭返回 `E_BT_OFF`；全部失败时
    `E_BT_HOST` 消息为 `异常类: 消息`（如 `IOException: Error: -1`），并以 tag `JieQiLink` 写 logcat。
  - 取消房间仍由 `btGeneration` 立即中止重试与监听循环。
- `src/platform/link.ts`：`E_BT_HOST` 提示带上底层错误详情（括号内），并说明需开启蓝牙、允许
  「附近设备」权限。
- `src/scenes/OnlineLobbyScene.ts`：蓝牙建房失败后刷新蓝牙状态；错误文案 `maxLines` 3 → 4。
- `test/link-error.test.ts`：新增 4 条 `describeLinkError` 蓝牙错误码测试。
- 版本 1.11.1 / versionCode 34；`package.json`、`cordova/config.xml`、`test/app-version.test.ts`、
  `README.md`、`CHANGELOG.md` 同步。

### 20.3 检查

| 检查 | 结果 |
| --- | --- |
| `pnpm run typecheck` | 通过，0 错误 |
| `pnpm test` | **20 文件 / 234 条全部通过** |
| 插件 Java 编译 | `./gradlew :app:compileReleaseJavaWithJavac` 通过（仅过时 API 提示） |
| `pnpm run build` | 通过；`dist/assets/index-BbJ2uoCD.js` 1,864,552 B |
| `./build-android-release.sh` | 成功，生成并签名 `release/jieqi-1.11.1-release.apk` |
| `verify-release.sh --expect-version 1.11.1 --expect-code 34` | **PASS** |
| `pnpm test:ui:online` | **PASS**，26 项检查，双页面无控制台错误 |

### 20.4 签名 APK（1.11.1 / versionCode 34）

| 项目 | 结果 |
| --- | --- |
| 文件 | `release/jieqi-1.11.1-release.apk` — 18,277,519 B（17.43 MB） |
| SHA-256 | `45d7fb4d259f56e3957e2bcd50e6f0a9ff59c12ac04854b0649f6dcba1a52373` |
| badging | versionName **1.11.1** / versionCode **34** / package `com.jieqi.game` |
| 签名 | V2 有效，1 个签名者；证书 SHA-256 `76293735d6c5f81ff2a77eb40c8ca97d7f386dd597442d5c5ad3eb4adb064fa9`（与 1.11.0 相同，可直接覆盖安装） |
| 权限 | `INTERNET`、`ACCESS_NETWORK_STATE`、`BLUETOOTH`（maxSdk 30）、`BLUETOOTH_CONNECT`、`BLUETOOTH_ADVERTISE`；无 `BLUETOOTH_SCAN` |
| 原生插件 | `com/jieqi/link/JieqiLinkPlugin` 已编译进 APK，含 `listenUsingInsecureRfcommWithServiceRecord` 兜底与重试日志串 |
| 包内 web | `assets/www` 31 项；`index.html` 3,530 B；`assets/www/assets/index-BbJ2uoCD.js` 1,864,552 B；新提示文案与版本串 `1.11.1` 均命中 |
| 结论 | `verify-release.sh` **PASS** |

### 20.5 边界

- 本机无第二台真机，蓝牙 RFCOMM 重试与兜底逻辑只经过编译与静态检查（APK 内已确认包含相关
  符号和文案），仍需群友用 1.11.1 真机复测；若仍失败，大厅提示括号内会显示底层 `IOException: Error: N`
  错误码，便于继续定位。
- Web 端行为不变（仍为开发模式 BroadcastChannel 联机）；蓝牙相关改动只影响 Android 原生构建。

## 21. 1.11.2 — 真机反馈：局域网联机「接受」无反应修复（2026-12-31）

### 21.1 背景

1.11.1 发布后群聊真机反馈：局域网联机时，客机加入后房主点了「接受」有时没有反应。
对照大厅 / 会话 / 原生桥代码定位到两处叠加的根因：

1. **客机连接 id 复用**：`JieqiLinkPlugin` 每条客机连接都用固定 id `client`；`link.ts` 的
   `NativeChannel` 把未知 id 的 `closed` 事件存入 `closedEarly`，下一次 `claimClient('client')`
   会把它当成新连接的关闭事件立刻抛出。于是「上一局/上一次失败后再次加入」时：原生 TCP 已连上、
   `join` 也已发给房主（房主已看到加入请求），客机 JS 却立刻把新 transport 判为已断开；房主点
   「接受」后 welcome 发到一个已无监听者的会话，卡在「正在与对方握手…」。
2. **握手无重传、无超时**：welcome / hello / start 任一步丢帧（桥接层乱序或生命周期切换）后，
   双方只靠心跳保活连接，不推进握手，房主永远停在「正在与对方握手…」，客机停在「已连接，等待
   房主确认…」。

### 21.2 改动

- `cordova-plugins/jieqi-link/src/android/com/jieqi/link/JieqiLinkPlugin.java`：客机连接改为
  唯一 id `client-N`，`joinLan` / `joinBt` 成功回调返回 `{ id }`；新客机连接注册时关闭上一条
  未清的客机连接；连接关闭时清理 `activeClientId`。
- `src/platform/link.ts`：`claimClient(kind, id)` 按原生返回的唯一 id 建 transport；`peer`
  事件到达时回放先到的 `message` 缓冲（房主不再可能丢 `join`）；`NativeTransport.send` 的
  原生拒绝改为立即 `emitClose`，不再吞掉发送失败；`stopAll` 清空缓冲表。
- `src/net/host.ts` / `src/net/guest.ts`：握手重传与超时——welcome / hello 每 1.5 秒用同一
  commit / nonce 重传，最多 5 次（约 9 秒）后丢弃并报「对方长时间没有回应」/「房主长时间没有
  回应，请重新加入。」；房主在 `playing` / `over` 收到重复 hello（nonce 相同）时重发同一份
  `start`；客机对重复 welcome / start 幂等；`HostSession.acceptJoin()` 返回 boolean（没有可
  接受的请求或 welcome 写失败时为 false），握手期间可查询 `awaitingHello`；重来一局握手同样
  接入重传/超时。
- `src/scenes/OnlineLobbyScene.ts`：点「接受」若未真正进入握手则展示错误而不是停在「正在握手」；
  等待客机时返回会回收会话并作废在途连接（`flowToken`）；大厅接入前后台 `setForeground`；
  新加入请求清空旧错误。
- 测试：新增 `test/net-handshake.test.ts`（7 条）与 `test/platform-link.test.ts`（3 条）。
- 版本 1.11.2 / versionCode 35；`package.json`、`cordova/config.xml`、`test/app-version.test.ts`、
  `README.md`、`CHANGELOG.md` 同步。

### 21.3 检查

| 检查 | 结果 |
| --- | --- |
| `pnpm run typecheck` | 通过，0 错误 |
| `pnpm test` | **22 文件 / 244 条全部通过** |
| `pnpm test:ui` | **4/4 视口 PASS**（desktop + 3 mobile，0 错误） |
| `pnpm test:ui:online` | **PASS**，26 项检查，双页面无控制台错误 |
| 插件 Java 编译 | `./gradlew :app:compileReleaseJavaWithJavac` 通过（仅过时 API 提示） |
| `./build-android-release.sh` | 成功，生成并签名 `release/jieqi-1.11.2-release.apk` |
| `verify-release.sh --expect-version 1.11.2 --expect-code 35` | **PASS** |

### 21.4 签名 APK（1.11.2 / versionCode 35）

| 项目 | 结果 |
| --- | --- |
| 文件 | `release/jieqi-1.11.2-release.apk` — 18,279,031 B（17.43 MB） |
| SHA-256 | `09aeda98e51bcfe15e78dd13433bbaebb0f1fbe170bb776b9002f3d53d6eb00b` |
| badging | versionName **1.11.2** / versionCode **35** / package `com.jieqi.game` |
| 签名 | V2 有效，1 个签名者；证书 SHA-256 `76293735d6c5f81ff2a77eb40c8ca97d7f386dd597442d5c5ad3eb4adb064fa9`（与 1.11.x 相同，可直接覆盖安装） |
| 权限 | `INTERNET`、`ACCESS_NETWORK_STATE`、`BLUETOOTH`（maxSdk 30）、`BLUETOOTH_CONNECT`、`BLUETOOTH_ADVERTISE`；无 `BLUETOOTH_SCAN` |
| 原生插件 | `com/jieqi/link/JieqiLinkPlugin` 已编译进 APK，dex 内含唯一客机连接 id 前缀 `client-` |
| 包内 web | `assets/www` 31 项；`index.html` 3,530 B；`assets/www/assets/index-Cf69DD6G.js` 1,868,636 B；版本串 `1.11.2` 与「对方长时间没有回应」文案命中 |
| 结论 | `verify-release.sh` **PASS** |

### 21.5 边界

- 本机无第二台真机，唯一 id 与重传/超时逻辑由单测（丢帧、乱序、旧 closed 事件）与双页面联机
  冒烟覆盖，真实 Wi-Fi 两台手机仍待群友用 1.11.2 实测确认。
- 握手超时后不自动重连：房主回到等待页并提示「对方长时间没有回应，请让对方重新加入。」，客机
  提示「房主长时间没有回应，请重新加入。」；需重新点一次房间加入。
- 局中重连、观战等仍属范围外（同 1.10 设计）。
