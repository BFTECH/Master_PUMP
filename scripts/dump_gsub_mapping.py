import sys
from fontTools.ttLib import TTFont

font = TTFont("/root/workspace/master_pump/fonts/Aeonik-Regular.woff2")
cmap = font.getBestCmap()
reverse_cmap = {v: k for k, v in cmap.items()}

gsub = font['GSUB'].table
mapping = {}

for lookup in gsub.LookupList.Lookup:
    if lookup.LookupType == 1:
        for subtable in lookup.SubTable:
            for in_glyph, out_glyph in subtable.mapping.items():
                in_char = reverse_cmap.get(in_glyph)
                out_char = reverse_cmap.get(out_glyph)
                if in_char and out_char:
                    in_str = chr(in_char)
                    out_str = chr(out_char)
                    # only print base58 characters
                    if in_str.isalnum() and out_str.isalnum():
                        mapping[in_str] = out_str

print("Font Visual Substitution Mapping (API -> Visual):")
for k, v in sorted(mapping.items()):
    print(f"{k} -> {v}")
