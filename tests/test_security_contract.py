import pytest


@pytest.mark.asyncio
async def test_optional_api_key_protects_moonraker_without_affecting_default(client):
    c, bridge = client
    bridge._args.api_key = "test-key"

    assert (await c.get("/server/info")).status == 401
    assert (await c.get("/server/info", headers={"X-Api-Key": "wrong"})).status == 401
    assert (await c.get("/server/info", headers={"X-Api-Key": "test-key"})).status == 200


@pytest.mark.asyncio
async def test_settings_does_not_return_printer_credentials(client_configured):
    c, _ = client_configured
    data = await (await c.get("/api/settings")).json()
    assert "username" not in data
    assert "password" not in data


@pytest.mark.asyncio
async def test_anonymous_access_and_browser_origin_boundary(client):
    c, bridge = client
    assert (await c.get("/server/info")).status == 200
    response = await c.post("/api/temperature", json={"nozzle": 200}, headers={"Origin": "https://unrelated.example"})
    assert response.status == 403
    bridge.client.publish_web.assert_not_called()
    bridge._all_bridges["2"] = bridge
    origin = str(c.make_url("/")).rstrip("/")
    response = await c.options("/api/temperature", headers={"Origin": origin})
    assert response.status == 204
    assert response.headers["Access-Control-Allow-Origin"] == origin


@pytest.mark.asyncio
async def test_optional_key_dashboard_session_and_websocket(client):
    c, bridge = client
    bridge._args.api_key = "test-key"
    assert "API key" in await (await c.get("/")).text()
    assert (await c.get("/api/settings")).status == 401
    assert (await c.post("/access/login", data={"api_key": "wrong"})).status == 401
    response = await c.post("/access/login", data={"api_key": "test-key"}, allow_redirects=False)
    assert response.status == 303
    assert "HttpOnly" in response.headers["Set-Cookie"]
    assert "test-key" not in response.headers["Set-Cookie"]
    assert (await c.get("/api/settings")).status == 200
    async with c.ws_connect("/websocket") as ws:
        assert (await ws.receive_json())["method"] == "notify_klippy_disconnected"
        await ws.receive_json()
        await ws.send_json(42)
        assert (await ws.receive_json())["error"]["code"] == -32600
        await ws.send_json({"id": 1, "method": "server.info"})
        assert (await ws.receive_json())["result"]["klippy_connected"] is False
        bridge.client.is_connected.return_value = True
        await ws.send_json({"id": 2, "method": "printer.info"})
        assert (await ws.receive_json())["result"]["state"] == "ready"


@pytest.mark.asyncio
@pytest.mark.parametrize("path,body", [
    ("/api/fan", {"speed": "oops"}),
    ("/api/light", {"brightness": -1}),
    ("/api/speed", {"mode": 5}),
    ("/api/axis", {"distance": "NaN"}),
    ("/api/axis", {"axis": 9}),
    ("/api/temperature", {"nozzle": 200, "bed": 101}),
    ("/api/temperature", {"nozzle": "Infinity"}),
    ("/api/ams/set_slot", {"color": [255, -1, 255]}),
    ("/api/ams/feed", {"slot_index": 99}),
    ("/api/ace/dry", {"duration": "bad"}),
    ("/printer/gcode/script", {"script": "M104 S400"}),
    ("/api/temperature", []),
])
async def test_invalid_controls_never_reach_printer(client, path, body):
    c, bridge = client
    assert (await c.post(path, json=body)).status == 400
    bridge.client.publish.assert_not_called()
    bridge.client.publish_web.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("reply,status", [(None, 504), ({"state": "failed", "code": 10112}, 502), ({"code": 200, "state": "done"}, 200)])
async def test_print_reports_confirmation_not_optimistic_success(client, reply, status):
    c, bridge = client
    bridge.client.publish.return_value = reply
    bridge._state["file_ready"] = "part.gcode"
    response = await c.post("/printer/print/start", json={"filename": "part.gcode"})
    assert response.status == status
    assert bridge._state["file_ready"] == ("" if status == 200 else "part.gcode")


@pytest.mark.asyncio
async def test_upload_collision_and_signed_download(client):
    from aiohttp import FormData
    from pathlib import Path
    from urllib.parse import urlsplit
    from aiohttp.test_utils import make_mocked_request
    c, bridge = client
    bridge._args.api_key = "test-key"
    bridge.client.upload_gcode.return_value = {"code": 200}
    for content in (b"; first\n", b"; second\n"):
        data = FormData()
        data.add_field("file", content, filename="part.gcode", content_type="application/octet-stream")
        response = await c.post("/server/files/upload", data=data, headers={"X-Api-Key": "test-key"})
        assert response.status == 201, await response.text()
        assert (await response.json())["result"]["print_started"] is False
    rows = bridge._store.list_files()
    assert len({r["filename"] for r in rows}) == 2
    assert len({r["path"] for r in rows}) == 2
    assert {Path(r["path"]).read_bytes() for r in rows} == {b"; first\n", b"; second\n"}
    row = rows[0]
    req = make_mocked_request("GET", "/", headers={"Host": "bridge.local:7125"})
    url = urlsplit(bridge._serve_url(req, row["path"]))
    assert (await c.get(url.path)).status == 401
    response = await c.get(url.path + "?" + url.query)
    assert response.status == 200
    assert await response.read() == Path(row["path"]).read_bytes()
    bridge._store.delete_file(row["id"])
    assert (await c.get(url.path + "?" + url.query)).status == 404
    assert Path(rows[1]["path"]).is_file()


@pytest.mark.asyncio
async def test_upload_rejects_oversize_without_sending_to_printer(client):
    from aiohttp import FormData
    from pathlib import Path
    c, bridge = client
    bridge._args.max_upload_mb = 1
    data = FormData()
    data.add_field("file", b"x" * (1024 * 1024 + 1), filename="large.gcode")
    assert (await c.post("/server/files/upload", data=data)).status == 413
    bridge.client.upload_gcode.assert_not_called()
    assert not list(Path(bridge._store._gcode_dir).glob(".receiving-*"))
    assert not bridge._store.list_files()


@pytest.mark.asyncio
async def test_serve_ignores_unregistered_and_outside_paths(client, tmp_path):
    from pathlib import Path
    c, bridge = client
    store = bridge._store
    unregistered = Path(store._gcode_dir) / "orphan.gcode"
    unregistered.write_text("orphan")
    assert (await c.get("/serve/orphan.gcode")).status == 404
    outside = tmp_path / "outside.gcode"
    outside.write_text("outside")
    store.save_file("outside", "outside.gcode", b"test")
    with store._lock:
        store._conn.execute("UPDATE gcode_files SET path=? WHERE id='outside'", (str(outside),))
        store._conn.commit()
    assert (await c.get("/serve/outside.gcode")).status == 404


def test_legacy_shared_path_survives_deleting_one_alias(tmp_path):
    from pathlib import Path
    from kobrax_moonraker_bridge import GCodeStore
    store = GCodeStore(str(tmp_path))
    first = store.save_file("a", "a.gcode", b"one")
    store.save_file("b", "b.gcode", b"two")
    with store._lock:
        store._conn.execute("UPDATE gcode_files SET path=? WHERE id='b'", (first,))
        store._conn.commit()
    store.delete_file("a")
    assert Path(first).read_bytes() == b"one"
    store.delete_file("b")
    assert not Path(first).exists()


@pytest.mark.asyncio
async def test_cancelled_transfer_waits_for_worker_cleanup():
    import asyncio
    import threading
    from kobrax_moonraker_bridge import KobraXBridge
    started, finish = threading.Event(), threading.Event()
    def work():
        started.set()
        assert finish.wait(2)
    task = asyncio.create_task(KobraXBridge._transfer_step(work))
    await asyncio.to_thread(started.wait, 1)
    task.cancel()
    await asyncio.sleep(0)
    assert not task.done()
    finish.set()
    with pytest.raises(asyncio.CancelledError):
        await task


@pytest.mark.asyncio
async def test_file_action_waiter_cannot_be_overwritten(client):
    import asyncio
    import threading
    _, bridge = client
    sent = threading.Event()
    task = asyncio.create_task(asyncio.to_thread(bridge._wait_for_file_action, "listLocal", sent.set, 2))
    await asyncio.to_thread(sent.wait, 1)
    with pytest.raises(RuntimeError, match="pending"):
        bridge._wait_for_file_action("listLocal", lambda: None)
    bridge._on_file({"action": "listLocal", "code": 200})
    assert (await task)["code"] == 200
    assert not bridge._file_action_waiters


@pytest.mark.asyncio
async def test_h264_timeout_and_cancellation_remove_subscriber(client, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from aiohttp.test_utils import make_mocked_request
    _, bridge = client
    bridge._state["camera_url"] = "http://printer.invalid/video"
    bridge.camera_cache.ensure_running = AsyncMock()
    async def timeout(awaitable, timeout):
        awaitable.close()
        raise asyncio.TimeoutError
    monkeypatch.setattr(asyncio, "wait_for", timeout)
    response = await bridge.handle_camera_h264(make_mocked_request("GET", "/api/camera/h264"))
    assert response.status == 503
    assert not bridge.camera_cache.h264_subscribers


def test_failed_update_restores_files_and_version(tmp_path, monkeypatch):
    import os
    from kobrax_moonraker_bridge import _replace_update_files
    paths = [tmp_path / "bridge.py", tmp_path / "client.py", tmp_path / "VERSION"]
    for path in paths:
        path.write_bytes(b"old")
    replace = os.replace
    def fail_on_version(src, dest):
        if dest == paths[2] and str(src).endswith("/2"):
            raise OSError("disk error")
        replace(src, dest)
    monkeypatch.setattr(os, "replace", fail_on_version)
    with pytest.raises(OSError, match="disk error"):
        _replace_update_files([(p, b"new") for p in paths])
    assert all(p.read_bytes() == b"old" for p in paths)
    assert not list(tmp_path.glob(".kx-update-*"))


def test_config_migration_preserves_optional_access_and_tls_settings(tmp_path):
    import configparser
    import config_loader
    env = tmp_path / ".env"
    env.write_text("BRIDGE_API_KEY=local-key\nMAX_UPLOAD_MB=100\nMQTT_CERT_FILE=/tls/client.crt\nMQTT_KEY_FILE=/tls/client.key\nMQTT_CA_FILE=/tls/ca.pem\nMQTT_TLS_FINGERPRINT=abc\n")
    config_path = tmp_path / "config.ini"
    config_loader.migrate_env_to_config(env, config_path)
    config = configparser.ConfigParser()
    config.read(config_path)
    assert config["bridge"]["api_key"] == "local-key"
    assert config["bridge"]["max_upload_mb"] == "100"
    assert config["connection"]["key_file"] == "/tls/client.key"
    assert config["connection"]["ca_file"] == "/tls/ca.pem"
    assert isinstance(config_loader.BRIDGE_API_KEY, str)
    assert isinstance(config_loader.MAX_UPLOAD_MB, int)


def test_config_tracks_disk_values_without_claiming_environment_overrides(tmp_path, monkeypatch):
    import config_loader
    monkeypatch.setenv("BRIDGE_API_KEY", "process-key")
    monkeypatch.delenv("MQTT_CA_FILE", raising=False)
    monkeypatch.setattr(config_loader, "LOADED_ENV_KEYS", set())
    path = tmp_path / "config.ini"
    path.write_text("[bridge]\napi_key=disk-key\n[connection]\nca_file=/tls/ca.pem\n")
    config_loader._load_config_file(path)
    assert "MQTT_CA_FILE" in config_loader.LOADED_ENV_KEYS
    assert "BRIDGE_API_KEY" not in config_loader.LOADED_ENV_KEYS


def test_credential_helpers_redact_verbose_output(tmp_path, monkeypatch, capsys):
    import json
    import sys
    import fetch_credentials
    import extract_credentials
    info = tmp_path / "info.json"
    ctrl = tmp_path / "ctrl.json"
    info.write_text(json.dumps({"token": "fake-token-that-must-not-be-printed"}))
    ctrl.write_text(json.dumps({"data": {"info": "fake", "token": "fake-secret-iv"}}))
    monkeypatch.setattr(fetch_credentials, "decrypt_text", lambda *a: {
        "username": "fake-private-user", "password": "fake-private-password",
        "devicepk": "fake-private-key", "token": "fake-extra-token",
    })
    monkeypatch.setattr(sys, "argv", ["fetch_credentials", "--info", str(info), "--ctrl", str(ctrl), "--verbose"])
    fetch_credentials.main()
    output = capsys.readouterr().out
    for value in ("fake-token-that-must-not-be-printed", "fake-secret-iv", "fake-private-user", "fake-private-password", "fake-private-key", "fake-extra-token"):
        assert value not in output
    monkeypatch.setattr(extract_credentials, "read_process", lambda pid: [b"mock memory"])
    monkeypatch.setattr(extract_credentials, "search_chunks", lambda chunks: {
        "usernames": [("fake-private-user", 1)],
        "passwords": [("fake-private-password", 2), ("fake-second-password", 1)],
        "device_ids": [("mock-device", 1)], "ips": [("192.168.1.1", 1)],
    })
    monkeypatch.setattr(sys, "argv", ["extract_credentials", "--pid", "1", "--verbose"])
    extract_credentials.main()
    output = capsys.readouterr().out
    assert "fake-private" not in output and "fake-second-password" not in output
