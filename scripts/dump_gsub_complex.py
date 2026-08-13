import sys
from fontTools.ttLib import TTFont

def dump_gsub(font_path):
    font = TTFont(font_path)
    if 'GSUB' not in font:
        print("No GSUB table found.")
        return
        
    gsub = font['GSUB'].table
    for i, lookup in enumerate(gsub.LookupList.Lookup):
        print(f"--- Lookup {i} (Type {lookup.LookupType}) ---")
        if lookup.LookupType == 6:
            for subtable in lookup.SubTable:
                print(f"Format: {subtable.Format}")
                # We won't try to parse the entire complex structure, just print its attributes
                if hasattr(subtable, 'BacktrackCoverage'):
                    print("Has BacktrackCoverage")
                if hasattr(subtable, 'InputCoverage'):
                    print("Has InputCoverage")
                if hasattr(subtable, 'LookAheadCoverage'):
                    print("Has LookAheadCoverage")
        elif lookup.LookupType == 4:
            for subtable in lookup.SubTable:
                if hasattr(subtable, 'ligatures'):
                    for first_glyph, ligatures in subtable.ligatures.items():
                        for lig in ligatures:
                            print(f"Ligature: {first_glyph} + {lig.Component} -> {lig.LigGlyph}")

if __name__ == "__main__":
    dump_gsub("/root/workspace/master_pump/fonts/Aeonik-Regular.woff2")
