"""Filament swap time from Anycubic's ';;;' swap G-code, which stock
OrcaSlicer leaves out of its estimate (about a minute per swap), and the
prep it can't see inside G9111."""
from gcode_meta import _parse_gcode_estimated_time, _parse_prepare_time, _parse_swap_allowance, _parse_swap_times

# one T0 -> T2 swap as OrcaSlicer 2.4.2 writes it for the Kobra X (trimmed blank lines)
SWAP = """; FLUSH_START
;_GP_INLINE_ESTIMATED_PRINTING_TIME_PLACEHOLDER
;;; SET_VELOCITY_LIMIT VELOCITY=350 ACCEL=10000
;;; G1 E-2 F4800
;;; G1 Z0.8 F1800
;;; M106 S0
;;; G1 X265 F21000
;;; M400 P370
;;; G1 X277.5 F600
;;; G1 E-2 F300
;;; M400 P361
;;; G1 Z3.2 F1200
;;; G1 X0 F21000
;;; G1 X-17.5 F5250
;;; M400 P1569
;;; G1 E5 F300
;;; G1 E-33 F600
; from 0
; from 2
;;; M400 P1350
T2
;;; G1 E8 F300
;;; M400 P3643
;;; G1 E13 F1200
;;; M400 P1000
; 1 + 0
;;; M106 S0
;;; M400 P1000
""" + ";;; G1 E14.4432 F300\n;;; G1 E1.6048 F300\n" * 5 + """;;; M400 P2674.67
;;; G1 E0.000001
;;; M106 S255
;;; M400 P2005
;;; G1 E-2 F1200
;;; M400 P414
; G1 X35.75 Y240.476 F12000
;;; G1 E2 F1800
;;; M400 P0
;_GP_INLINE_ESTIMATED_PRINTING_TIME_PLACEHOLDER
; FLUSH_END
"""


def test_swap_seconds_and_layer():
    gcode = ("G28\n;LAYER_CHANGE\nG1 X1 E1\n;LAYER_CHANGE\nG1 X2 E1\n" + SWAP + "G1 X3 E1\n").encode()
    # 18.0 s of cutting and moving + 22.3 s of purging, during the 2nd layer
    assert _parse_swap_times(gcode) == [[2, 40.3]]


def test_no_swap_blocks():
    assert _parse_swap_times(b"G28\n;LAYER_CHANGE\nG1 X1 E1\n") == []


def test_time_the_slicer_already_counts():
    tail = b"; CONFIG_BLOCK_START\n; machine_load_filament_time = 35\n; machine_unload_filament_time = 0\n; CONFIG_BLOCK_END\n"
    assert _parse_swap_allowance(b"G28\n" + tail) == 35.0


def test_malformed_numbers_never_raise():
    # a bare "." and an overflowing dwell used to fail the whole upload (HTTP 500)
    assert _parse_swap_allowance(b"; machine_load_filament_time = .\n") == 0.0
    assert _parse_swap_times(b"; FLUSH_START\n;;; M400 P1e309\n; FLUSH_END\n") == []
    assert _parse_swap_times(b"; FLUSH_START\nG1 X1\n" * 1000) == []  # never closed


def test_prep_the_slicer_already_counts():
    # OrcaSlicer files the prepare time under "first layer printing time"
    assert _parse_prepare_time(b"; estimated first layer printing time (normal mode) = 1m 50s\n") == 110.0
    assert _parse_prepare_time(b"; estimated first layer printing time (normal mode) = 0.785946s\n") == 0.785946
    assert _parse_prepare_time(b"G28\n") == 0.0


def test_estimate_with_days():
    assert _parse_gcode_estimated_time(b"; estimated printing time (normal mode) = 1d 2h 3m 4s\n") == 93784


def test_prep_counts_the_whole_estimate_down():
    import time
    from test_metadata_and_print_state_reset import _bridge, _insert_store_row
    b = _bridge()
    _insert_store_row(b, "job.gcode", est_time=1000)
    b._state.update(filename="job.gcode", print_state="printing", kobra_state="hotbed_heating", remain_time=600)
    b._job_started_at = time.time() - 100
    assert 899 <= b._api_state()["remain_time"] <= 900
    b._state["kobra_state"] = "printing"  # then the printer's countdown takes over
    assert b._api_state()["remain_time"] == 600
