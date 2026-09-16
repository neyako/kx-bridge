# Audit implementation — 2026-09-16

Implemented in `implement/lan-hardening`, worktree `../kx-bridge-lan-hardening`.
The starting directory had no Git metadata; `b629800` records its source
baseline. Local TLS files were excluded from that baseline and retained in
the original directory.

## Scope and behavior

- Anonymous LAN access remains the default. Optional `BRIDGE_API_KEY` works
  with OrcaSlicer's `X-Api-Key` header and a small dashboard session form.
  Browser origin checks allow the same origin and configured printer ports;
  settings no longer expose MQTT credentials.
- GCode uploads stream to temporary files with size and multipart limits.
  Content objects have separate disk paths and collision-safe display names.
  Legacy shared paths are retained until their last DB reference is deleted.
  Downloads resolve registered DB objects and stay inside the GCode directory.
  Key-enabled instances sign printer download URLs; set `BRIDGE_HOST_IP` to
  a printer-reachable address when Docker or a proxy changes the address.
- Print start waits for the printer response. A timeout/rejection produces
  504/502 instead of optimistic success. HTTP upload checks status and sends
  correctly framed multipart chunks. Cancellation waits for the active worker
  before releasing files or the transfer lock.
- File-action waiters are protected against concurrent replacement. HTTP and
  WebSocket readiness reflect MQTT connectivity; malformed RPC input is
  rejected without losing the socket. H264 fails with 503 before response
  headers if no first frame arrives.
- Control values are bounded before commands are sent, including temperatures,
  movement, fans, drying and slots. Spoolman/smart-plug destinations must be
  local HTTP(S) URLs; redirects are disabled.
- Printer/file/profile text is escaped for HTML and inline handlers. SVG
  previews retain only drawing elements/attributes; scripts, events, foreign
  HTML and external resource references are removed.
- Credential helpers redact by default and retain explicit file output.
  TLS files are locally supplied and excluded from Git/build contexts.
  Optional CA/fingerprint settings and upload limits survive config migration;
  environment overrides survive an exec restart.
- Self-update stages every source file and VERSION, restoring replaced files
  if installation fails. Failed rollback preserves backups for recovery.
- PR CI tests the submitted head SHA and installs the async test dependency.
  Release CI requires pre-provisioned tools/emulation, removing executable
  downloads and privileged floating QEMU setup from the workflows.

## AnycubicSlicerNext comparison

The source review that preceded this implementation examined:

- AnycubicSlicerNext `main`: `6103ed8b511609658d00d0538cc7f0609cdb57da`
- `develop/WL_Master`: `987a3c2bf9ed13934137326bfd522896c70e5101`
- OrcaSlicer Moonraker client: `ecbe1b1b9005c48cbc968fd6048e93599c42fef0`

Those Anycubic snapshots contained no Kobra X network implementation or
Kobra X profile references. Their Bambu `bblp`/FTP/MQTT transport is not a
replacement for the reverse-engineered Kobra X protocol and was not copied.
The bridge retains its existing printer protocol and adopts the useful
transfer behavior: streamed uploads, explicit responses, and consistent file
identity. Orca's Moonraker client supports an optional `X-Api-Key`; it does
not require Basic/Digest authentication.

## Validation and limits

Verified for this branch:

- Full Python suite: **223 passed**.
- Python syntax, JavaScript syntax, workflow YAML and `git diff --check` passed.
- Chromium: dashboard key entry, hostile filenames, inline print handler
  round-trip, and active SVG removal passed; no JavaScript errors on login.
- Docker image `kx-bridge:lan-audit` built successfully; an isolated
  `--network none` container served the dashboard and offline Moonraker
  endpoints, rejected an unsafe temperature target, and confirmed that
  no TLS certificate/key was bundled.
- Restored the existing public filament catalog to tracked source and fixed
  Docker/PyInstaller packaging to include that file only, excluding runtime
  databases. The Dockerfile now reads the tracked root config example.

Python tests use mock MQTT clients and disposable stores. Browser validation
uses a mock bridge bound to `0.0.0.0`, never a physical printer. The browser
regression expression in `tests/ui_security_smoke.js` can be run with
`playwright-cli eval` against that dashboard.

Run the Python checks with:

```sh
python3 -m pip install -r requirements-dev.txt
python3 -m pytest -q
node --check web/themes/default/app.js
```

A read-only MQTT session was validated against the idle Kobra X at
`10.60.2.20`: TCP ports 9883/18910, TLS/credentials, info/status/
multiColorBox reports, firmware `2.0.1.9`, and 25 C bed / 27 C nozzle with
zero targets. Query calls now wait past the empty generic ACK for the useful
report. Upload/print and camera sessions still need explicit hardware
authorization. TLS verification needs an independently verified CA or
fingerprint. Self-update rollback covers caught install failures, not a power
loss halfway through replacement; Docker/binary updates remain preferable
for full releases (including UI assets). Multi-architecture release jobs need
a configured build runner and were not published by this implementation.
