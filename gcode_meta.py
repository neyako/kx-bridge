"""
gcode_meta.py - GCode file metadata extraction helpers (estimated print time,
layer heights, embedded thumbnail, per-slot filament info).

Extracted from kobrax_moonraker_bridge.py; re-exported from there so existing
call sites keep working. Used by the file-upload and print-start paths.

────────────────────────────────────────────────────────────────────────────
Copyright (C) 2026 viewit (KX-Bridge contributors)

Licensed under GPLv3 — see LICENSE in the project root. See NOTICE.md.
"""

import re
import math
import base64
import logging

log = logging.getLogger("bridge")


def _dhms(text: str) -> float:
    """'1d 2h 3m 4s' or '0.78s' (OrcaSlicer's get_time_dhms) -> seconds."""
    unit = {"d": 86400, "h": 3600, "m": 60, "s": 1}
    return sum(float(v) * unit[u] for v, u in re.findall(r"(\d+(?:\.\d+)?)\s*([dhms])", text))


def _parse_gcode_estimated_time(data: bytes) -> int:
    """Reads the estimated print time from GCode (OrcaSlicer + PrusaSlicer).
    Returns seconds, 0 when not found.
    PrusaSlicer writes the time into the header (first 16KB),
    OrcaSlicer writes it at the end of the file (last 16KB)."""
    # Search the beginning + end of the file (OrcaSlicer writes the time at the end)
    search_text = (data[:16384] + data[-65536:]).decode("utf-8", errors="ignore")
    # OrcaSlicer:  ; total estimated time: 9m 20s
    # PrusaSlicer: ; estimated printing time (normal mode) = 1h 9m 20s
    m = (re.search(r";\s*total estimated time:\s*(.*)", search_text) or
         re.search(r";\s*estimated printing time \(normal mode\)\s*=\s*(.*)", search_text))
    secs = int(_dhms(m.group(1))) if m else 0
    if secs:
        log.info(f"Slicer estimate: {secs}s ({m.group(1).strip()})")
    return secs


# Kobra X prep before the first layer (G9111: heating, leveling, purging, first
# load): actual job time minus OrcaSlicer's estimate and swaps, median of 11
# short prints (Aug-Oct 2026). The slicer can't see inside G9111.
PREP_S = 310.0


def _parse_prepare_time(data: bytes) -> float:
    """Prep seconds the slicer estimate already holds. OrcaSlicer writes its
    prepare time (start G-code, first filament load) for non-Bambu printers
    under the 'first layer printing time' label."""
    text = (data[:16384] + data[-65536:]).decode("utf-8", errors="ignore")
    m = re.search(r";\s*estimated first layer printing time \(normal mode\)\s*=\s*(.*)", text)
    return _dhms(m.group(1)) if m else 0.0


_MAX_SWAP_S = 3600.0  # a block claiming more than an hour is not a real swap: ignored


def _parse_swap_times(data: bytes) -> list[list]:
    """[[layer, seconds], ...] for every filament swap, in file order.

    Anycubic's swap G-code (used by the Kobra X profiles in OrcaSlicer and
    Anycubic Slicer Next) describes what the printer does after T<n> as
    ';;; ' comment lines: cutting, purging (G1 E... F...) and dwells
    (M400 P<ms>). Anycubic's slicer counts them, stock OrcaSlicer skips them,
    so its estimate misses about a minute per swap. layer = how many
    ;LAYER_CHANGE markers come before the swap (0 = start G-code).
    Linear in the file size (one pass of find()), and malformed numbers
    (".", "1e309", "nan") never raise: a block that doesn't add up to a
    finite time under an hour is skipped."""
    out, layer, pos = [], 0, 0
    while True:
        start = data.find(b"; FLUSH_START", pos)
        if start < 0:
            break
        end = data.find(b"; FLUSH_END", start)
        if end < 0:
            break
        layer += data.count(b"\n;LAYER_CHANGE", pos, start)
        pos = end
        secs, v_lim, x, z = 0.0, 1e9, None, None
        for raw in data[start:end].split(b"\n"):
            if not raw.startswith(b";;; "):
                continue
            words = raw[4:].split(b";")[0].decode("ascii", "ignore").split()
            if not words:
                continue
            try:
                if words[0] == "M400":
                    secs += sum(float(w[1:]) for w in words[1:] if w[0] == "P") / 1000
                elif words[0] == "SET_VELOCITY_LIMIT":
                    v_lim = next((float(w[9:]) for w in words if w.startswith("VELOCITY=")), v_lim)
                elif words[0] in ("G0", "G1"):
                    a = {w[0]: float(w[1:]) for w in words[1:] if w[0] in "XZEF" and len(w) > 1}
                    if "F" not in a:
                        continue
                    d = abs(a.get("E", 0.0))
                    # the start position isn't in the block: assume mid-bed for X, a 0.6 mm hop for Z
                    if "X" in a:
                        d, x = max(d, abs(a["X"] - x) if x is not None else 135.0), a["X"]
                    if "Z" in a:
                        d, z = max(d, abs(a["Z"] - z) if z is not None else 0.6), a["Z"]
                    secs += d / min(a["F"] / 60, v_lim)
            except (ValueError, ZeroDivisionError, OverflowError):
                continue
        if math.isfinite(secs) and 0 <= secs <= _MAX_SWAP_S:
            out.append([layer, round(secs, 1)])
    return out


def _parse_swap_allowance(data: bytes) -> float:
    """Seconds the slicer itself already counted per filament change (OrcaSlicer's
    machine_load/unload_filament_time and tool change time, from the config block
    at the end of the file), so the exact swap time isn't counted twice."""
    tail = data[-65536:].decode("utf-8", errors="ignore")
    total = 0.0
    for key in ("machine_load_filament_time", "machine_unload_filament_time", "machine_tool_change_time"):
        m = re.search(rf"^;\s*{key}\s*=\s*([0-9.]+)", tail, re.M)
        try:
            v = float(m.group(1)) if m else 0.0
        except ValueError:  # e.g. a bare "."
            v = 0.0
        total += v if math.isfinite(v) and 0 <= v <= _MAX_SWAP_S else 0.0
    return total


def _parse_gcode_layer_heights(data: bytes) -> tuple[float, float]:
    """Reads (layer_height, initial_layer_height) from the OrcaSlicer/PrusaSlicer
    GCode header. Both are stored as a config block at the end of the GCode.

    Beispiel-Zeilen:
      ; layer_height = 0.2
      ; initial_layer_print_height = 0.2

    Returns (0.0, 0.0) when not found - the caller decides what to do
    (typisch: keinen Z-Wert anzeigen)."""
    import re
    head = data[:16384].decode("utf-8", errors="ignore")
    tail = data[-65536:].decode("utf-8", errors="ignore")
    search = head + "\n" + tail
    def _grab(pat):
        m = re.search(pat, search)
        if not m:
            return 0.0
        try:
            return float(m.group(1))
        except Exception:
            return 0.0
    layer_h   = _grab(r";\s*layer_height\s*=\s*([0-9.]+)")
    first_h   = (_grab(r";\s*initial_layer_print_height\s*=\s*([0-9.]+)") or
                 _grab(r";\s*first_layer_height\s*=\s*([0-9.]+)") or
                 layer_h)
    return layer_h, first_h


def _extract_thumbnail(data: bytes) -> str:
    """Extracts the base64 PNG thumbnail from GCode (OrcaSlicer format)."""
    try:
        marker = b"; thumbnail begin"
        end_marker = b"; thumbnail end"
        start = data.find(marker)
        if start == -1:
            return ""
        start = data.find(b"\n", start) + 1
        end = data.find(end_marker, start)
        if end == -1:
            return ""
        lines = data[start:end].split(b"\n")
        b64 = b"".join(
            line[2:].strip() if line.startswith(b"; ") else line.strip()
            for line in lines
        )
        return b64.decode("ascii")
    except Exception:
        return ""


def _extract_filament_info(data: bytes) -> list[dict]:
  """Reads filament colors/materials incl. tool order from Orca/Prusa GCode.

  Gibt Liste von {slot_index, color_hex, material} in Tool-/Paint-Reihenfolge
  (T0, T1, ...).
  Searches both the start and the end of the file since Orca can insert
  large thumbnail blocks, pushing the metadata into the tail.
  """
  try:
    head = data[:131072]
    tail = data[-131072:] if len(data) > 131072 else b""
    header = (head + b"\n" + tail).decode("utf-8", errors="ignore")
    colors, materials = [], []
    paint_count_hint = 0
    tool_filament_order = []
    for line in header.splitlines():
      if re.match(r"^\s*;\s*filament_colour\s*=", line):
        val = line.split("=", 1)[-1].strip()
        colors = [c.strip().lstrip("#") for c in val.split(";") if c.strip()]
      elif re.match(r"^\s*;\s*filament_multi_colour\s*=", line) and not colors:
        val = line.split("=", 1)[-1].strip()
        colors = [c.strip().lstrip("#") for c in val.split(";") if c.strip()]
      elif re.match(r"^\s*;\s*filament_type\s*=", line):
        val = line.split("=", 1)[-1].strip()
        parts = [m.strip() for m in re.split(r"[;,]", val) if m.strip()]
        materials = parts
        paint_count_hint = max(paint_count_hint, len(parts))
      elif re.match(r"^\s*;\s*filament_density\s*:", line):
        val = line.split(":", 1)[-1].strip()
        parts = [x.strip() for x in re.split(r"[;,]", val) if x.strip()]
        paint_count_hint = max(paint_count_hint, len(parts))
      elif re.match(r"^\s*;\s*filament_diameter\s*:", line):
        val = line.split(":", 1)[-1].strip()
        parts = [x.strip() for x in re.split(r"[;,]", val) if x.strip()]
        paint_count_hint = max(paint_count_hint, len(parts))
      elif re.match(r"^\s*;\s*filament\s*:", line):
        raw = line.split(":", 1)[-1]
        parsed = []
        for p in [x.strip() for x in raw.split(",") if x.strip()]:
          try:
            parsed.append(int(p))
          except Exception:
            pass
        if parsed:
          tool_filament_order = parsed
    total_paints = max(len(colors), len(materials), paint_count_hint)
    if tool_filament_order:
      total_paints = max(total_paints, max(tool_filament_order))
    if total_paints <= 0:
      return []

    # Keep full paint list visible; mark paints referenced by Orca tool order as used.
    if len(colors) < total_paints:
      colors.extend(["FFFFFF"] * (total_paints - len(colors)))
    if len(materials) < total_paints:
      materials.extend(["PLA"] * (total_paints - len(materials)))
    # Prefer actual tool-change commands from the GCode body.
    # This avoids forwarding paints that are present in metadata but never used.
    used_paints_zero_based = set()
    try:
      for m in re.finditer(br"(?m)^[ \t]*T([0-9]+)\b", data):
        used_paints_zero_based.add(int(m.group(1)))
    except Exception:
      used_paints_zero_based = set()

    # Fallback for slicers that only provide paint usage in header metadata.
    used_paints_from_header = set()
    for n in tool_filament_order:
      try:
        # Orca/Prusa filament: list is typically 1-based.
        used_paints_from_header.add(max(0, int(n) - 1))
      except Exception:
        pass

    result = []
    for i in range(total_paints):
      hex_color = colors[i] if i < len(colors) else "FFFFFF"
      result.append({
        "slot_index": i,
        "color_hex":  "#" + hex_color.upper() if hex_color else "#FFFFFF",
        "material":   materials[i] if i < len(materials) else "PLA",
        "is_used":    (i in used_paints_zero_based) if used_paints_zero_based else ((i in used_paints_from_header) if used_paints_from_header else True),
      })
    return result
  except Exception:
    return []
