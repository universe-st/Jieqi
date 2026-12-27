/**
 * The phaser-mvvm theme.
 *
 * phaser-mvvm widgets paint themselves exclusively from theme tokens, so a whole reskin is one
 * `setTheme()` call — and the HUD follows the 古风 palette without a single hard-coded colour in the
 * view code.
 */

import { DARK_THEME, type Theme } from '@phaser-mvvm/phaser';
import { C, SERIF_STACK } from './palette';

export const JIEQI_THEME: Theme = {
  ...DARK_THEME,
  name: 'jieqi',
  colors: {
    /* 桌面：深色紫檀 */
    background: C.backdrop,
    surface: C.woodDeep,
    surfaceAlt: C.wood,
    surfaceHover: C.woodLight,
    overlay: 0x120b08,

    /* 主色：青玉 —— 与朱砂红的 danger 明确区分，否则「新局」和「认输」长得一模一样 */
    primary: 0x3f7d55,
    primaryHover: 0x4d9668,
    primaryPressed: 0x2f5f40,
    onPrimary: 0xf2f7ee,

    /* 文字：宣纸色 */
    text: 0xefe2c3,
    textMuted: 0xa8926a,
    textDisabled: 0x6d5c46,

    border: 0x7a5836,
    borderStrong: C.goldDim,

    danger: C.danger,
    success: C.jade,
    warning: 0xd4a017,
    focusRing: C.goldBright,
  },
  fontFamily: SERIF_STACK,
  // 1.8 readability pass: body/meta copy one step up (the canvas is scaled down to as little as
  // ~0.71× on a 360×640 phone, so 12 design px was closer to 8.5 CSS px than to a legible caption).
  fontSize: { xs: 13, sm: 15, md: 17, lg: 21, xl: 27 },
  spacing: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 },
  radius: { sm: 3, md: 6, lg: 10, pill: 999 },
  // Mobile touch targets: every button is at least 44 design px tall, primary actions 54. The start
  // screen, dialogs and the board's action row all inherit these through their `size` tokens.
  controlHeight: { sm: 44, md: 48, lg: 54 },
  borderWidth: 1,
  focusRingWidth: 2,
  // Slightly slower than the framework default: 古风 UI reads as considered, not snappy.
  motion: { enter: 200, exit: 150 },
};
