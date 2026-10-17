"""Live dashboard feed (/api/state/stream): a change reported on the MQTT
thread reaches an open stream right away, not only on the 5 s fallback."""
import asyncio
import json
import threading

import pytest


@pytest.mark.asyncio
async def test_mqtt_update_reaches_the_stream_immediately(client):
    c, bridge = client
    resp = await c.get("/api/state/stream")

    async def next_state():
        while True:
            line = await asyncio.wait_for(resp.content.readline(), timeout=2)
            if line.startswith(b"data: "):
                return json.loads(line[6:])

    first = await next_state()
    assert first["print_state"] == bridge._state["print_state"]

    bridge._state["nozzle_temp"] = 211.5
    threading.Thread(target=bridge._push_status_update).start()  # as the MQTT reader does
    assert (await next_state())["nozzle_temp"] == 211.5
    resp.close()
