import sys
from fontTools.ttLib import TTFont

def dump_gsub(font_path):
    font = TTFont(font_path)
    if 'GSUB' not in font:
        print("No GSUB table found.")
        return
        
    gsub = font['GSUB'].table
    for lookup in gsub.LookupList.Lookup:
        if lookup.LookupType == 1:
            print(f"--- Single Substitution Lookup ---")
            for subtable in lookup.SubTable:
                if hasattr(subtable, 'mapping'):
                    for in_glyph, out_glyph in subtable.mapping.items():
                        print(f"{in_glyph} -> {out_glyph}")

if __name__ == "__main__":
    dump_gsub("/root/workspace/master_pump/fonts/Aeonik-Regular.woff2")
