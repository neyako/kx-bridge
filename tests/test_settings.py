"""
Tests für /api/settings — Lesen und Schreiben der Verbindungseinstellungen.
"""
import configparser
import json
import pytest
import tempfile
import pathlib


@pytest.mark.asyncio
async def test_settings_get_returns_200(client):
    c, _ = client
    resp = await c.get("/api/settings")
    assert resp.status == 200


@pytest.mark.asyncio
async def test_settings_get_schema(client):
    c, _ = client
    data = await (await c.get("/api/settings")).json()
    for key in ("printer_ip", "mqtt_port", "username", "password", "device_id", "mode_id"):
        assert key in data


@pytest.mark.asyncio
async def test_settings_get_empty_when_unconfigured(client):
    """Frische Bridge ohne Zugangsdaten → printer_ip und device_id leer."""
    c, _ = client
    data = await (await c.get("/api/settings")).json()
    assert data["printer_ip"] == ""
    assert data["device_id"]  == ""


@pytest.mark.asyncio
async def test_settings_get_returns_configured_values(client_configured):
    """Bridge mit Zugangsdaten → Werte korrekt zurückgegeben."""
    c, _ = client_configured
    data = await (await c.get("/api/settings")).json()
    assert data["printer_ip"] == "192.168.1.100"
    assert data["device_id"]  == "abc123deadbeef"


@pytest.mark.asyncio
async def test_settings_post_invalid_json_returns_400(client):
    """A malformed/non-JSON body must be a clean 400, not an unhandled 500
    with a raw JSONDecodeError traceback (code review finding)."""
    c, _ = client
    resp = await c.post("/api/settings", data=b"not json", headers={"Content-Type": "application/json"})
    assert resp.status == 400


@pytest.mark.asyncio
async def test_settings_post_writes_config_ini(client):
    """POST /api/settings schreibt Werte in config.ini (Migration von .env, v0.9.x)."""
    c, bridge = client

    with tempfile.TemporaryDirectory() as tmpdir:
        config_path = pathlib.Path(tmpdir) / "config.ini"
        bridge._find_config_path = lambda: config_path
        bridge._restart_bridge = lambda: None  # POST triggers a restart — don't kill the test process

        resp = await c.post("/api/settings", json={
            "printer_ip": "10.0.0.5",
            "mqtt_port":  9883,
            "username":   "userABCD",
            "password":   "secret123",
            "device_id":  "deadbeef01234567",
            "mode_id":    "20030",
        })
        assert resp.status == 200

        content = config_path.read_text()
        assert "printer_ip = 10.0.0.5"       in content
        assert "username = userABCD"         in content
        assert "device_id = deadbeef01234567" in content


@pytest.mark.asyncio
async def test_settings_post_preserves_existing_keys(client):
    """POST darf unbekannte Sections/Optionen in config.ini nicht löschen (z.B. Spoolman-Server)."""
    c, bridge = client

    with tempfile.TemporaryDirectory() as tmpdir:
        config_path = pathlib.Path(tmpdir) / "config.ini"
        config_path.write_text(
            "[spoolman]\nserver = http://192.168.1.50:7912\n\n"
            "[connection]\nprinter_ip = old\n"
        )
        bridge._find_config_path = lambda: config_path
        bridge._restart_bridge = lambda: None

        await c.post("/api/settings", json={"printer_ip": "10.0.0.99"})

        content = config_path.read_text()
        assert "server = http://192.168.1.50:7912" in content
        assert "printer_ip = 10.0.0.99" in content


@pytest.mark.asyncio
async def test_secrets_are_masked_and_kept_on_save(client):
    """The API answers any origin: stored secrets go out as a mask, and the
    mask posted back (the UI sends the whole GET object) keeps them."""
    from bridge_plugin_schema import SECRET_MASK
    c, bridge = client
    bridge._args.password, bridge._args.power_ha_token = "mqtt-secret", "ha-secret"

    data = await (await c.get("/api/settings")).json()
    assert data["password"] == SECRET_MASK and data["power_ha_token"] == SECRET_MASK
    assert "ha-secret" not in json.dumps(data) and "mqtt-secret" not in json.dumps(data)

    with tempfile.TemporaryDirectory() as tmpdir:
        config_path = pathlib.Path(tmpdir) / "config.ini"
        bridge._find_config_path = lambda: config_path
        bridge._restart_bridge = lambda: None
        data.update(printer_ip="10.0.0.5", printer_name="")
        del data["printer_name"]  # a POST without the name keeps it
        config_path.write_text("[bridge]\nprinter_name = Workbench\n")
        assert (await c.post("/api/settings", json=data)).status == 200
        content = config_path.read_text()
    assert "power_ha_token = ha-secret" in content and "password = mqtt-secret" in content
    assert "printer_name = Workbench" in content


@pytest.mark.asyncio
async def test_printer_one_plug_override_is_updated(client):
    """Printer 1 reads its own [printer_1] plug settings before [connection]:
    a save has to update both, or the old override keeps winning."""
    c, bridge = client
    bridge._printer_id = "1"
    with tempfile.TemporaryDirectory() as tmpdir:
        config_path = pathlib.Path(tmpdir) / "config.ini"
        config_path.write_text("[printer_1]\nprinter_ip = 10.0.0.1\npower_ha_entity = switch.old_one\n")
        bridge._find_config_path = lambda: config_path
        bridge._restart_bridge = lambda: None
        assert (await c.post("/api/settings", json={"power_ha_entity": "switch.new_1"})).status == 200
        cfg = configparser.ConfigParser(interpolation=None)
        cfg.read(config_path)
    assert cfg["printer_1"]["power_ha_entity"] == cfg["connection"]["power_ha_entity"] == "switch.new_1"
