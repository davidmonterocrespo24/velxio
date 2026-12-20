#!/usr/bin/env python3
"""Cut the small copies of Inter out of the whole font.

    python3 scripts/split-inter.py        (needs fonttools and brotli)

src/tokens/typography.css says which characters each file has, in its
unicode-range, and they are read there. Run it after changing one of those
ranges or public/fonts/Inter.var.woff2. Both axes stay (weight and optical
size), and so do the features a browser applies by itself and the tabular
figures, the one feature the styles ask for: the text looks as it does with the
whole font.
"""
import re
from pathlib import Path

from fontTools import subset

FRONTEND = Path(__file__).resolve().parent.parent
FONTS = FRONTEND / 'public/fonts'
FEATURES = ['kern', 'mark', 'mkmk', 'calt', 'ccmp', 'clig', 'liga', 'locl', 'rclt', 'rlig', 'rvrn', 'tnum']

css = (FRONTEND / 'src/tokens/typography.css').read_text(encoding='utf-8')
for face in re.findall(r'@font-face\s*{([^}]*)}', css):
    name = re.search(r"url\('/fonts/(Inter\.\w+\.var\.woff2)'\)", face)
    if not name:
        continue
    characters = re.search(r'unicode-range:([^;]+);', face).group(1)
    options = subset.Options(flavor='woff2', layout_features=FEATURES)
    font = subset.load_font(str(FONTS / 'Inter.var.woff2'), options)
    cut = subset.Subsetter(options)
    cut.populate(unicodes=subset.parse_unicodes(characters.replace('\n', ' ')))
    cut.subset(font)
    out = FONTS / name.group(1)
    subset.save_font(font, str(out), options)
    print(f'{out.name}: {len(font.getBestCmap())} characters, {out.stat().st_size} bytes')
