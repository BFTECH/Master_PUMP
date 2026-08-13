import sys
from fontTools.ttLib import TTFont

def extract(font_path):
    font = TTFont(font_path)
    cmap = font.getBestCmap()
    
    # Check if there are any GSUB rules that could cause substitution
    has_gsub = 'GSUB' in font
    print(f"Has GSUB: {has_gsub}")
    
    # We want to see how base58 characters are mapped.
    base58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
    
    print("\n--- CMAP Mappings for Base58 characters ---")
    for char in base58:
        code = ord(char)
        if code in cmap:
            glyph_name = cmap[code]
            print(f"Char '{char}' (U+{code:04X}) -> Glyph '{glyph_name}'")
        else:
            print(f"Char '{char}' not in cmap")

    if has_gsub:
        gsub = font['GSUB'].table
        # print basic GSUB info if needed
        print("\n--- GSUB lookups ---")
        for lookup in gsub.LookupList.Lookup:
            print(f"LookupType: {lookup.LookupType}")

if __name__ == "__main__":
    extract("/root/workspace/master_pump/fonts/Aeonik-Regular.woff2")
