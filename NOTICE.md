# NOTICE

This repository contains code licensed under the **GNU General Public License
v3.0** (see [LICENSE](LICENSE)) and material that is **not** covered by that
license. Read this file before forking, distributing, or building from source.

## What is GPLv3-licensed

The original work in this repository:

- Root Python modules and `web/` — bridge daemon, MQTT client, web UI,
  configuration loader and protocol implementation
- `extract_credentials.py`, `fetch_credentials.py` and `tools/` utilities
- `Dockerfile`, `docker-compose*.yml`, build scripts
- Documentation files (`README*`, `CHANGELOG*`, `docs/`)
- `kobra_x_orcaslicer_preset.zip` — slicer profile derived from public OrcaSlicer
  presets, adapted for the Kobra X

You are free to use, modify and redistribute this code under the terms of
GPLv3 — including for commercial purposes — provided downstream forks remain
under GPLv3 and source is made available to recipients.

## What is **not** GPLv3-licensed

No Anycubic TLS certificate or private key is distributed in this source tree,
Docker image or binary build. Users must supply their own client TLS material
through `MQTT_CERT_FILE` and `MQTT_KEY_FILE` (or `connection.cert_file` and
`connection.key_file`). Such material remains subject to its owner's rights;
the project makes no claim to license it under GPLv3.

The following interoperability details follow third-party conventions:

- **MQTT protocol structures, payload formats and signature algorithms** —
  reverse-engineered from `Workbench.dll` / `cloud_mqtt.dll` of the Anycubic
  Slicer Next application. The bridge implements these details for interoperability.

- **AMS material naming, slot numbering, GCode markers (`EXCLUDE_OBJECT_*`)**
  — follow conventions established by Anycubic and the wider Klipper
  ecosystem; usage here is purely interoperability-driven.

## What this means for forks

If you fork KX-Bridge:

1. **You must keep this `NOTICE.md` and `LICENSE` file** in your fork.
2. Your modifications and additions to the bridge code, UI, tools and docs
   inherit GPLv3 — they must be made available under the same license if you
   distribute them.
3. The third-party material listed above is **not** something you can
   relicense; it stays under the original (implicit) rights of its owners.
4. Do not add third-party certificates or private keys to a distributed fork
   without the necessary rights. Locally supplied TLS files are ignored by Git
   and excluded from Docker build contexts.

## Disclaimer

This project is independent, non-commercial reverse-engineering work. It is
**not** affiliated with, endorsed by, or supported by Anycubic Technology
Co., Ltd. or any of their subsidiaries.

All trademarks are property of their respective owners.
