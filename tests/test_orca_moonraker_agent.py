"""Stock OrcaSlicer's Moonraker printer agent: filament sync via lane_data and
printing via upload(print=false) + SDCARD_PRINT_FILE."""
import json

import pytest

SLOTS = [{"global_index": i, "box_id": -1, "status": 5, "type": "PLA", "color": [255, 0, i * 60]}
         for i in range(4)]
SLOTS[2] = {"global_index": 2, "box_id": -1, "status": 4, "type": "", "color": [0, 0, 0]}  # empty


def _setup(bridge):
    bridge._filament_mode = "toolhead"
    bridge._ams_slots = [dict(s) for s in SLOTS]
    bridge._get_ams_slots_fresh = lambda: bridge._ams_slots


def _store(bridge, fid, name, used):
    fil = [{"slot_index": i, "color_hex": "#FFFFFF", "material": "PLA", "is_used": i in used}
           for i in range(4)]
    bridge._store.save_file(file_id=fid, filename=name, data=b"G28\n", gcode_filaments=fil)


@pytest.mark.asyncio
async def test_lane_data_has_stock_orca_lanes_and_kx_block(client):
    c, bridge = client
    _setup(bridge)
    value = (await (await c.get("/server/database/item?namespace=lane_data")).json())["result"]["value"]

    # stock Orca: every object entry with a "lane" string is a tray at that 0-based index
    lanes = {k: v for k, v in value.items() if isinstance(v, dict)}
    assert sorted(lanes) == ["lane1", "lane2", "lane3", "lane4"]
    assert lanes["lane1"]["lane"] == "0" and lanes["lane1"]["material"] == "PLA"
    assert lanes["lane2"]["color"] == "#FF003C"
    assert lanes["lane3"]["material"] == ""          # empty slot keeps its position
    # Orca's preset id for the slot's profile, looked up by name (for Orca PRs #16208/#14423)
    l1 = lanes["lane1"]
    assert l1["filament_id"] == bridge._lookup_filament_id(l1["vendor_name"], l1["name"]) != ""
    # OrcaSlicer-KX build still gets the Bambu-style block
    assert [t.get("tray_type") for t in value["ams"][0]["tray"]] == ["PLA", "PLA", "", "PLA"]


@pytest.mark.asyncio
async def test_sdcard_print_file_prints_the_stored_file_with_used_slots(client):
    c, bridge = client
    _setup(bridge)
    _store(bridge, "md5-a", "Dragon Two.gcode", used={0, 3})
    _store(bridge, "md5-b", "other.gcode", used={0})   # last upload is a different file

    resp = await c.post("/printer/gcode/script",
                        data=json.dumps({"script": "SDCARD_PRINT_FILE FILENAME=Dragon Two.gcode"}))
    assert resp.status == 200
    payload = await _wait_print_start(bridge)
    assert payload["filename"] == "Dragon Two.gcode"
    assert payload["md5"] == "md5-a"
    assert {e["ams_index"] for e in payload["ams_settings"]["ams_box_mapping"]} == {0, 3}


@pytest.mark.asyncio
async def test_sdcard_print_file_unknown_file_is_an_error(client):
    c, _ = client
    resp = await c.post("/printer/gcode/script", data=json.dumps({"script": "SDCARD_PRINT_FILE FILENAME=nope.gcode"}))
    assert resp.status == 400
    assert "nope.gcode" in (await resp.json())["error"]["message"]


@pytest.mark.asyncio
async def test_print_start_uses_the_requested_files_metadata(client):
    c, bridge = client
    _setup(bridge)
    _store(bridge, "md5-a", "a.gcode", used={0})
    bridge._state.update(last_upload_md5="md5-b", last_upload_size=999)

    assert (await c.post("/printer/print/start", data=json.dumps({"filename": "a.gcode"}))).status == 200
    payload = await _wait_print_start(bridge)
    assert payload["md5"] == "md5-a"
    assert payload["filesize"] == len(b"G28\n")


async def _wait_print_start(bridge):
    import asyncio
    for _ in range(100):  # _start_print runs in the executor
        for call in bridge.client.publish.call_args_list:
            if call.args[:2] == ("print", "start"):
                return call.args[2]
        await asyncio.sleep(0.01)
    raise AssertionError("print/start was not published")
