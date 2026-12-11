#!/usr/bin/env python3
"""Location strip (pin): the text is optically centred in its band.

Checks the RENDERED pixels, not the geometry numbers: capital letters must have
the same blue above and below them, in the place-only pin and in both bands of
the two-line pin, and a descender (y, g, comma) must not move the line.

Run:  .venv/bin/python3 tests/test_pin_locator.py     (also collected by pytest)
"""
import os
import sys
import tempfile

from PIL import Image, ImageChops

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "engine"))
import pin_locator as P  # noqa: E402

CASES = [  # (canvas_w, canvas_h, orient)
    (1080, 1920, "portrait"), (1080, 1350, "portrait"), (1080, 1080, "square"), (1920, 1080, "landscape"),
]


def _ink(g, band):
    """(blue above, blue below) the white ink inside one band of a rendered pin."""
    # to a FILE: the Arabic renderer (resvg) writes paths, not in-memory buffers
    with tempfile.TemporaryDirectory() as d:
        out = os.path.join(d, "pin.png")
        P._svg2png(bytestring=P.svg(g, 1, 1, 1).encode(), write_to=out,
                   output_width=g["W"], output_height=g["H"])
        img = Image.open(out).convert("RGB")
    by, sy = g["box_y"], g["split_y"]
    top, bot = (by, sy) if band == 1 else (sy, by + g["box_h"])
    bx = g["pad"] if g["rtl"] else g["box_x"]
    r, gr, b = img.crop((bx, top, bx + g["box_w"], bot)).split()
    # white text = every channel bright; the blue box and red pin are not
    white = ImageChops.darker(ImageChops.darker(r, gr), b).point(lambda v: 255 if v > 200 else 0)
    box = white.getbbox()
    assert box, "no text rendered in the band"
    return box[1], (bot - top) - box[3]


def _build(place, date, case, **kw):
    w, h, orient = case
    return P.build(dict({"place": place, "date": date, "icon": True}, **kw),
                   canvas_h=h, orient=orient, canvas_w=w)


def test_size_is_38_and_27_on_every_1080_format():
    for case in CASES:
        g = _build("HEIH", "HEIH", case)
        assert (g["s1"], g["s2"]) == (38, 27), (case, g["s1"], g["s2"])


def test_place_only_capitals_are_centred():
    for case in CASES:
        for kw in ({}, {"icon": False}, {"rtl": True}):
            above, below = _ink(_build("HEIH", "", case, **kw), 1)
            assert abs(above - below) <= 2, (case, kw, above, below)


def test_two_line_both_bands_are_centred():
    for case in CASES:
        g = _build("HEIH", "HEIH", case)
        for band in (1, 2):
            above, below = _ink(g, band)
            assert abs(above - below) <= 2, (case, band, above, below)


def test_descenders_do_not_move_the_line():
    for case in CASES:
        plain = _ink(_build("HEIH", "", case), 1)[0]
        desc = _ink(_build("HEIHyg,", "", case), 1)[0]
        assert plain == desc, (case, plain, desc)


def test_arabic_ink_is_centred():
    for case in CASES:
        g = _build("\u063a\u0632\u0629", "\u062f\u064a\u0633\u0645\u0628\u0631 2026", case)
        for band in (1, 2):
            above, below = _ink(g, band)
            assert abs(above - below) <= 3, (case, band, above, below)


def test_height_without_width_is_refused():
    try:
        P.build({"place": "HEIH", "date": ""}, canvas_h=1920)
    except ValueError:
        return
    raise AssertionError("height-only build should raise, not size off the long side")


def test_cap_ratio_is_the_raleway_cap_height():
    for w in (800, 500):
        assert 0.68 < P.cap_ratio(w) < 0.74, (w, P.cap_ratio(w))


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            print("ok  ", name)
