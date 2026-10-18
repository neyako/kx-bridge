"""Print lifecycle events for the UI bell (/kx/events) and the used-paint
filter on reprints from the file store (/kx/print without assignments)."""
import json

import pytest

SLOTS = [{"global_index": i, "box_id": -1, "status": 5, "type": "PLA", "color": [i * 40, 0, 0]}
         for i in range(4)]


def _report(bridge, state, **extra):
    bridge._on_print({"state": state, "data": {"filename": "dragon.gcode"}, **extra})


@pytest.mark.asyncio
async def test_lifecycle_events_newest_first(client):
    c, bridge = client
    _report(bridge, "printing")            # first state after connect: recorded, not announced
    _report(bridge, "finished")
    _report(bridge, "preheating")          # new print
    _report(bridge, "printing")            # same lifecycle group, no second start
    _report(bridge, "pausing", msg="Filament runout", code=10203)
    _report(bridge, "paused")              # reason only came with "pausing"
    _report(bridge, "printing")            # resume is not an event
    _report(bridge, "failed", msg="Nozzle temperature abnormal", code=10501)

    events = (await (await c.get("/kx/events")).json())["result"]
    assert [(e["kind"], e["title"]) for e in events] == [
        ("fail", "Nozzle temperature abnormal"),
        ("pause", "Filament runout"),
        ("start", "Print started"),
        ("finish", "Print finished"),
    ]
    assert events[0]["code"] == 10501
    # the failure reason stays visible in state instead of being dropped
    assert bridge._state["error_code"] == 10501
    assert bridge._state["pause_msg"] == "Nozzle temperature abnormal"


@pytest.mark.asyncio
async def test_reprint_maps_only_used_paints(client):
    c, bridge = client
    bridge._filament_mode = "toolhead"
    bridge._ams_slots = [dict(s) for s in SLOTS]
    used = [{"slot_index": i, "color_hex": "#FFFFFF", "material": "PLA", "is_used": i in (0, 2)}
            for i in range(4)]
    bridge._store.save_file(file_id="f1", filename="dragon.gcode", data=b"G28\n",
                            gcode_filaments=used)

    resp = await c.post("/kx/print", data=json.dumps({"file_id": "f1"}), headers={"Host": "10.0.0.5:7125"})
    assert resp.status == 200

    payload = bridge.client.publish.call_args_list[-1].args[2]
    # the printer downloads from the address the request came in on, not
    # localhost or (in Docker) the container's own IP
    assert payload["url"] == "http://10.0.0.5:7125/serve/dragon.gcode"
    mapping = payload["ams_settings"]["ams_box_mapping"]
    # unused slots 1 and 3 are never referenced; slot 1's position is a placeholder
    assert {e["ams_index"] for e in mapping} == {0, 2}
    assert len(mapping) == 3

    # a client on the bridge's own machine says localhost, which the printer can't reach
    bridge._local_ip = "10.0.0.9"
    await c.post("/kx/print", data=json.dumps({"file_id": "f1"}), headers={"Host": "127.0.0.1:7125"})
    assert bridge.client.publish.call_args_list[-1].args[2]["url"].startswith("http://10.0.0.9:")


@pytest.mark.asyncio
async def test_spaghetti_detection_default_and_per_print(client):
    c, bridge = client
    bridge._store.save_file(file_id="f1", filename="dragon.gcode", data=b"G28\n")

    def ai_status():
        return bridge.client.publish.call_args_list[-1].args[2]["task_settings"]["ai_settings"]["status"]

    await c.post("/kx/print", data=json.dumps({"file_id": "f1"}))
    assert ai_status() == 1                       # the setting defaults to on
    await c.post("/kx/print", data=json.dumps({"file_id": "f1", "ai_detect": 0}))
    assert ai_status() == 0                       # the print dialog can turn it off


@pytest.mark.asyncio
async def test_first_print_after_an_idle_start_is_announced(client):
    c, bridge = client
    bridge._on_info({"data": {"state": "free"}})  # bridge started while the printer was idle
    _report(bridge, "printing")
    events = (await (await c.get("/kx/events")).json())["result"]
    assert [e["kind"] for e in events] == ["start"]


@pytest.mark.asyncio
async def test_a_reason_reported_after_the_state_completes_its_event(client):
    c, bridge = client
    _report(bridge, "printing")
    bridge._on_info({"data": {"project": {"state": "paused"}}})  # info/report first, no reason
    _report(bridge, "paused", msg="Filament runout", code=10203)
    events = (await (await c.get("/kx/events")).json())["result"]
    assert [(e["kind"], e["title"], e["code"]) for e in events] == [("pause", "Filament runout", 10203)]


@pytest.mark.asyncio
async def test_first_layer_is_announced_once_when_layer_two_starts(client):
    c, bridge = client
    for n in (1, 1, 2, 3):
        _report(bridge, "printing", data={"filename": "dragon.gcode", "curr_layer": n})
    bridge._state["curr_layer"] = 0  # as after a bridge restart mid-print
    _report(bridge, "printing", data={"filename": "dragon.gcode", "curr_layer": 57})
    events = (await (await c.get("/kx/events")).json())["result"]
    assert [(e["kind"], e["file"]) for e in events if e["kind"] == "first_layer"] == [("first_layer", "dragon.gcode")]
