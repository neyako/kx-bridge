"""
plugin.py - NotifyPlugin for KobraXBridge.

Push notifications for print events (start, pause, finish, fail, cancel,
upload) via ntfy, a Telegram bot or a generic webhook. Sent by the bridge
itself, so it works with no browser open.

on_print_event() runs on the MQTT reader / a request thread and must not
block: it only queues the event. A single daemon worker thread makes the HTTP
calls and records the per-channel outcome on the event (event["sent"]), which
the UI sees on its next /kx/events poll.

────────────────────────────────────────────────────────────────────────────
Copyright (C) 2026 viewit (KX-Bridge contributors)

Licensed under GPLv3 — see LICENSE in the project root. See NOTICE.md.
"""

import asyncio
import logging
import queue
import threading
import time

import requests

from bridge_plugins import ServicePlugin

log = logging.getLogger("bridge")

_TIMEOUT_S = 10
_NTFY_TAGS = {"finish": "white_check_mark", "fail": "x", "pause": "warning",
              "start": "arrow_forward", "cancel": "stop_button", "upload": "inbox_tray"}
_NTFY_HIGH_PRIORITY = ("fail", "pause")


def _post(url: str, **kwargs) -> None:
    requests.post(url, timeout=_TIMEOUT_S, **kwargs).raise_for_status()


def _message(printer: str, event: dict) -> dict:
    """The message for one event, in the shape the webhook receives. Plain text, no emoji."""
    parts = [event.get("text")]
    if event.get("code"):
        parts.append(f"Code {event['code']}")
    if event.get("kind") == "upload" and event.get("colors_total"):
        parts.append(f"{event.get('colors_used', 0)} of {event['colors_total']} colors used")
    return {
        "printer": printer,
        "event": event,
        "title": " · ".join(p for p in (printer, event.get("title")) if p),
        "message": " · ".join(p for p in parts if p),
    }


class NotifyPlugin(ServicePlugin):
    name = "notify"

    def __init__(self, cfg, printer_id: str = "1"):
        self.cfg = cfg
        # ponytail: one worker, no retries; a dead channel delays the next
        # notification by up to its timeout. Per-channel workers if that matters.
        self._queue: queue.Queue = queue.Queue()
        self._worker: threading.Thread | None = None
        self._worker_lock = threading.Lock()

    def is_configured(self) -> bool:
        return bool(self._channels())

    def _channels(self) -> list[str]:
        """Channels that are enabled and have everything they need to send."""
        c = self.cfg
        ready = {
            "ntfy": c.notify_ntfy_server and c.notify_ntfy_topic,
            "telegram": c.notify_telegram_token and c.notify_telegram_chat,
            "webhook": c.notify_webhook_url,
        }
        return [name for name, ok in ready.items() if ok and c.get(f"notify_{name}_enabled")]

    # ── event hook ───────────────────────────────────────────────────────────

    def on_print_event(self, ctx, event: dict) -> None:
        if not self.cfg.get(f"notify_on_{event.get('kind')}"):
            return
        channels = self._channels()
        if not channels:
            return
        with self._worker_lock:
            if self._worker is None:
                self._worker = threading.Thread(target=self._run, name="notify", daemon=True)
                self._worker.start()
        self._queue.put((event, ctx.state.get("printer_name", ""), channels))

    def _run(self) -> None:
        while True:
            event, printer, channels = self._queue.get()
            try:
                event["sent"] = self._send(channels, printer, event)
            except Exception as e:  # a bad job must not kill the worker
                log.warning("notify: dropped an event: %s", type(e).__name__)
            finally:
                self._queue.task_done()

    # ── delivery ─────────────────────────────────────────────────────────────

    def _send(self, channels: list[str], printer: str, event: dict) -> dict[str, bool]:
        """Delivers one event to each channel and returns {channel: ok}. A failing
        channel is logged and recorded as False; it never stops the others.
        Blocking: call from the worker or an executor, never the event loop."""
        event = dict(event)
        event.pop("sent", None)
        msg = _message(printer, event)
        senders = {"ntfy": self._ntfy, "telegram": self._telegram, "webhook": self._webhook}
        sent: dict[str, bool] = {}
        for name in channels:
            try:
                senders[name](msg)
                sent[name] = True
            except Exception as e:
                # Never log str(e): requests puts the full URL in it, and the URL
                # carries the Telegram bot token / the webhook secret.
                status = getattr(getattr(e, "response", None), "status_code", None)
                log.warning("notify: %s failed: %s%s", name, type(e).__name__,
                            f" (HTTP {status})" if status else "")
                sent[name] = False
        return sent

    def _ntfy(self, msg: dict) -> None:
        # JSON publish API (POST to the server root): titles can be UTF-8
        # without header-encoding workarounds.
        c = self.cfg
        kind = msg["event"].get("kind")
        tag = _NTFY_TAGS.get(kind)
        _post(c.notify_ntfy_server.rstrip("/") + "/",
              headers={"Authorization": f"Bearer {c.notify_ntfy_token}"} if c.notify_ntfy_token else {},
              json={"topic": c.notify_ntfy_topic, "title": msg["title"], "message": msg["message"],
                    "tags": [tag] if tag else [],
                    "priority": 4 if kind in _NTFY_HIGH_PRIORITY else 3})

    def _telegram(self, msg: dict) -> None:
        c = self.cfg
        text = "\n".join(p for p in (msg["title"], msg["message"]) if p)
        _post(f"https://api.telegram.org/bot{c.notify_telegram_token}/sendMessage",
              json={"chat_id": c.notify_telegram_chat, "text": text})

    def _webhook(self, msg: dict) -> None:
        # Discord rejects a body without "content" (HTTP 400); other receivers ignore it
        text = "\n".join(p for p in (msg["title"], msg["message"]) if p)
        _post(self.cfg.notify_webhook_url, json={**msg, "content": text})

    # ── settings integration ─────────────────────────────────────────────────

    @classmethod
    def settings_fields(cls) -> list[dict]:
        def field(name: str, type_: str, default) -> dict:
            # key notify_<name> <-> option <name> in [plugin:notify] <-> label settings_notify_<name>
            return {"key": f"notify_{name}", "option": name, "type": type_,
                    "label_key": f"settings_notify_{name}", "default": default}

        return [
            field("ntfy_enabled", "bool", 0),
            field("ntfy_server", "url", "https://ntfy.sh"),
            field("ntfy_topic", "string", ""),
            field("ntfy_token", "password", ""),
            field("telegram_enabled", "bool", 0),
            field("telegram_token", "password", ""),
            field("telegram_chat", "string", ""),
            field("webhook_enabled", "bool", 0),
            field("webhook_url", "password", ""),  # a Discord-style URL is the credential
            field("on_finish", "bool", 1),
            field("on_fail", "bool", 1),
            field("on_pause", "bool", 1),
            field("on_start", "bool", 0),
            field("on_cancel", "bool", 0),
            field("on_upload", "bool", 0),
        ]

    # ── routes ───────────────────────────────────────────────────────────────

    def register_routes(self, router, ctx) -> None:
        router.add_post("/kx/plugin/notify/test", lambda req: self.handle_test(ctx, req))

    async def handle_test(self, ctx, request):
        """POST /kx/plugin/notify/test - sends a test message to every enabled and
        configured channel (saved settings) and returns {"result": {channel: ok}}."""
        channels = self._channels()
        if not channels:
            return ctx.error("No notification channel is enabled and fully configured", status=400)
        event = {"kind": "test", "ts": time.time(), "title": "Test notification",
                 "text": "KX-Bridge can reach you."}
        result = await asyncio.get_running_loop().run_in_executor(
            None, self._send, channels, ctx.state.get("printer_name", ""), event)
        return ctx.json({"result": result})
