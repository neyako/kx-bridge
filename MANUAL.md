# KX-Bridge User Manual

This is a day-to-day how-to guide for using KX-Bridge once it's running.
For installing/updating the bridge itself, see [README.md](README.md).
For the HTTP/WebSocket API (developers, plugin authors, integrators), see
[API.md](API.md).

---

## Getting Started

### Install and start the bridge

Follow the Quick Start in [README.md](README.md#-quick-start) — the short
version is:

```bash
docker compose up -d
```

then open `http://BRIDGE-IP:7125` in a browser.

### Connect to your printer for the first time

1. On the printer's display: **Settings → Enable LAN mode**.
2. In the bridge web UI, open **Settings** (the sliders icon, top right) →
   **Printers**, enter the printer's IP address under **Add printer** and
   click **Add**. Username, password and device ID are read from the printer
   and decrypted automatically. The bridge restarts and connects.

### Connect OrcaSlicer

In OrcaSlicer, set the printer's connection type to **Moonraker** and enter
`http://BRIDGE-IP:7125` as the host (full URL including `http://` and the
port), and set **Printer Agent → Moonraker** for filament sync. See the
[Connect OrcaSlicer](README.md#4-connect-orcaslicer) section of the README.

---

## Dashboard Overview

The dashboard is one screen that also works on a phone and in OrcaSlicer's
device tab. It updates live, the moment the printer reports a change:

- **Camera** — live view with light, snapshot, fullscreen and stop. If the
  stream is off, **Start camera** asks the printer to start it.
- **Progress** — percentage, time left and finish time, layer, elapsed time
  and Z height, with **Pause/Resume**, **Stop** and **Skip objects**. On a
  phone these stay pinned to the bottom of the screen.
- **Banners** — a file OrcaSlicer uploaded without starting it shows a
  **Print** / **Dismiss** card, and when the printer pauses or fails on its
  own (filament runout, temperature error) its reason and error code are
  shown.
- **Filament** — every ACE/toolhead slot with its color, material and
  OrcaSlicer profile. During a print each slot shows the tool it prints
  (T0, T1, …) or **Not used**. Below the slots: humidity and temperature,
  drying status with **Dry** presets, the ACE **Auto refill** switch, and
  when OrcaSlicer last synced filaments. Tap a slot to edit it (see
  [Managing Filaments](#managing-filaments)).
- **Control** — nozzle and bed targets (5 °C steps), part fan, speed mode
  (Silent / Normal / Sport) and light.
- **Move** — XY pad, Z, home XY, home all and motors off, with 1 / 10 /
  50 mm steps. Locked while printing.
- **History** — the last prints with their preview, result and duration,
  and **Print again**.

The bell in the top bar lists print starts, pauses (with the printer's
reason), finishes, failures, cancels and uploads. To get these on your
phone, see [Notifications](#notifications).

---

## Printing

### Uploading GCode

Send from OrcaSlicer, or open **Files** (the folder icon) and click
**Upload** or drop a `.gcode`/`.bgcode` file on the page. **Uploads** lists
what the bridge stores, with preview, print time, the colors the file uses
and its last result; select one (on a phone, tap it) for **Print**,
**Download** and **Delete**. **On printer** lists the files on the printer's
own storage, where you can delete them.

### Starting a print

**Print** (from Files, History or the upload card) opens the print dialog:

- **Filament** — one row per color the file actually prints. Each is
  matched to a loaded slot by material first, then the closest color, using
  each slot only once while free slots remain. Tap a row to pick another
  slot; slots with the wrong material are disabled, and **Print** waits until
  every color has a slot with its material. A warning shows when the slot's
  color differs. Colors that are set up in OrcaSlicer but never printed get no
  slot.
- **Auto-leveling** and **Spaghetti detection** for this print. Spaghetti
  detection uses the printer's camera to pause a print that fails; its default
  is under **Settings → Printing** and also applies to prints OrcaSlicer
  starts.
- **Skip objects** — choose parts of the plate not to print.
- Plugin sections, e.g. Spoolman's spool per slot.

**Settings → Printing → Open the print dialog for new uploads** opens this
dialog automatically when OrcaSlicer uploads a file without starting it.
Files uploaded in the browser ask for confirmation first, since the slicer
did not send them for this printer (**Warn before printing browser
uploads**).

### While printing

**Pause/Resume**, **Stop** (asks first) and **Skip objects**, which lists the
plate's objects and marks the ones already skipped.

---

## Managing Filaments

### ACE / toolhead slots

Tap a slot on the dashboard to edit it:

- **Brand** and **Filament** — e.g. Bambu Lab → PLA Basic, PLA Matte, PETG HF,
  or ANYCUBIC → PLA Silk. Bambu Lab's filaments and colors are the official
  ones OrcaSlicer shows; other brands come from
  [SpoolmanDB](https://github.com/Donkie/SpoolmanDB) (about 65 brands).
  **Generic** lists plain materials (PLA, PETG, PLA-CF, …) for anything else.
  The filament sets the material the printer gets.
- **Colors** — that filament's official colors with their names. **Custom
  color** opens a hex field and a color picker for anything else.
- **OrcaSlicer profile** — follows the filament (Bambu PLA Matte for Bambu Lab
  PLA Matte) and is sent to OrcaSlicer on filament sync. **Change** picks
  another profile of the same material: the brand's, a generic one or yours.
- **Feed** and **Retract**.
- Plugin sections, e.g. Spoolman's spool for this slot.

**Dry** under the slots starts the ACE dryer with a preset (PLA, PLA+,
PETG, TPU, ABS/ASA, PA/PC and three custom ones); the presets are edited
under **Settings → Filament → Dryer presets**.

### Importing your own OrcaSlicer profiles

**Settings → Filament → OrcaSlicer profiles → Import** takes a **ZIP** of
your OrcaSlicer filament folder or individual **.json** profiles (in
OrcaSlicer: **Help → Show Configuration Folder → user/<id>/filament/**).
**Manage** lists them and deletes single profiles.

### Visible brands

**Settings → Filament → Visible brands** limits which brands the slot editor
offers. Nothing selected shows all; Generic and your own profiles always
show.

### Spoolman integration

Turn on the Spoolman plugin under **Settings → Plugins** and open its
**Settings** to enter the server URL (e.g. `http://spoolman:7912`) and the
sync rate in seconds (`0` syncs only when a print finishes). Assign spools
per slot in the slot editor or the print dialog. The dashboard then shows
each slot's remaining grams, and usage is reported to Spoolman as you print.

---

## Notifications

**Settings → Notifications** sends print events to your phone from the
bridge itself, so they arrive with no browser open:

- **ntfy** — server (default `https://ntfy.sh`), a topic you subscribe to in
  the ntfy app, and an optional access token.
- **Telegram** — your bot's token and the chat ID to message.
- **Webhook** — a URL that receives a JSON POST (Home Assistant, n8n, …) with
  `title`, `message` and the raw `event`. A Discord webhook URL gets a card
  instead (always a blue bar): the file, time taken, filament used (finished
  prints) and a camera snapshot.

Tokens and the webhook URL are not shown again once saved: the field says
**Saved, type to replace**.

Choose the events: finished, failed, paused/runout and first layer done are
on by default; started, upload done and cancelled are optional. First layer
done fires when the printer starts layer 2, so the Discord snapshot shows the
first layer while the print can still be stopped. Save, then **Send test
notification**. The bell shows for each event which channels it reached.

---

## Multi-Printer Setup

KX-Bridge can manage several printers from one running instance.

- **Add a printer:** **Settings → Printers → Add printer** with the IP;
  credentials are fetched automatically. Each printer gets its own port
  (7125, 7126, …).
- **Switch printers:** the printer name in the top bar opens a list of all
  printers with their state; the top bar also shows the others' state on
  wide screens. The bell merges events from all printers.
- **Edit or remove:** **Settings → Printers**. **Edit** changes the current
  printer's name, IP and smart plug; **Open** goes to another printer's
  settings; the trash icon removes a printer after confirming.

---

## Power Switch Feature

The power switch feature lets the bridge turn an external **smart plug**
on or off, and query its state. It is **not** a connection to the
printer's own internal power management, since the printer has no
remotely controllable power state of its own. You need a smart plug
wired between the wall outlet and the printer's power supply.

Configure it under **Settings → Printers → Edit**, one of two ways:

**Home Assistant** (any plug Home Assistant controls):

- **Home Assistant URL** — e.g. `http://homeassistant.local:8123`.
- **Plug entity** — the plug's entity ID, e.g. `switch.kobra_x`.
- **Long-lived access token** — create one in Home Assistant under your
  profile → **Security → Long-lived access tokens**.
- **Power sensor** (optional) — the plug's power sensor, e.g.
  `sensor.kobra_x_power`, if the plug measures power.

**Plain URLs** (Tasmota, Shelly), three URLs the bridge calls with `GET`:

- **Power-On URL** — called to switch the plug on.
- **Power-Off URL** — called to switch the plug off.
- **Status URL** — polled to show the current on/off state.

For a Tasmota device, these are typically of the form:

```
http://192.168.x.x/cm?cmnd=Power%20on
http://192.168.x.x/cm?cmnd=Power%20off
http://192.168.x.x/cm?cmnd=Power
```

replacing `192.168.x.x` with the smart plug's own IP address (not the
printer's). When both are filled in, Home Assistant is used.

Once configured, **Control** on the dashboard shows a **Printer power**
switch with the plug's current state, or the printer's live power draw in
watts when a power sensor is set. Turning it off asks for
confirmation, since it cuts power to whatever is plugged in, so make sure
nothing is printing.

---

## Settings Reference

**Settings** (sliders icon, top right) has these sections:

- **Printers** — add, edit (name, IP, smart plug) and remove printers.
- **Printing** — open the print dialog for new uploads, single-color
  default slot, auto-leveling, vibration compensation, spaghetti detection,
  camera on at print
  start, delete the file from the printer after a successful print, and the
  browser-upload warning.
- **Filament** — OrcaSlicer profile import, visible brands and dryer
  presets.
- **Notifications** — see [Notifications](#notifications).
- **Plugins** — turn plugins on or off (restarts the bridge) and open their
  settings.
- **System** — version and updates, live logs, HTTP request logging and
  restarting the bridge.

Changes are collected and applied with **Save and restart**, which writes
`config.ini` and restarts the bridge.

---

## Troubleshooting Basics

- **Logs:** **Settings → System → Logs** shows the live log with an
  errors/warnings filter and a download of the full log file.
- **"Wrong MQTT credentials" on start:** re-add the printer via
  **Settings → Printers → Add printer**, or see the credential-refresh steps in the README's
  [Troubleshooting](README.md#-troubleshooting) section.
- **Printer not found / no LAN mode:** confirm LAN mode is enabled on the
  printer's display and that the printer and bridge are on the same
  network.
- **Docker permission errors, upgrading from old versions, and other
  install-level issues:** see the README's own
  [Troubleshooting](README.md#-troubleshooting) section.

For anything not covered here or in the README, please check or open an
issue on the project's Gitea page:
<https://gitea.it-drui.de/viewit/KX-Bridge-Release/issues>.

---

## Camera / OrcaSlicer-KX / Obico

- **Camera:** the dashboard plays the printer's live stream directly; no
  separate setup is required beyond having the printer connected.
- **OrcaSlicer-KX:** for filament brand/color to sync correctly into
  OrcaSlicer's AMS view, use the patched community build — see the
  README's [Recommended Slicer](README.md#-recommended-slicer) section for
  the download link and what it changes.
- **Obico:** self-hosted failure-detection and time-lapse integration runs
  through the separate `moonraker-obico` container, configured via
  `moonraker-obico.cfg` (turn on the Obico plugin under **Settings → Plugins**).
  Full setup instructions live in the README's
  [Community & Integrations](README.md#-community--integrations) section.
