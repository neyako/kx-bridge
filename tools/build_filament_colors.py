#!/usr/bin/env python3
"""build_filament_colors.py - regenerate data/filament_colors.json.

The slot editor picks brand -> filament -> one of that filament's colors, so
users choose "Bambu Lab · PLA Basic · Jade White" instead of hunting for a hex.

- Bambu Lab: the official per-filament colors OrcaSlicer ships for its color
  picker (resources/profiles/BBL/filament/filaments_color_codes.json,
  OrcaSlicer, AGPL-3.0, see NOTICE.md). The material type comes from the
  matching "Bambu <filament>" profile in data/orca_filaments.json, so build
  that first (tools/gen_orca_filament_list.py).
- Every other brand: SpoolmanDB (https://github.com/Donkie/SpoolmanDB, MIT),
  1.75 mm only, grouped into filaments by material plus finish, pattern,
  translucency and glow ("PLA Matte", "PLA Silk", "PETG Translucent").

Output: {"source", "updated", "brands": {brand: [[filament, type, colors], ...]}}
colors = [[name, hex], ...], hex "RRGGBB" or "RRGGBB,RRGGBB,..." for
multi-color filaments; type = the material the printer gets.

Usage: tools/build_filament_colors.py [spoolmandb.json] [orca_color_codes.json]
"""
import colorsys
import json
import pathlib
import sys
import time
import urllib.request

SPOOLMAN = "https://donkie.github.io/SpoolmanDB/filaments.json"
ORCA_BBL = ("https://raw.githubusercontent.com/SoftFever/OrcaSlicer/main/"
            "resources/profiles/BBL/filament/filaments_color_codes.json")
ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "filament_colors.json"
MATERIAL_ORDER = ["PLA", "PLA+", "PETG", "ABS", "ASA", "TPU", "PA", "PC"]


def _load(src: str):
    if src.startswith("http"):
        with urllib.request.urlopen(src, timeout=60) as r:
            return json.load(r)
    return json.loads(pathlib.Path(src).read_text(encoding="utf-8"))


def _color_key(c):
    """Grays dark to light first, then by hue; multi-color filaments last."""
    first = c[1].split(",")[0]
    r, g, b = (int(first[i:i + 2], 16) / 255 for i in (0, 2, 4))
    h, l, s = colorsys.rgb_to_hls(r, g, b)
    return ("," in c[1], s > .15, h if s > .15 else l, l)


def _words(s: str) -> str:
    return " ".join(s.lower().replace("-", " ").split())


def bambu(codes: dict) -> list:
    # "PLA Basic" -> the "Bambu PLA Basic" profile's type (Orca's profile ids
    # changed in 2.5, names didn't); "ASA Aero" matches "Bambu ASA-Aero"
    types = {_words(p["name"]).removeprefix("bambu "): p["type"]
             for p in json.loads((ROOT / "data" / "orca_filaments.json").read_text()) if p.get("vendor") == "Bambu Lab"}
    fils: dict[str, list] = {}
    for e in codes["data"]:
        hx = ",".join(c[1:7].upper() for c in e["fila_color"])
        name = (e.get("fila_color_name") or {}).get("en") or ""
        f = fils.setdefault(e["fila_id"], [e["fila_type"], types.get(_words(e["fila_type"])) or e["fila_type"].split()[0].upper(), []])
        if [name, hx] not in f[2]:
            f[2].append([name, hx])
    for f in fils.values():
        f[2].sort(key=_color_key)
    return [fils[k] for k in sorted(fils)]


def _line(f: dict) -> str:
    """The product line a SpoolmanDB color belongs to, e.g. 'PLA Matte'."""
    mat = f["material"]
    if f.get("glow"):
        suffix = "Glow"
    elif f.get("translucent"):
        suffix = "Translucent"
    elif f.get("pattern"):
        suffix = f["pattern"].title()
    elif f.get("finish") == "matte":
        suffix = "Matte"
    elif f.get("finish") == "glossy":
        suffix = "Silk" if mat.startswith("PLA") else "Glossy"
    else:
        suffix = ""
    return f"{mat} {suffix}".strip()


def spoolman(entries: list) -> dict:
    brands: dict[str, dict] = {}
    for f in entries:
        if f.get("diameter") != 1.75 or f["manufacturer"] == "Bambu Lab":
            continue
        hexes = f.get("color_hexes") or ([f["color_hex"]] if f.get("color_hex") else [])
        if not hexes:
            continue
        line = brands.setdefault(f["manufacturer"], {}).setdefault(_line(f), [_line(f), f["material"], []])
        c = [f["name"].strip(), ",".join(h.upper() for h in hexes)]
        if c not in line[2]:
            line[2].append(c)
    out = {}
    for brand, lines in brands.items():
        for line in lines.values():
            line[2].sort(key=_color_key)
        mo = lambda l: (MATERIAL_ORDER.index(l[1]) if l[1] in MATERIAL_ORDER else len(MATERIAL_ORDER), l[1], l[0])
        out[brand] = sorted(lines.values(), key=mo)
    return out


def main():
    sm = _load(sys.argv[1] if len(sys.argv) > 1 else SPOOLMAN)
    bb = _load(sys.argv[2] if len(sys.argv) > 2 else ORCA_BBL)
    brands = spoolman(sm)
    brands["Bambu Lab"] = bambu(bb)
    out = {"source": "Bambu Lab: OrcaSlicer (AGPL-3.0); other brands: SpoolmanDB (MIT, Donkie)",
           "updated": time.strftime("%Y-%m-%d"),
           "brands": dict(sorted(brands.items(), key=lambda kv: kv[0].lower()))}
    OUT.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    n = sum(len(f[2]) for fs in out["brands"].values() for f in fs)
    print(f"{OUT}: {len(out['brands'])} brands, {sum(len(v) for v in out['brands'].values())} filaments, "
          f"{n} colors, {OUT.stat().st_size // 1024} KB")


if __name__ == "__main__":
    main()
