#!/usr/bin/env python3
"""gen_orca_filament_list.py - regenerate data/orca_filaments.json.

The bridge offers the filament profiles OrcaSlicer lists for a Kobra X:
its printer-independent library (resources/profiles/OrcaFilamentLibrary,
e.g. "Bambu PLA Basic @System") plus Anycubic's own Kobra X profiles
(resources/profiles/Anycubic, "Anycubic PLA @Anycubic Kobra X 0.4 nozzle").
Other vendor folders (BBL, ...) only work on that vendor's printers. Match
the OrcaSlicer version users run: profile ids changed between versions, and
a profile missing from their Orca falls back to a generic one.

Usage: tools/gen_orca_filament_list.py <OrcaSlicer source checkout or its resources/profiles dir>
  e.g. git clone --depth 1 --filter=blob:none --no-checkout --branch v2.5.0-alpha \\
         https://github.com/SoftFever/OrcaSlicer orca && cd orca && \\
       git sparse-checkout set --no-cone 'resources/profiles/OrcaFilamentLibrary/**' 'resources/profiles/Anycubic/filament/**' && git checkout
"""
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from orca_filaments import parse_profile  # noqa: E402

OUT = ROOT / "data" / "orca_filaments.json"


def _read(files):
    for f in files:
        try:
            yield f, json.loads(f.read_text(encoding="utf-8"))
        except ValueError:
            print(f"skipped (invalid JSON): {f}", file=sys.stderr)


def build(profiles_dir: pathlib.Path) -> list[dict]:
    lib = profiles_dir / "OrcaFilamentLibrary" / "filament"
    anycubic = profiles_dir / "Anycubic" / "filament"
    lib_raw = list(_read(sorted(lib.rglob("*.json"))))
    ac_raw = list(_read(sorted(anycubic.glob("*.json"))))
    by_name: dict[str, list] = {}
    for _, d in lib_raw + ac_raw:
        if isinstance(d, dict) and d.get("name"):
            by_name.setdefault(d["name"], []).append(d)
    wanted = [(f, d, f.relative_to(lib).parts) for f, d in lib_raw]
    wanted += [(f, d, ("Anycubic", f.name)) for f, d in ac_raw if "Kobra X" in f.name]
    out, seen = [], set()
    for f, d, rel in wanted:
        p = parse_profile(d, by_name=by_name, path_vendor=rel[0] if len(rel) > 1 and rel[0] != "base" else None,
                          source_path=str(f))
        if p and (p["vendor"], p["name"]) not in seen:
            seen.add((p["vendor"], p["name"]))
            out.append(p)
    return sorted(out, key=lambda p: (p["vendor"] != "Generic", p["vendor"].lower(), p["name"].lower()))


def main():
    src = pathlib.Path(sys.argv[1])
    profiles = src / "resources" / "profiles" if (src / "resources").is_dir() else src
    out = build(profiles)
    OUT.write_text(json.dumps(out, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"{OUT}: {len(out)} profiles, {len({p['vendor'] for p in out})} vendors")


if __name__ == "__main__":
    main()
