#!/usr/bin/env python3
"""
Draws the launcher icons.

The app ships no art assets — the board, the pieces and the icon are all code — so the icon is drawn
here rather than exported from a design tool. Every variant is built from the same two primitives:

  * `radial_background()` — a lacquered 紫檀 tile with a warm sheen near the top, a deeper foot, and
                            two hairline 赤金 rings around where the piece sits (the 月轮 halo);
  * `paint_bead()`        — the ivory 棋子: a bevelled 朱砂 rim with a lit shoulder, an antique-gold
                            inlay, a softly shaded ivory face and 棋 carved in 朱砂 with a tiny emboss.

Three files come out of them per density:

  * `legacy-<density>.png`     the composed icon (rounded lacquer tile + halo + bead + soft shadow),
                               for Android < 8;
  * `foreground-<density>.png` the bead alone on transparency, for the adaptive icon (no shadow, so
                               the launcher's mask never clips a blur; it keeps the bead at 55% of the
                               108dp canvas, comfortably inside the 72dp safe circle);
  * `background-<density>.png` the full-bleed lacquer gradient with the 赤金 halo, which Android masks
                               into whatever shape the launcher wants (circle, squircle, teardrop…).

Everything is drawn at 4× and downsampled, because Pillow's ellipse, arc and text rasterisers are not
antialiased and a 48 px launcher icon is exactly where that shows.

The palette mirrors `src/ui/palette.ts`: 紫檀 (sandalwood), 象牙 (ivory), 朱砂 (cinnabar) and 赤金
(antique gold), with the same deep 墨-brown ground.

Usage:  python3 scripts/build-icons.py
"""

from __future__ import annotations

import os
from typing import Sequence

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "cordova", "res", "icon", "android")

# Launcher icon sizes per density (the legacy, pre-adaptive size).
LEGACY = {
    "ldpi": 36,
    "mdpi": 48,
    "hdpi": 72,
    "xhdpi": 96,
    "xxhdpi": 144,
    "xxxhdpi": 192,
}

# Adaptive icons are authored on a 108dp canvas; Android only guarantees the inner 72dp (66.7%) is
# visible, so the bead stays well inside that.
ADAPTIVE = {
    "mdpi": 108,
    "hdpi": 162,
    "xhdpi": 216,
    "xxhdpi": 324,
    "xxxhdpi": 432,
}

# The palette, matching src/ui/palette.ts (plus the few interpolated tones the shading needs).
BACKDROP = (27, 18, 16)
WOOD_LIT = (116, 77, 45)
WOOD_MID = (86, 55, 32)
WOOD_DEEP = (56, 35, 22)
WOOD_EDGE = (32, 20, 14)
INK_EDGE = (17, 10, 8)

CINNABAR = (176, 48, 31)  # #b0301f
CINNABAR_DEEP = (126, 30, 18)
CINNABAR_BRIGHT = (238, 124, 86)
RIM_EDGE = (58, 15, 11)
RIM_CHANNEL = (92, 22, 14)

IVORY = (240, 226, 196)  # #f0e2c4
IVORY_SHADE = (216, 196, 158)
IVORY_LIGHT = (252, 245, 228)

GOLD = (200, 168, 106)  # #c8a86a
GOLD_BRIGHT = (250, 230, 178)
INK = (160, 38, 25)

# Geometry shared by the composed legacy icon and the adaptive background/foreground pair.
SUPERSAMPLE = 4
LEGACY_BEAD_RATIO = 0.84
LEGACY_CORNER_RATIO = 0.20
ADAPTIVE_BEAD_RATIO = 0.55  # of the 108dp canvas; the 72dp safe circle is 66.7%
HALO_GAP_RATIO = 0.027  # gap between the bead edge and the inner halo ring, as a fraction of canvas

Color = tuple[int, int, int]
Stop = tuple[float, Color]

# Radial colour stops for the 紫檀 lacquer, sampled from the centre (0.0) to the edge midpoint (1.0).
BG_STOPS: Sequence[Stop] = (
    (0.00, WOOD_LIT),
    (0.30, WOOD_MID),
    (0.58, WOOD_DEEP),
    (0.82, WOOD_EDGE),
    (1.00, INK_EDGE),
)

FONT_CANDIDATES = [
    "/System/Library/Fonts/Supplemental/Songti.ttc",
    "/System/Library/Fonts/Songti.ttc",
    "/System/Library/Fonts/Supplemental/STHeiti Medium.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/Library/Fonts/Songti.ttc",
    "C:/Windows/Fonts/simsun.ttc",
    "C:/Windows/Fonts/STZHONGS.TTF",
    "/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/truetype/arphic/uming.ttc",
]


def load_font(size: int) -> ImageFont.FreeTypeFont:
    for path in FONT_CANDIDATES:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except OSError:
                continue
    raise SystemExit("no CJK font found — the icon needs one for 棋")


def _lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def _sample_stops(stops: Sequence[Stop], t: float) -> Color:
    """Piecewise colour lookup with a smoothstep between stops, so the gradient has no visible bands."""
    if t <= stops[0][0]:
        return stops[0][1]
    for (p0, c0), (p1, c1) in zip(stops, stops[1:]):
        if t <= p1:
            u = (t - p0) / (p1 - p0)
            u = u * u * (3.0 - 2.0 * u)
            return (
                round(_lerp(c0[0], c1[0], u)),
                round(_lerp(c0[1], c1[1], u)),
                round(_lerp(c0[2], c1[2], u)),
            )
    return stops[-1][1]


def _gradient_luts(stops: Sequence[Stop]) -> tuple[list[int], list[int], list[int]]:
    """256-entry per-channel lookup tables over Pillow's radial gradient.

    `Image.radial_gradient('L')` is black at the centre and reaches white at the square's corner; the
    edge midpoint (where our stops end at 1.0) sits at value 255/√2 ≈ 180. Mapping `v / 180.3` gives a
    radius that is 0 at the centre and 1 at the edge midpoint, clamped past it for the corners.
    """
    luts: tuple[list[int], list[int], list[int]] = ([], [], [])
    for v in range(256):
        t = min(1.0, (v / 255.0) / 0.70710678)
        colour = _sample_stops(stops, t)
        for channel in range(3):
            luts[channel].append(colour[channel])
    return luts


def radial_alpha(size: int, max_alpha: float, power: float = 1.0) -> Image.Image:
    """L-mode square mask: max alpha at the centre fading smoothly to 0 at the rim.

    `max_alpha` is 0…1. Used both for the warm sheen on the lacquer and for the soft bloom on the
    ivory face; working in alpha masks (instead of translucent `ImageDraw` fills) is what keeps the
    edges composited correctly.
    """
    base = Image.radial_gradient("L").resize((size, size), Image.Resampling.BICUBIC)
    lut = []
    for v in range(256):
        t = min(1.0, (v / 255.0) / 0.70710678)
        lut.append(int(round(255 * max_alpha * ((1.0 - t) ** power))))
    return base.point(lut)


def add_radial_glow(
    canvas: Image.Image,
    centre: tuple[float, float],
    radius: float,
    colour: Color,
    max_alpha: int,
    power: float = 1.8,
    clip: Image.Image | None = None,
) -> None:
    """Alpha-composites a soft radial bloom of `colour` into `canvas` (RGBA, in place)."""
    d = max(2, int(round(radius * 2)))
    x0 = int(round(centre[0] - radius))
    y0 = int(round(centre[1] - radius))
    mask = radial_alpha(d, max_alpha / 255.0, power)
    if clip is not None:
        mask = ImageChops.multiply(mask, clip.crop((x0, y0, x0 + d, y0 + d)))
    source = Image.new("RGBA", (d, d), colour + (255,))
    # Clip to the destination bounds so a bloom centred near a corner still works.
    left = max(0, -x0)
    top = max(0, -y0)
    right = min(d, canvas.width - x0)
    bottom = min(d, canvas.height - y0)
    if right <= left or bottom <= top:
        return
    source = source.crop((left, top, right, bottom))
    mask = mask.crop((left, top, right, bottom))
    canvas.paste(source, (x0 + left, y0 + top), mask)


def radial_background(size: int) -> Image.Image:
    """The 紫檀 lacquer: radial wood gradient, a warm upper sheen and a deeper foot."""
    grad = Image.radial_gradient("L").resize((size, size), Image.Resampling.BICUBIC)
    luts = _gradient_luts(BG_STOPS)
    r = grad.point(luts[0])
    g = grad.point(luts[1])
    b = grad.point(luts[2])
    canvas = Image.merge("RGB", (r, g, b)).convert("RGBA")

    # A soft warm bloom in the upper third, as if the lacquer were catching a lamp above the tile.
    add_radial_glow(canvas, (size * 0.50, size * 0.32), size * 0.62, (255, 190, 120), 26, 2.0)

    # Vertical shade toward the bottom edge: linear_gradient is black at the top, white at the bottom.
    shade = Image.linear_gradient("L").resize((size, size), Image.Resampling.BICUBIC)
    shade = shade.point(lambda v: int(round(v * 0.24)))
    canvas.paste(Image.new("RGBA", (size, size), (6, 4, 3, 255)), (0, 0), shade)
    return canvas


def rounded_mask(size: int, radius_ratio: float) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        (0, 0, size - 1, size - 1), radius=size * radius_ratio, fill=255
    )
    return mask


def paint_halo(canvas: Image.Image, size: int, bead_ratio: float) -> None:
    """Draws the two 赤金 hairline rings behind the bead (the 月轮 halo).

    Adaptive icons compose `background-*.png` + `foreground-*.png`, so the halo lives in the background
    layer at the same radius it has in the composed legacy tile. It sits inside the 66.7% safe circle:
    with the 55% bead, the inner ring is at 60.4% of the canvas and the outer hairline at 64.0%.
    """
    centre = size / 2
    r = size * (bead_ratio / 2 + HALO_GAP_RATIO)
    layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(layer)
    inner_width = max(2, round(size * 0.0062))
    draw.ellipse(
        (centre - r, centre - r, centre + r, centre + r),
        outline=GOLD + (88,),
        width=inner_width,
    )
    r_outer = r + size * 0.018
    draw.ellipse(
        (centre - r_outer, centre - r_outer, centre + r_outer, centre + r_outer),
        outline=GOLD_BRIGHT + (46,),
        width=max(1, round(size * 0.0026)),
    )
    canvas.alpha_composite(layer)


def paint_frame(canvas: Image.Image, size: int, corner_ratio: float) -> None:
    """A hairline 赤金 inlay just inside the legacy tile's rounded edge — the lacquer's 描金 border."""
    inset = size * 0.036
    layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(layer).rounded_rectangle(
        (inset, inset, size - inset - 1, size - inset - 1),
        radius=size * corner_ratio - inset,
        outline=GOLD + (56,),
        width=max(2, round(size * 0.0042)),
    )
    canvas.alpha_composite(layer)


def paint_bead(canvas: Image.Image, cx: float, cy: float, r: float, shadow: bool) -> None:
    """Draws the chess piece: a rimmed ivory disc with 棋 in 朱砂.

    The rim is built from three offset discs (dark edge, deep body, lit face shifted toward the
    upper-left) plus two thin arcs on the lit shoulder; the gold inlay is a dark channel with the
    antique-gold ring on top; the ivory face leaves a shaded crescent along its lower-right edge.
    Translucent details are drawn onto their own layers and `alpha_composite`d — `ImageDraw` does not
    blend RGBA fills, it overwrites the pixels, which is the mistake that once produced a pale halo.
    """
    if shadow:
        # A blurred, translucent cast shadow. Drawn on its own layer because the blur has to work on
        # alpha: the old opaque-shadow trick can only darken a flat ring, never feather into the tile.
        shade_layer = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
        ImageDraw.Draw(shade_layer).ellipse(
            (cx - r * 1.01, cy - r * 0.99 + r * 0.085, cx + r * 1.01, cy + r * 0.99 + r * 0.085),
            fill=(6, 3, 2, 150),
        )
        canvas.alpha_composite(shade_layer.filter(ImageFilter.GaussianBlur(radius=r * 0.065)))

    draw = ImageDraw.Draw(canvas)

    def disc(radius: float, fill: Color, ox: float = 0.0, oy: float = 0.0) -> None:
        draw.ellipse(
            (cx + ox - radius, cy + oy - radius, cx + ox + radius, cy + oy + radius), fill=fill
        )

    # Rim: a dark outer edge, the deep 朱砂 body, then the cinnabar face nudged toward the light.
    disc(r, RIM_EDGE)
    disc(r * 0.985, CINNABAR_DEEP)
    disc(r * 0.958, CINNABAR, -r * 0.010, -r * 0.014)

    # Lit shoulder: two thin arcs along the top-left rim (Pillow measures angles clockwise from 3 o'clock).
    rim_light = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    rd = ImageDraw.Draw(rim_light)
    ring = r * 0.938
    rd.arc(
        (cx - ring, cy - ring, cx + ring, cy + ring),
        start=192,
        end=266,
        fill=CINNABAR_BRIGHT + (130,),
        width=max(2, round(r * 0.034)),
    )
    glint = r * 0.958
    rd.arc(
        (cx - glint, cy - glint, cx + glint, cy + glint),
        start=204,
        end=246,
        fill=(252, 214, 152, 115),
        width=max(2, round(r * 0.012)),
    )
    canvas.alpha_composite(rim_light)

    # 赤金 inlay: a dark channel first so the gold reads as set into the lacquer, then the gold ring.
    draw = ImageDraw.Draw(canvas)
    inlay = r * 0.902
    draw.ellipse(
        (cx - inlay, cy - inlay, cx + inlay, cy + inlay),
        outline=RIM_CHANNEL,
        width=max(3, round(r * 0.038)),
    )
    draw.ellipse(
        (cx - inlay, cy - inlay, cx + inlay, cy + inlay),
        outline=GOLD,
        width=max(2, round(r * 0.024)),
    )
    gold_light = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    ImageDraw.Draw(gold_light).arc(
        (cx - inlay, cy - inlay, cx + inlay, cy + inlay),
        start=194,
        end=262,
        fill=GOLD_BRIGHT + (180,),
        width=max(2, round(r * 0.010)),
    )
    canvas.alpha_composite(gold_light)

    # Ivory face: shaded base, then a lit disc nudged upper-left, leaving a soft inner-shadow crescent.
    draw = ImageDraw.Draw(canvas)
    disc(r * 0.882, IVORY_SHADE)
    fx = -r * 0.012
    fy = -r * 0.017
    face_r = r * 0.870
    draw.ellipse(
        (cx + fx - face_r, cy + fy - face_r, cx + fx + face_r, cy + fy + face_r), fill=IVORY
    )

    # Soft bloom on the upper-left of the face, clipped to the face so it never bleeds onto the inlay.
    face_mask = Image.new("L", canvas.size, 0)
    clip_r = r * 0.866
    ImageDraw.Draw(face_mask).ellipse(
        (cx + fx - clip_r, cy + fy - clip_r, cx + fx + clip_r, cy + fy + clip_r), fill=255
    )
    add_radial_glow(
        canvas, (cx - r * 0.30, cy - r * 0.34), r * 0.64, IVORY_LIGHT, 150, 1.7, face_mask
    )

    # 棋: a faint ivory emboss offset below-right, then the cinnabar ink on top.
    font = load_font(round(r * 0.88))
    glyph = "棋"
    box = ImageDraw.Draw(canvas).textbbox((0, 0), glyph, font=font)
    gx = cx + fx - (box[0] + box[2]) / 2
    gy = cy + fy - r * 0.004 - (box[1] + box[3]) / 2

    emboss = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    ImageDraw.Draw(emboss).text(
        (gx + r * 0.011, gy + r * 0.014), glyph, font=font, fill=(255, 247, 228, 150)
    )
    canvas.alpha_composite(emboss)

    ink = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    ImageDraw.Draw(ink).text((gx, gy), glyph, font=font, fill=INK + (255,))
    canvas.alpha_composite(ink)


def render(size: int, kind: str, ratio: float, corner: float | None) -> Image.Image:
    """kind: 'legacy' | 'foreground' | 'background'."""
    big = size * SUPERSAMPLE
    if kind == "foreground":
        # Fully transparent: Android supplies the shape, the launcher supplies the background. No
        # shadow and no halo here — both live in the background layer so launcher masks never clip
        # them, and so the foreground's nontransparent pixels stay exactly the bead's 55% disc.
        canvas = Image.new("RGBA", (big, big), (0, 0, 0, 0))
        paint_bead(canvas, big / 2, big / 2, big * ratio / 2, shadow=False)
        return canvas.resize((size, size), Image.Resampling.LANCZOS)

    canvas = radial_background(big)
    if corner is not None:
        canvas.putalpha(rounded_mask(big, corner))
        paint_frame(canvas, big, corner)
    paint_halo(canvas, big, ratio)
    if kind == "background":
        return canvas.resize((size, size), Image.Resampling.LANCZOS)
    paint_bead(canvas, big / 2, big / 2, big * ratio / 2, shadow=True)
    return canvas.resize((size, size), Image.Resampling.LANCZOS)


def _save(image: Image.Image, filename: str) -> None:
    image.save(os.path.join(OUT, filename), optimize=True)


def main() -> None:
    os.makedirs(OUT, exist_ok=True)
    written = 0

    for density, size in LEGACY.items():
        # 84% of the tile: the bead stays large enough to read at 48 px, while the 赤金 halo, soft
        # shadow and inset hairline all fit inside the rounded mask (even at 36 px, ldpi).
        _save(render(size, "legacy", LEGACY_BEAD_RATIO, LEGACY_CORNER_RATIO), f"legacy-{density}.png")
        written += 1

    for density, size in ADAPTIVE.items():
        # 55% of the 108dp canvas. Android guarantees only the inner 72dp (66.7%) under a circular
        # mask; the bead occupies ~82% of that visible disc — big enough to fill the icon, with a
        # margin that survives every mask shape instead of having its rim shaved off by the circle.
        _save(render(size, "foreground", ADAPTIVE_BEAD_RATIO, None), f"foreground-{density}.png")
        _save(render(size, "background", ADAPTIVE_BEAD_RATIO, None), f"background-{density}.png")
        written += 2

    print(f"wrote {written} icons to {os.path.relpath(OUT, ROOT)}")
    for density, size in LEGACY.items():
        adaptive = ADAPTIVE.get(density)
        extra = f"  + adaptive foreground/background {adaptive}x{adaptive}" if adaptive else ""
        print(f"  legacy-{density:<8} {size:>3}x{size:<3}{extra}")


if __name__ == "__main__":
    main()
