# Reflex — Logo

The wordplay is the mark. **Re | flex**. Two ideas sit back-to-back across a single acute chevron:

- `Re` in light weight — *again, in return, reflexive*.
- `flex` in black weight — *the muscle, the snap, the bend*.
- An acute downward chevron (`~68°` opening, `122,34 → 141,62 → 160,34` in the wordmark; `~68°`, `9,15 → 32,49 → 55,15` in the 64×64 icon) sits between them as the pivot — the angle of reflex, the only geometry in the lockup.

Everything is monochrome, no fills, no gradients. Standalone SVGs use explicit light-mode (`#09090b`) and dark-mode (`#fafafa`) colors rather than `currentColor`, because GitHub's `camo` image proxy renders `<img>` and `<picture>` elements in an isolated document where `currentColor` defaults to black (`#000000`) and disappears on dark backgrounds. The icon is the chevron alone — it survives at 16px because it has no serifs to lose.

## Files

- `brand/icon.svg` / `brand/icon-dark.svg` — chevron alone, `viewBox="0 0 64 64"` (`#09090b` / `#fafafa`). Use for favicons, OS notifications, and small marks.
- `brand/wordmark.svg` / `brand/wordmark-dark.svg` — full lockup, `viewBox="0 0 304 96"` (`#09090b` / `#fafafa`), horizontally balanced with symmetric 46px/47px side margins. Letters are anchored to the chevron (`text-anchor="end"` on *Re*) so the lockup holds across system fonts.
- `brand/logo.svg` / `brand/logo-dark.svg` — aliases of `wordmark.svg` / `wordmark-dark.svg`, kept for symmetry with `icon.svg` / `icon-dark.svg`.

## Concept sketched

```
Re  ∨  flex
^      ^
light  black
```

The chevron sits at x-height between `Re` and `flex` (`y=34..62` against baseline `y=68`) as the visual pivot between the two weights. The letters do not touch it.

## Usage

### Markdown / GitHub (`<picture>`)

```html
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/wordmark-dark.svg" />
    <img src="brand/wordmark.svg" alt="Reflex" width="260" />
  </picture>
</p>
```

### Inline HTML / CSS

When embedding the SVG inline inside a themed app shell, replace `#09090b` with `currentColor`:

```html
<a href="/" style="color:#09090b"><!-- light theme --></a>
<a href="/" style="color:#fafafa"><!-- dark theme --></a>
```

```css
.brand { color: var(--fg); }
.brand svg { width: 240px; height: auto; }
```

Minimum sizes: `icon.svg` 16px, `wordmark.svg` 96px wide. Below that, drop the words.

## Alternates considered

Two honest alternates explored before settling on the chevron lockup. Kept here so the choice is auditable, not arbitrary.

### Alternate A — `f`+`l` of *flex* drawn as one continuous reflex arc

The stem of `f` becomes a vertical, the bar of `f` becomes a kink, the `l` becomes the snap back down — one path, no separation. Highly distinctive when read at large size; unrecognizable below 80px.

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 96" fill="none" stroke="currentColor" aria-label="Reflex (alt)">
  <g font-family="ui-sans-serif, system-ui, -apple-system, Segoe UI, Inter, Helvetica, Arial, sans-serif" fill="currentColor" stroke="none">
    <text x="24"  y="68" font-weight="300" font-size="56" letter-spacing="-2">Re</text>
    <text x="232" y="68" font-weight="300" font-size="56" letter-spacing="-2">f</text>
    <text x="280" y="68" font-weight="900" font-size="56" letter-spacing="-3">ex</text>
  </g>
  <path d="M212 16 L212 80 L260 80 L260 64 L240 64 L240 56" stroke-width="6" stroke-linecap="square" fill="none"/>
</svg>
```

Why not: at 16px the path looks like a smudge, not a glyph. The lockup loses the icon.

### Alternate B — split chevrons, one above `Re`, one below `flex`

Mirrored chevrons framing the wordmark — one pointing up at the start, one pointing down at the end. Reads as *push and pull*, two directions of reflex.

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 96" fill="none" stroke="currentColor" aria-label="Reflex (alt)">
  <g font-family="ui-sans-serif, system-ui, -apple-system, Segoe UI, Inter, Helvetica, Arial, sans-serif" fill="currentColor" stroke="none">
    <text x="80" y="68" font-weight="300" font-size="56" letter-spacing="-2">Re</text>
    <text x="208" y="68" font-weight="900" font-size="56" letter-spacing="-3">flex</text>
  </g>
  <g stroke="currentColor" stroke-width="5" stroke-linecap="square" fill="none">
    <polyline points="44,28 64,52 84,28"/>
    <polyline points="396,68 416,44 436,68"/>
  </g>
</svg>
```

Why not: two marks dilute one. The single chevron between `Re` and `flex` makes the wordplay legible; two turns it into a generic frame.

The winner is one chevron, dead center, between two weights.
