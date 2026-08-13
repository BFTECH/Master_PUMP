import sys
from fontTools.ttLib import TTFont

font = TTFont("/root/workspace/master_pump/fonts/Aeonik-Regular.woff2")
cmap = font.getBestCmap()

reverse_cmap = {}
for code, glyph in cmap.items():
    if glyph not in reverse_cmap:
        reverse_cmap[glyph] = []
    reverse_cmap[glyph].append(code)

print("Glyphs with multiple unicodes mapping to them:")
for glyph, codes in reverse_cmap.items():
    if len(codes) > 1:
        chars = [chr(c) if c < 128 else f"U+{c:04X}" for c in codes]
        print(f"{glyph}: {chars}")
