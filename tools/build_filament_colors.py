#!/usr/bin/env python3
"""build_filament_colors.py - regenerate data/filament_colors.json.

Compacts SpoolmanDB (https://github.com/Donkie/SpoolmanDB, MIT, see
NOTICE.md) into the brand color catalog the slot editor offers, so users pick
"Bambu Lab · PLA Basic · Jade White" instead of hunting for a hex value.
Only 1.75 mm filaments, one row per (brand, material, color name, hex).

Output: {"source", "updated", "brands": {brand: [[material, name, hex], ...]}}
where hex is "RRGGBB", or "RRGGBB,RRGGBB,..." for multi-color filaments.

Usage: tools/build_filament_colors.py [path-or-url-of-filaments.json]
"""
import json
import pathlib
import sys
import time
import urllib.request

SRC = "https://donkie.github.io/SpoolmanDB/filaments.json"
OUT = pathlib.Path(__file__).resolve().parent.parent / "data" / "filament_colors.json"


def build(entries: list) -> dict:
    rows = {}
    for f in entries:
        if f.get("diameter") != 1.75:
            continue
        hexes = f.get("color_hexes") or ([f["color_hex"]] if f.get("color_hex") else [])
        if not hexes:
            continue
        key = (f["manufacturer"], f["material"], f["name"].strip(), ",".join(h.upper() for h in hexes))
        rows[key] = True
    brands: dict[str, list] = {}
    for brand, material, name, hx in sorted(rows, key=lambda k: (k[0].lower(), k[1], k[2].lower())):
        brands.setdefault(brand, []).append([material, name, hx])
    return {"source": "SpoolmanDB (MIT, Donkie)", "updated": time.strftime("%Y-%m-%d"), "brands": brands}


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else SRC
    if src.startswith("http"):
        with urllib.request.urlopen(src, timeout=60) as r:
            entries = json.load(r)
    else:
        entries = json.loads(pathlib.Path(src).read_text(encoding="utf-8"))
    out = build(entries)
    OUT.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    n = sum(len(v) for v in out["brands"].values())
    print(f"{OUT}: {len(out['brands'])} brands, {n} colors, {OUT.stat().st_size // 1024} KB")


if __name__ == "__main__":
    main()
