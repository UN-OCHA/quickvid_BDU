#!/usr/bin/env python3
"""
OCHA social branding pass — captions + animated lower third(s) + OCHA logo ending.

Library + CLI port of the proven OCHA video-branding renderer (Venezuela USG /
ASG Ukraine builds), for the OCHA QuickVid engine. The `ocha-video-branding` skill
(named `ocha-social-subtitles` before 2026-08-06) is a thin shim onto this. Everything is rendered as
transparent PNGs via cairosvg (this Mac's ffmpeg has no libfreetype — and PNG
layers are the better approach anyway) and composited with ffmpeg overlay.

House rules baked in (locked — see docs/decisions.md):
  * Captions HARD-CUT on/off (no fade), half-open interval. Two styles:
      box=True  -> grey rounded box (social feed look)
      box=False -> plain white text over a subtle bottom GRADIENT (event look);
                   the gradient gives the contrast — never a text outline.
  * Lower third = the locked wipe motion (engine/lower_third.py timing), 1–2
    title lines, centre or left. Rendered as a PNG SEQUENCE (ffmpeg `enable=`
    can only hard-cut, never animate).
  * Captions lift to a higher row while a lower third is on screen.
  * Ending: OCHA logo SNAPS on (no fade) — over the footage itself or over
    black — with the OCHA click sound timed to the snap; NEVER a scrim layer
    behind the logo; logo rasterized from the SVG at render time (never a PNG
    asset). Speech stays full level (amix normalize=0).
  * Sentence case across cues: capital after a cue that ends in . ! ?

Spec (JSON; library entry point is render(spec, log)):
{
  "src": "...", "out": "...", "canvas": [W,H]?, "fps": 30?,
  "footage_end": 74.0?,            // where speech content ends (captions never pass it)
  "subtitle": {"box": true, "size": 46, ...},          // merged over per-canvas defaults
  "cues": [[start, "text"], ...],                      // end = next start; "" = boundary
  "lower_thirds": [{"name": "...", "titles": ["…","…"], "align": "center",
                     "in": 1.5, "hold": 3.6, "bottom": px?, "name_size": px?, "org_size": px?}],
  "pins": [{"on": true, "place": "GENEVA", "date": "8 July 2026", "icon": true,
             "color": "red"|"blue", "start": 4.0, "duration": 5.0}],   // top-left location strip
  "texts": [{"lines": ["up to","three","lines"], "start": 1.0, "duration": 5.0,
              "gradient": 80?,     // text on screen; a readability band goes behind it
              "align": "center"?}],   // optional: centre the block on the frame (engine only);
                                      //   omit = left-aligned at the safe margin
  "bug": {"on": false},             // small OCHA vertical-logo watermark, top-right, whole clip
  "look": {"preset": "none"|"brighter"|"punchier"|"auto", "phone_fix": false,
            "adjust": {...}}?,      // footage grade, applied UNDER every overlay
  "rtl": true?,                     // right-to-left layout for the WHOLE video;
                                    //   omit = auto-detected from any Arabic in the copy
  "ending": {"style": "over_footage" | "over_black" | "none",
              "at": secs?,          // logo snap time; default footage_end
              "hold": 2.0, "click": true,
              "logo_pos": "centre" | "top_right"?}  // over_footage only; centre = the standard
}
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import threading

from svgpng import svg2png as _svg2png   # cairosvg, or portable resvg on Macs without Homebrew
from PIL import ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FF = os.environ.get("IMAGEIO_FFMPEG_EXE") or "/opt/homebrew/bin/ffmpeg"
FFPROBE = FF.replace("ffmpeg", "ffprobe")
from mediakit import LOGO_HEIGHT_FRAC, lt_bottom, top_corner_xy
from mediakit import (COLOR, LOGO_SVG, BUG_SVG, BUG_HEIGHT_FRAC, SAFE_AREA, BRAND_JSON,  # noqa: F401
                      rotation as _rotation, ffmpeg_hdr as _ffmpeg_hdr, to_sdr, normalize_709)
import look as look_mod   # shared footage looks (eq presets) + the phone-colour flag


OGO_SVG = os.path.join(ROOT, "assets", "OCHA_logo_horizontal_white.svg")
from svgpng import (font_path as _font_path, font_for as _font_for,
                    has_arabic as _has_arabic)             # bundled fonts first - identical on every machine
FONTS = {700: _font_path("Raleway-Bold.ttf"), 600: _font_path("Raleway-SemiBold.ttf"),
         500: _font_path("Raleway-Medium.ttf")}
CYAN, WHITE, BLACK = "#009EDB", "#FFFFFF", "#000000"

esc = lambda s: s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
def _mw(text, weight, size):
    # measure with the face that will RENDER it (Arabic -> Almarai) - see svgpng.font_for
    return ImageFont.truetype(_font_for(text, weight, FONTS[weight]), size).getbbox(text)[2]


# ---------------- lower third: THE canonical module renders it ----------------
# One implementation for every mode (look B). Numbers: browser/brand-lt.json;
# logic: engine/lower_third.py. Do NOT re-implement the lower third here.
import lower_third as LT
import pin_locator as PIN
import text_on as TX          # "Text on screen" + its automatic mid gradient
import ending as ending_mod   # THE ending — shared with finish.py

# ---------------- captions ----------------
def _wrap_lines(text, f, maxw):
    """Word-wrap into the FEWEST lines that fit maxw, then BALANCE the line widths
    so no line is left needlessly short — i.e. avoid a lone 'orphan' word on the
    last line ("humanitarian / crisis" -> "Mr. President, Yemen's / humanitarian crisis").
    Honors explicit newlines the caller may put in `text`."""
    def greedy(words, mw):
        lines, cur = [], ""
        for w in words:
            t = (cur + " " + w).strip()
            if f.getbbox(t)[2] <= mw or not cur:
                cur = t
            else:
                lines.append(cur); cur = w
        if cur:
            lines.append(cur)
        return lines
    out = []
    for seg in text.split("\n"):                       # honor any hard breaks first
        words = seg.split()
        if not words:
            continue
        if f.getbbox(seg.strip())[2] <= maxw:          # already one line
            out.append(" ".join(words)); continue
        n = len(greedy(words, maxw))                   # minimum number of lines
        lo, hi, best = 1, maxw, greedy(words, maxw)
        while lo <= hi:                                # smallest width target still fitting n lines = most balanced
            mid = (lo + hi) // 2
            g = greedy(words, mid)
            if len(g) <= n:
                best = g; hi = mid - 1
            else:
                lo = mid + 1
        out.extend(best)
    return out


def _sub_png(text, sub, path):
    weight = sub.get("weight", 500); size = sub["size"]; maxw = sub["max_w"]
    f = ImageFont.truetype(_font_for(text, weight, FONTS[weight]), size)
    lines = _wrap_lines(text, f, maxw)
    px, py = sub["pad"]; lh = int(size * sub["line_h"])
    tw = max(f.getbbox(l)[2] for l in lines)
    w = int(tw + 2 * px); h = int(len(lines) * lh + 2 * py); cx = w / 2; y0 = py + lh / 2
    tsp = "".join(f'<tspan x="{cx:.1f}" y="{y0 + i * lh:.1f}">{esc(l)}</tspan>' for i, l in enumerate(lines))
    common = (f'font-family="Raleway" font-weight="{weight}" font-size="{size}" '
              f'text-anchor="middle" dominant-baseline="central"')
    if sub.get("box", True):
        bg = (f'<rect width="{w}" height="{h}" rx="{sub["radius"]}" ry="{sub["radius"]}" '
              f'fill="{sub.get("box_color", "#3F3F3F")}" fill-opacity="{sub["opacity"]}"/>')
    else:
        bg = ""                    # event style: contrast comes from the bottom gradient
    _svg2png(bytestring=(f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}">'
                                 f'{bg}<text {common} fill="{WHITE}">{tsp}</text></svg>').encode(),
                     write_to=path, output_width=w, output_height=h)
    return w, h


def fix_sentence_caps(texts):
    """Capital after a cue that ends a sentence (. ! ? …) — running-speech rule."""
    out, want_cap = [], True
    for t in texts:
        t = t.strip()
        if t and want_cap:
            for i, ch in enumerate(t):
                if ch.isalpha():
                    t = t[:i] + ch.upper() + t[i + 1:]
                    break
        if t:
            want_cap = t.rstrip('"”’)').endswith((".", "!", "?", "…"))
        out.append(t)
    return out


def probe(src):
    r = subprocess.run([FFPROBE, "-v", "error", "-select_streams", "v:0",
                        "-show_entries", "stream=width,height,r_frame_rate:"
                        "stream_tags=rotate:stream_side_data=rotation",
                        "-show_entries", "format=duration", "-of", "json", src],
                       capture_output=True, text=True, check=True)
    j = json.loads(r.stdout); st = j["streams"][0]
    num, den = st["r_frame_rate"].split("/")
    w, h = int(st["width"]), int(st["height"])
    if _rotation(st) == 90:                       # portrait phone clip → DISPLAYED dims,
        w, h = h, w                               # matching ffmpeg's auto-rotate (see finish.py)
    return w, h, round(float(num) / float(den)) or 30, float(j["format"]["duration"])


# Defaults = the SQUARE standard (statement.py PRESETS carries the per-format
# table; 2026-07-23: size 48 = the plugin's "OCHA Boxed" style, captions at the
# guide band, no lift — the LT sits ABOVE them in every format).
SUB_DEFAULTS = dict(size=48, max_w=870, box=True, box_color="#3F3F3F", opacity=0.75, radius=16,
                    pad=[22, 14], line_h=1.28, weight=500, bottom_hi=1025, bottom_lo=1025,
                    gradient_h_frac=0.42, gradient_opacity=0.80)


def render(spec: dict, log=print) -> str:
    src, out = spec["src"], spec["out"]
    pw, ph, pfps, dur = probe(src)
    W, H = spec.get("canvas") or [pw, ph]
    fps = spec.get("fps") or pfps
    sub = {**SUB_DEFAULTS, **(spec.get("subtitle") or {})}
    end = spec.get("ending") or {"style": "none"}
    style = end.get("style", "none")
    footage_end = float(spec.get("footage_end") or dur)
    # `is None`, NOT `or`: at=0 is a legitimate time ("logo on from the first
    # frame") and `or` silently turned it into footage_end — so a clip shorter than
    # the logo lead (engine_bridge clamps `at` to 0) put the logo at the END, and
    # brand_preview could never show it at all.
    _at = end.get("at")
    at = float(footage_end if _at is None else _at)    # when the logo snaps on
    hold = float(end.get("hold", 2.0))
    work = os.path.join(os.path.dirname(os.path.abspath(out)), "_brand_work")
    os.makedirs(work, exist_ok=True)

    # iPhone/HDR/wide-gamut footage: normalize to SDR bt709 first, else the blue
    # shifts when the sRGB brand graphics composite over it. (probe already reports
    # display dims for rotated phone clips.) Also bakes rotation upright.
    src = normalize_709(src, work, spec.get("look"), log)

    # cues: end = next start; last ends at footage_end; "" = boundary only
    raw = spec.get("cues") or []
    texts = fix_sentence_caps([t for _, t in raw])
    cues = [(float(s), float(raw[i + 1][0]) if i + 1 < len(raw) else footage_end, texts[i])
            for i, (s, _) in enumerate(raw)]

    # ---- RTL: ONE setting for the whole video -------------------------------
    # Per-element auto-detection can't work for the bug (no text) and leaves mixed
    # videos half-mirrored, so the layout direction is decided once here: the spec's
    # explicit `rtl` wins, otherwise it's inferred from any Arabic in the copy.
    rtl = spec.get("rtl")
    if rtl is None:
        _copy = [t for _, t in (spec.get("cues") or [])]
        _copy += [x for lt in (spec.get("lower_thirds") or [])
                  for x in [lt.get("name", "")] + list(lt.get("titles") or [])]
        _copy += [x for tx in (spec.get("texts") or []) for x in (tx.get("lines") or [])]
        _copy += [p_.get(k, "") for p_ in (spec.get("pins") or []) for k in ("place", "date")]
        rtl = any(_has_arabic(t or "") for t in _copy)
    rtl = bool(rtl)

    lts = [LT.build({**lt, "rtl": rtl}, canvas_h=H, canvas_w=W, orient=LT.orient_of(W, H))
           for lt in (spec.get("lower_thirds") or []) if lt.get("name")]
    windows = [(g["t_in"], g["t_in"] + LT.total(g["hold"])) for g in lts]

    def cue_bottom(s, e):
        lifted = any(s < w1 and e > w0 for (w0, w1) in windows)
        return sub["bottom_hi"] if lifted else sub["bottom_lo"]

    log("Rendering caption + title layers…")
    print("PROGRESS 0", flush=True)                    # bar appears now; ffmpeg drives it to 100
    subs = []
    for i, (s, e, t) in enumerate(cues):
        if not t:
            continue
        p = os.path.join(work, f"sub{i}.png")
        w, h = _sub_png(t, sub, p)
        subs.append((s, e, p, w, h))
    for i, g in enumerate(lts):
        g["dir"] = os.path.join(work, f"lt{i}")
        LT.render_seq(g, fps, g["dir"])

    # location strips, top-left (animated). PIN.specs() is the single reader of the
    # spec — finish.py calls the same one, so both tabs stay in step.
    pin_specs = PIN.specs(spec)
    # over_black runs as TWO passes: this graph renders the BODY (captions, LTs,
    # strips, gradient, bug) cut at `at`, then ending_mod.add_ending() appends the
    # black card + logo + click — the same second pass finish.py has always used.
    # That is what lifted the old "no over_black with 2+ location strips" refusal:
    # the single-graph version needed a trim, and a trim upstream of 2+ time-shifted
    # overlays drops frames (12s came out 7.9s) while every trim-free variant
    # deadlocks. Don't fold the ending back into this graph.
    two_pass = style == "over_black"
    pin_gs = []
    for i, p in enumerate(pin_specs):
        g = PIN.build({"place": p["place"], "date": p["date"], "icon": p["icon"],
                       "color": p["color"], "hold": PIN.hold_for(p["duration"]),
                       "in": p["start"], "rtl": rtl},
                      canvas_h=H, orient=LT.orient_of(W, H), canvas_w=W)
        g["dir"] = os.path.join(work, f"pin{i}")
        PIN.render_seq(g, fps, g["dir"])
        pin_gs.append(g)

    # Text on screen (the plugin's OCHA Text): each block renders like an LT —
    # a full-width PNG strip sequence — and the MID readability band
    # (feather-dark-feather) goes behind it AUTOMATICALLY, fading in and out
    # with the text. Each block needs its OWN -loop input anyway (an input stream
    # can only feed the graph once), so each also gets its own band PNG — which is
    # what lets `gradient` be per block: a block over a dark shot can go lighter
    # without weakening the one over a bright shot. Absent = the 80% default.
    txt_gs = []
    for i, tx in enumerate(spec.get("texts") or []):
        t_lines = [str(l).strip() for l in (tx.get("lines") or []) if str(l or "").strip()][:3]
        if not t_lines:
            continue
        g = TX.build(t_lines, W, H, rtl=rtl, align=tx.get("align"))
        g["t_in"] = float(tx.get("start", 1.0))
        g["dur"] = TX.total(float(tx.get("duration", 5.0)))
        g["dir"] = os.path.join(work, f"txt{i}")
        TX.render_seq(g, g["dur"], fps, g["dir"])
        # sent as a PERCENT by the UI; None/absent keeps TX.MID_OPACITY
        gp = tx.get("gradient")
        g["band"] = os.path.join(work, f"txt_band{i}.png")
        TX.render_mid_gradient(W, H, g["band"],
                               None if gp is None else float(gp) / 100.0,
                               rtl=bool(g.get("rtl")), block=g)
        txt_gs.append(g)

    grad_png = None
    grad_h = round(H * sub["gradient_h_frac"])
    if subs and not sub.get("box", True):             # event look: bottom gradient scrim
        grad_png = os.path.join(work, "gradient.png")
        _svg2png(bytestring=(
            f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{grad_h}">'
            f'<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">'
            f'<stop offset="0" stop-color="#000" stop-opacity="0"/>'
            f'<stop offset="1" stop-color="#000" stop-opacity="{sub["gradient_opacity"]}"/>'
            f'</linearGradient></defs><rect width="{W}" height="{grad_h}" fill="url(#g)"/></svg>').encode(),
            write_to=grad_png, output_width=W, output_height=grad_h)

    bug_png = None; bw = bh = 0; bx = by = 0
    if (spec.get("bug") or {}).get("on"):                 # persistent corner watermark, whole clip
        bug_png = os.path.join(work, "bug.png")
        _svg2png(url=BUG_SVG, write_to=bug_png, output_height=round(H * BUG_HEIGHT_FRAC))
        from PIL import Image
        bw, bh = Image.open(bug_png).size
        # RTL puts the location strip in the top-RIGHT, so the bug takes the corner
        # it vacates — otherwise the two land on top of each other.
        bx, by = top_corner_xy(W, H, bw, rtl)

    logo_png = None; lw = lh_ = 0; click_mov = None
    if style == "over_footage":                   # over_black's logo+click live in pass 2
        logo_png = os.path.join(work, "logo.png")     # always rasterized fresh from the SVG
        _svg2png(url=LOGO_SVG, write_to=logo_png,
                         output_height=round(H * LOGO_HEIGHT_FRAC))
        from PIL import Image
        lw, lh_ = Image.open(logo_png).size
        if end.get("click", True) and os.path.exists(BRAND_JSON):
            asset = json.loads(open(BRAND_JSON, encoding="utf-8").read()).get("ending", {}).get("asset")
            cm = os.path.join(ROOT, asset) if asset else None
            if cm and os.path.exists(cm):
                click_mov = cm

    cut = at if two_pass else footage_end          # where the body ends
    out_dur = dur if style == "over_footage" else cut

    # Screen recordings and some exports carry NO audio stream — a graph that
    # references [0:a] then aborts ffmpeg with AVERROR(EINVAL) (exit 234), so
    # every [0:a] below is guarded and silence is synthesized instead.
    has_aud = bool(subprocess.run(
        [FFPROBE, "-v", "error", "-select_streams", "a",
         "-show_entries", "stream=codec_type", "-of", "csv=p=0", src],
        capture_output=True, text=True).stdout.strip())

    # NO cut on the src input, and NO `trim` in the video chain — both were tried
    # and both fail once there are two or more time-shifted overlays (two location
    # strips): `trim` silently drops frames (a 12s clip came out 7.9s), and a
    # demuxer `-t` deadlocks the graph outright. The output length is set by the
    # `-t out_dur` on the OUTPUT instead, and over_black cuts to black with a
    # full-frame black overlay (see the ending branch) rather than a trim.
    inputs = ["-i", src]
    for _, _, p, _, _ in subs:
        inputs += ["-i", p]
    idx = 1 + len(subs); lt_idx = []
    for g in lts:
        inputs += ["-framerate", str(fps), "-start_number", "0", "-i", os.path.join(g["dir"], "%04d.png")]
        lt_idx.append(idx); idx += 1
    pin_idx = []
    for g in pin_gs:
        inputs += ["-framerate", str(fps), "-start_number", "0", "-i", os.path.join(g["dir"], "%04d.png")]
        pin_idx.append(idx); idx += 1
    txt_idx, txb_idx = [], []
    for g in txt_gs:
        inputs += ["-framerate", str(fps), "-start_number", "0", "-i", os.path.join(g["dir"], "%04d.png")]
        txt_idx.append(idx); idx += 1
        inputs += ["-loop", "1", "-i", g["band"]]     # this block's own band
        txb_idx.append(idx); idx += 1
    grad_idx = logo_idx = click_idx = bug_idx = None
    if grad_png:
        inputs += ["-loop", "1", "-i", grad_png]; grad_idx = idx; idx += 1
    if logo_png:
        inputs += ["-loop", "1", "-i", logo_png]; logo_idx = idx; idx += 1
    if bug_png:
        inputs += ["-loop", "1", "-i", bug_png]; bug_idx = idx; idx += 1
    if click_mov:
        inputs += ["-i", click_mov]; click_idx = idx; idx += 1

    needs_scale = (W, H) != (pw, ph)
    fc = []
    prev = "0:v"
    # NO `trim` ANYWHERE IN THE VIDEO CHAIN — see the `-t` on the src input above.
    # A `trim` filter combined with two or more time-shifted overlays (i.e. two
    # location strips) silently ate frames: a 12s clip came out 7.9s, 233 of 360
    # frames surviving. It happened whether the trim sat before or after the overlay
    # chain, and one strip never triggered it — which is why it hid here until
    # strips became a list. The footage is cut at the demuxer instead, which the
    # filter graph never sees. Don't reintroduce a trim to shorten the video.
    look_vf = look_mod.chain(spec.get("look"))         # footage look — FIRST, under every overlay
    if look_vf:
        fc.append(f"[{prev}]{look_vf}[vlook]"); prev = "vlook"
    if needs_scale:
        fc.append(f"[{prev}]scale={W}:{H},setsar=1[v0]"); prev = "v0"
    if bug_png:                                         # base layer — everything else stacks above it
        fc.append(f"[{bug_idx}:v]format=rgba[bug]")
        # A top-right ending logo takes the bug's corner: the bug steps aside the
        # moment the logo snaps on, or the two lockups would sit on top of each other.
        bug_end = f":enable='lt(t,{at})'" if ending_mod.bug_steps_aside(end, rtl) else ""
        fc.append(f"[{prev}][bug]overlay={bx}:{by}{bug_end}[vbug]"); prev = "vbug"
    if grad_png:                                       # under LT + captions
        fc.append(f"[{grad_idx}:v]format=rgba[grad]")
        fc.append(f"[{prev}][grad]overlay=0:{H - grad_h}[vg]"); prev = "vg"
    for k, g in enumerate(txt_gs):                     # text on screen: mid band UNDER the text,
        t0, t1 = g["t_in"], g["t_in"] + g["dur"]       # both fading with the block's envelope
        fc.append(f"[{txb_idx[k]}:v]format=rgba,"
                  f"fade=t=in:st={t0}:d={TX.ENTER}:alpha=1,"
                  f"fade=t=out:st={t1 - TX.EXIT}:d={TX.EXIT}:alpha=1[txb{k}]")
        fc.append(f"[{prev}][txb{k}]overlay=0:0:enable='gte(t,{t0})*lt(t,{t1})'[tbg{k}]")
        prev = f"tbg{k}"
        fc.append(f"[{txt_idx[k]}:v]setpts=PTS+{t0}/TB[txv{k}]")
        fc.append(f"[{prev}][txv{k}]overlay=0:{g['top']}:eof_action=pass:enable='gte(t,{t0})'[txo{k}]")
        prev = f"txo{k}"
    for k, g in enumerate(lts):
        x = ((W - (g["left"] if g["left"] is not None else round(W * 0.06)) - g["BW"] - g["pan"])
             if g.get("rtl") else
             ((g["left"] if g["left"] is not None else round(W * 0.06)) - g["pan"])) if g["align"] == "left" \
            else (W - g["W"]) // 2
        # LOAD-BEARING default: the per-format LT bottom (mediakit.LT_CAP_CLEAR), the
        # same table the captions are laid out against. The old 0.90·H fallback put
        # the lower third ON the captions for any caller that omitted `bottom`
        # (the Titles tab with subtitles did; found 11 Nov 2026).
        y = (g["bottom"] if g["bottom"] is not None else lt_bottom(W, H)) - g["H"]
        fc.append(f"[{lt_idx[k]}:v]setpts=PTS+{g['t_in']}/TB[ltv{k}]")
        fc.append(f"[{prev}][ltv{k}]overlay={x}:{y}:eof_action=pass:enable='gte(t,{g['t_in']})'[lb{k}]")
        prev = f"lb{k}"
    for k, g in enumerate(pin_gs):                     # top-left location strips
        so = SAFE_AREA[LT.orient_of(W, H)]
        pad = g.get("pad", 0)                           # undo the anti-crop headroom (bleeds into the safe margin)
        py = max(0, round(H * so["top"]) - pad)
        px = (W - round(W * so["right"]) - g["W"] + pad) if rtl else max(0, round(W * so["left"]) - pad)
        px = max(0, px)
        t_in = g["t_in"]
        fc.append(f"[{pin_idx[k]}:v]setpts=PTS+{t_in}/TB[pnv{k}]")
        fc.append(f"[{prev}][pnv{k}]overlay={px}:{py}:eof_action=pass:enable='gte(t,{t_in})'[pnb{k}]")
        prev = f"pnb{k}"
    for i, (s, e, p, w, h) in enumerate(subs):        # captions HARD-CUT, half-open [s,e)
        yb = cue_bottom(s, e)
        fc.append(f"[{prev}][{i + 1}:v]overlay={(W - w) // 2}:{yb - h}:enable='gte(t,{s})*lt(t,{e})'[v{i}]")
        prev = f"v{i}"

    if style == "over_footage":                        # logo snaps on over the running footage — no scrim, ever
        fc.append(f"[{logo_idx}:v]format=rgba[lg]")
        # ONE placement rule for both render paths — ending.logo_xy(). This used to
        # be a second implementation here, and the two once disagreed (0.58 vs 0.5).
        logo_x, logo_y = ending_mod.logo_xy(W, H, lw, lh_, ending_mod.logo_pos_of(end))
        fc.append(f"[{prev}][lg]overlay={logo_x}:{logo_y}:eof_action=pass:enable='gte(t,{at})',format=yuv420p[vout]")
        if has_aud:
            fc.append("[0:a]anull[amain]")
    else:                                              # "none", and the over_black BODY
        fc.append(f"[{prev}]format=yuv420p[vout]")     # video length set by -t out_dur
        if has_aud:
            fc.append(f"[0:a]atrim=0:{cut},asetpts=PTS-STARTPTS[amain]")

    if not has_aud:                                    # no source audio → silent bed (see note above)
        fc.append(f"anullsrc=r=48000:cl=stereo:d={out_dur:.2f}[amain]")

    if click_mov and style != "none":                  # click peak @0.30s lands on the snap
        delay = int(max(0, at - 0.30) * 1000)
        fc.append(f"[{click_idx}:a]atrim=0:0.7,asetpts=PTS-STARTPTS,adelay={delay}|{delay}[ca]")
        fc.append("[amain][ca]amix=inputs=2:duration=first:normalize=0[aout]")
    else:
        fc.append("[amain]anull[aout]")

    log("Compositing with ffmpeg…")
    cmd = ([FF, "-y", "-loglevel", "error"] + inputs + [
        "-filter_complex", ";".join(fc), "-map", "[vout]", "-map", "[aout]",
        "-t", f"{out_dur:.2f}", "-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p",
        "-b:v", spec.get("bitrate", "6M"), "-c:a", "aac", "-b:a", "160k", "-r", str(fps)]
        + COLOR + ["-movflags", "+faststart", out])
    body_out = os.path.join(work, "_body.mp4") if two_pass else out
    cmd[-1] = body_out
    ending_mod.ff_progress(cmd, out_dur, 0, 70 if two_pass else 100)
    if two_pass:
        log("OCHA ending…")
        ending_mod.add_ending(FF, body_out, "over_black", 0.0,
                              (spec.get("bitrate", "6M").rstrip("M") or "6"),
                              work, out, p_lo=70, p_hi=100)
    print("PROGRESS 100", flush=True)                  # snap the bar to full before "done"
    shutil.rmtree(work, ignore_errors=True)
    log(f"Branded: {out}")
    return out


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--spec", required=True)
    args = ap.parse_args()
    render(json.loads(open(args.spec, encoding="utf-8").read()))
