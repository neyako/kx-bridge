"""Notifications plugin (plugins/notify): ntfy / Telegram / webhook push for the
bridge's print event feed.

The hook only queues; one worker thread makes the HTTP calls and writes the
per-channel outcome to event["sent"]. requests.post is mocked everywhere, so
nothing here touches the network.
"""
import argparse
import configparser
import json
import logging
import pathlib
import threading
from unittest.mock import MagicMock, patch

import pytest
import requests
from aiohttp.test_utils import TestClient, TestServer

from kobrax_moonraker_bridge import KobraXBridge, build_app

NTFY = dict(notify_ntfy_enabled=1, notify_ntfy_topic="prints")
TELEGRAM = dict(notify_telegram_enabled=1, notify_telegram_token="123:SECRET", notify_telegram_chat="-1001")
WEBHOOK = dict(notify_webhook_enabled=1, notify_webhook_url="http://hook.local/in")


@pytest.fixture
def bridge(tmp_path, monkeypatch):
    # hermetic: a developer's real config.ini may have the plugin switched off
    monkeypatch.setattr("kobrax_moonraker_bridge._disabled_plugin_ids", lambda: set())
    mqtt = MagicMock()
    mqtt.callbacks = {}
    mqtt.connected = False
    args = argparse.Namespace(
        printer_ip="", mqtt_port=9883, username="", password="", mode_id="20030",
        device_id="", host="127.0.0.1", port=7125, data_dir=str(tmp_path))
    b = KobraXBridge(mqtt, args=args, cfg_path=tmp_path / "config.ini")
    b._state["printer_name"] = "Kobra X"
    return b


@pytest.fixture
def notify(bridge):
    plugin = bridge._plugins.get_instance("notify")
    assert plugin is not None
    return plugin


def _configure(plugin, **values):
    """Sets the plugin's settings the way /api/settings does: declared defaults plus `values`."""
    cp = configparser.ConfigParser(interpolation=None)
    defaults = {f["key"]: f["default"] for f in plugin.settings_fields()}
    plugin.cfg.apply(cp, {**defaults, **values})
    plugin.cfg.refresh_from(cp)


def _emit(bridge, kind, title="Print finished", text="dragon.gcode", **extra):
    """Emits through the real event feed (and so the real hook dispatch); returns the live entry."""
    bridge._emit_event(kind, title, text, **extra)
    return bridge._events[-1]


def _drain(plugin):
    """Waits (bounded) until the worker has handled everything queued so far."""
    t = threading.Thread(target=plugin._queue.join, daemon=True)
    t.start()
    t.join(5)
    assert not t.is_alive(), "notify worker did not finish"


# ── loading ─────────────────────────────────────────────────────────────────

def test_plugin_loads_and_every_label_has_en_and_de_text(bridge):
    lp = bridge._plugins.get("notify")
    assert (lp.state, lp.settings_errors) == ("ok", [])
    labels = {f["label_key"] for f in lp.instance.settings_fields()}
    for lang in ("en", "de"):
        texts = json.loads((pathlib.Path(lp.path) / "lang" / f"{lang}.json").read_text(encoding="utf-8"))
        assert labels <= texts.keys(), lang


# ── which events are sent ───────────────────────────────────────────────────

@pytest.mark.parametrize("kind,sent", [("finish", True), ("fail", True), ("pause", True),
                                       ("start", False), ("cancel", False), ("upload", False)])
def test_default_toggles_decide_which_events_are_sent(bridge, notify, kind, sent):
    _configure(notify, **NTFY)
    with patch("requests.post") as post:
        event = _emit(bridge, kind)
        _drain(notify)
    assert post.called is sent
    assert ("sent" in event) is sent


def test_toggles_follow_the_settings(bridge, notify):
    _configure(notify, **NTFY, notify_on_start=1, notify_on_finish=0)
    with patch("requests.post"):
        started, finished = _emit(bridge, "start"), _emit(bridge, "finish")
        _drain(notify)
    assert "sent" in started
    assert "sent" not in finished


def test_channel_needs_its_enabled_flag_and_its_values(bridge, notify):
    with patch("requests.post") as post:
        _configure(notify, notify_ntfy_topic="prints", notify_webhook_url="http://hook.local/in")  # not enabled
        assert not notify.is_configured()
        disabled = _emit(bridge, "finish")
        _configure(notify, notify_ntfy_enabled=1)                # enabled, but no topic
        assert not notify.is_configured()
        no_values = _emit(bridge, "finish")
        _configure(notify, **NTFY, notify_telegram_enabled=1)   # telegram enabled, but no token/chat
        assert notify.is_configured()
        partial = _emit(bridge, "finish")
        _drain(notify)
    assert "sent" not in disabled and "sent" not in no_values
    assert partial["sent"] == {"ntfy": True}                     # only attempted channels are listed
    assert post.call_count == 1


# ── what is sent ────────────────────────────────────────────────────────────

def test_ntfy_json_payload_and_bearer_token(bridge, notify):
    _configure(notify, **NTFY, notify_ntfy_server="https://ntfy.example.com/", notify_ntfy_token="tk_abc")
    with patch("requests.post") as post:
        event = _emit(bridge, "fail", "Nozzle temperature abnormal", "dragon.gcode", code=10501)
        _drain(notify)
    post.assert_called_once()
    assert post.call_args.args == ("https://ntfy.example.com/",)
    assert post.call_args.kwargs["json"] == {
        "topic": "prints", "title": "Kobra X · Nozzle temperature abnormal",
        "message": "dragon.gcode · Code 10501", "tags": ["x"], "priority": 4}
    assert post.call_args.kwargs["headers"] == {"Authorization": "Bearer tk_abc"}
    assert post.call_args.kwargs["timeout"] == 10
    assert event["sent"] == {"ntfy": True}

    _configure(notify, **NTFY)                                   # default server, no token
    with patch("requests.post") as post:
        _emit(bridge, "finish")
        _drain(notify)
    assert post.call_args.args == ("https://ntfy.sh/",)
    assert post.call_args.kwargs["headers"] == {}
    assert post.call_args.kwargs["json"]["tags"] == ["white_check_mark"]
    assert post.call_args.kwargs["json"]["priority"] == 3


def test_telegram_url_and_payload(bridge, notify):
    _configure(notify, **TELEGRAM)
    with patch("requests.post") as post:
        _emit(bridge, "finish")
        _drain(notify)
    assert post.call_args.args == ("https://api.telegram.org/bot123:SECRET/sendMessage",)
    assert post.call_args.kwargs["json"] == {
        "chat_id": "-1001", "text": "Kobra X · Print finished\ndragon.gcode"}
    assert post.call_args.kwargs["timeout"] == 10


def test_webhook_payload_is_the_event_without_sent(bridge, notify):
    _configure(notify, **WEBHOOK)
    with patch("requests.post") as post:
        event = _emit(bridge, "finish", "Print finished", "dragon.gcode",
                      file="dragon.gcode", sent={"stale": True})
        _drain(notify)
    assert post.call_args.args == ("http://hook.local/in",)
    assert post.call_args.kwargs["json"] == {
        "printer": "Kobra X",
        "title": "Kobra X · Print finished",
        "message": "dragon.gcode",
        "event": {"id": event["id"], "ts": event["ts"], "kind": "finish", "title": "Print finished",
                  "text": "dragon.gcode", "file": "dragon.gcode"},
    }
    assert event["sent"] == {"webhook": True}


def test_message_body_adds_code_and_upload_colors(bridge, notify):
    _configure(notify, **WEBHOOK, notify_on_upload=1)
    with patch("requests.post") as post:
        _emit(bridge, "upload", "Uploaded 1.2 MB", "dragon.gcode", file="dragon.gcode",
              colors_used=2, colors_total=4)
        _emit(bridge, "fail", "Filament runout", "dragon.gcode", code=10203)
        _drain(notify)
    assert [c.kwargs["json"]["message"] for c in post.call_args_list] == [
        "dragon.gcode · 2 of 4 colors used", "dragon.gcode · Code 10203"]


def test_discord_gets_a_card_with_the_details_and_a_snapshot(bridge, notify, tmp_path):
    hook = "https://discord.com/api/webhooks/1/SECRET"
    _configure(notify, notify_webhook_enabled=1, notify_webhook_url=hook)
    gcode = tmp_path / "dragon.gcode"
    gcode.write_bytes(b"G1 X1\n; total filament used [g] = 21.04\n")
    bridge._store.save_file(file_id="d1", filename="dragon.gcode", data=gcode.read_bytes())
    jpeg = MagicMock(ok=True, content=b"\xff\xd8jpeg", headers={"Content-Type": "image/jpeg"})
    with patch("requests.post") as post, patch("requests.get", return_value=jpeg) as get:
        _emit(bridge, "finish", file="dragon.gcode", duration=3270)
        _drain(notify)
    assert get.call_args.args == ("http://127.0.0.1:7125/api/camera/snapshot",)
    assert post.call_args.args == (hook,)
    assert json.loads(post.call_args.kwargs["data"]["payload_json"]) == {"embeds": [{
        "title": "Print finished", "color": 0x2ECC71, "image": {"url": "attachment://snapshot.jpg"},
        "description": "Kobra X: dragon\nTime: 54m\nFilament: 21.0g"}]}
    assert post.call_args.kwargs["files"] == {"files[0]": ("snapshot.jpg", b"\xff\xd8jpeg", "image/jpeg")}


def test_discord_card_without_a_camera_is_plain_json(bridge, notify):
    _configure(notify, notify_webhook_enabled=1, notify_webhook_url="https://discord.com/api/webhooks/1/SECRET")
    with patch("requests.post") as post, patch("requests.get", side_effect=requests.ConnectionError()):
        _emit(bridge, "fail", "Filament runout", "dragon.gcode", code=10203)
        _drain(notify)
    assert post.call_args.kwargs["json"] == {"embeds": [{
        "title": "Filament runout", "color": 0xE74C3C, "description": "Kobra X: dragon\nCode 10203"}]}


# ── delivery behaviour ──────────────────────────────────────────────────────

def test_failing_channel_is_recorded_and_the_others_still_send(bridge, notify):
    _configure(notify, **NTFY, **TELEGRAM, **WEBHOOK)
    server_error = requests.Response()
    server_error.status_code = 500

    def post(url, **kwargs):
        if "telegram" in url:
            raise requests.ConnectionError("unreachable")
        return server_error if "hook.local" in url else MagicMock()

    with patch("requests.post", side_effect=post) as mock_post:
        event = _emit(bridge, "finish")
        _drain(notify)
    assert event["sent"] == {"ntfy": True, "telegram": False, "webhook": False}
    assert mock_post.call_count == 3


def test_failure_logs_never_contain_secrets(bridge, notify, caplog):
    _configure(notify, **TELEGRAM, notify_webhook_enabled=1, notify_webhook_url="http://hook.local/SECRET")
    unreachable = requests.ConnectionError("Max retries exceeded with url: /bot123:SECRET/sendMessage")
    rejected = requests.Response()
    rejected.status_code, rejected.url = 500, "http://hook.local/SECRET"

    def post(url, **kwargs):
        if "telegram" in url:
            raise unreachable
        return rejected

    with caplog.at_level(logging.WARNING, logger="bridge"), patch("requests.post", side_effect=post):
        _emit(bridge, "finish")
        _drain(notify)
    assert "telegram failed: ConnectionError" in caplog.text
    assert "webhook failed: HTTPError (HTTP 500)" in caplog.text
    assert "SECRET" not in caplog.text


def test_message_is_built_at_send_time_from_the_live_event(bridge, notify):
    """The bridge patches a pause reason into the feed entry after emitting it
    (pausing -> paused); a message sent after that point must carry it."""
    _configure(notify, **NTFY)
    release = threading.Event()
    sent_json = []

    def post(url, **kwargs):
        sent_json.append(kwargs["json"])
        if len(sent_json) == 1:                                  # keep the worker busy on the first job
            assert release.wait(5)
        return MagicMock()

    with patch("requests.post", side_effect=post):
        _emit(bridge, "finish")
        pause = _emit(bridge, "pause", "Paused", "dragon.gcode", code=0)  # queued behind it
        pause.update(title="Filament runout", code=10203)
        release.set()
        _drain(notify)
    assert sent_json[1]["title"] == "Kobra X · Filament runout"
    assert sent_json[1]["message"] == "dragon.gcode · Code 10203"


def test_hook_only_queues_and_never_posts_on_the_calling_thread(bridge, notify):
    _configure(notify, **NTFY)
    release = threading.Event()
    posted_from = []

    def slow_post(url, **kwargs):
        posted_from.append(threading.current_thread())
        assert release.wait(5)
        return MagicMock()

    with patch("requests.post", side_effect=slow_post):
        event = _emit(bridge, "finish")                          # returns while the post is still blocked
        assert "sent" not in event
        release.set()
        _drain(notify)
    assert posted_from and threading.current_thread() not in posted_from
    assert event["sent"] == {"ntfy": True}


# ── through the app: settings save, event feed, test route ──────────────────

@pytest.mark.asyncio
async def test_saved_settings_apply_at_once_and_delivery_shows_in_the_event_feed(bridge, notify):
    bridge._restart_bridge = lambda: None
    async with TestClient(TestServer(build_app(bridge))) as c:
        resp = await c.post("/api/settings", json={
            "printer_ip": "192.168.1.50", "mqtt_port": 9883,
            "notify_ntfy_enabled": True, "notify_ntfy_topic": "prints", "notify_on_start": True})
        assert resp.status == 200
        with patch("requests.post"):
            _emit(bridge, "start")
            _drain(notify)
        events = (await (await c.get("/kx/events")).json())["result"]
    assert events[0]["kind"] == "start"
    assert events[0]["sent"] == {"ntfy": True}


@pytest.mark.asyncio
async def test_test_route_reports_each_channel_and_runs_off_the_event_loop(bridge, notify):
    _configure(notify, **NTFY, **TELEGRAM)
    posted_from = []

    def post(url, **kwargs):
        posted_from.append(threading.current_thread())
        if "telegram" in url:
            raise requests.ConnectionError("unreachable")
        return MagicMock()

    async with TestClient(TestServer(build_app(bridge))) as c:
        with patch("requests.post", side_effect=post) as mock_post:
            resp = await c.post("/kx/plugin/notify/test")
            body = await resp.json()
    assert resp.status == 200
    assert body == {"result": {"ntfy": True, "telegram": False}}
    assert mock_post.call_args_list[0].kwargs["json"]["message"] == "KX-Bridge can reach you."
    assert threading.current_thread() not in posted_from


@pytest.mark.asyncio
async def test_test_route_is_400_when_no_channel_is_usable(bridge, notify):
    _configure(notify, notify_ntfy_enabled=1)                    # enabled, but no topic
    async with TestClient(TestServer(build_app(bridge))) as c:
        with patch("requests.post") as post:
            resp = await c.post("/kx/plugin/notify/test")
            body = await resp.json()
    assert resp.status == 400
    assert "error" in body
    post.assert_not_called()
