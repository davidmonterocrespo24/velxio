# Self-hosted webfonts

Velxio's design system depends on two variable fonts shipped from this directory:

- `Inter.var.woff2` — Inter variable, 100-900 weight axis. Source: https://github.com/rsms/inter/releases (download the latest, copy `Inter.var.woff2`).
- `JetBrainsMono.var.woff2` — JetBrains Mono variable, 100-800 weight axis. Source: https://github.com/JetBrains/JetBrainsMono/releases (latest tag, file is `webfonts/JetBrainsMono[wght].woff2` — rename to `JetBrainsMono.var.woff2`).

Both are SIL Open Font License 1.1 — include the LICENSE files alongside the woff2 if redistributing.

## Why self-hosted

We previously used `-apple-system, SF Pro` which renders correctly on macOS only. Inter renders identically across Mac, Windows, Linux, Android. JetBrains Mono ships every glyph the editor needs (box-drawing, ligatures off by default — Monaco handles its own font separately, but our `<pre>` and inline `<code>` use this).

## Inter comes in three files

The whole font has 2,852 characters and weighs 352 KB, and it was the first thing every page asked for. A page now downloads the characters it prints:

| File | Characters | Size | Who downloads it |
|---|---|---|---|
| `Inter.latin.var.woff2` | What the interface prints in every language but Russian, and what the names of the examples add | 65 KB | Every page (preloaded) |
| `Inter.cyrillic.var.woff2` | Russian | 29 KB | A page with Cyrillic on it |
| `Inter.var.woff2` | All of them | 352 KB | A page that prints something else: a Vietnamese or a Polish name |

`src/tokens/typography.css` says which characters belong to which file (`unicode-range`). After changing it, or after a new release of Inter, cut the two small files again:

```bash
python3 scripts/split-inter.py
```

`src/__tests__/inter-ranges.test.ts` fails when the interface prints a character that is in neither of them.

A browser keeps a font for a year (`docker/nginx.conf`) and the name does not change with the content, so a file cut again after a release needs a new name, such as `Inter.latin2.var.woff2`: in `typography.css`, which the script reads, and in the preload of `index.html`.

## Preload

`index.html` preloads the two fonts the editor starts with:

```html
<link rel="preload" as="font" type="font/woff2" href="/fonts/Inter.latin.var.woff2" crossorigin />
<link rel="preload" as="font" type="font/woff2" href="/fonts/JetBrainsMono.var.woff2" crossorigin />
```

The `crossorigin` attribute is required — without it the browser fetches twice.

## Verifying

After deploy, in DevTools Network tab filter by "Font". Should show two requests, both with `(memory cache)` after the first page load. If you see Roboto / Segoe UI / Helvetica fall through, the font failed to load — check the woff2 path and CORS headers from your CDN.
