/* OCHA Branding — panel logic (runs in CEP's Chromium; modern JS is fine here.
   All Premiere work happens in jsx/host.jsx via evalScript). */

const PANEL_VERSION = "2026.0.57";           // keep in sync with CSXS/manifest.xml

const $ = (id) => document.getElementById(id);
// Version strings land in the banner via innerHTML — escape them. Everything here
// comes from our own version.json, but that is fetched over the network.
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// theme — default dark, persisted; parity with the DataViz plugin's toggle.
// Set before first paint to avoid a flash.
const THEME_KEY = "ocha-branding-theme";
function applyTheme(t) { document.documentElement.setAttribute("data-theme", t); }
try { applyTheme(localStorage.getItem(THEME_KEY) || "dark"); } catch (e) { applyTheme("dark"); }

// (the old top-left version badge is gone — the running version now lives in the
// menu's About section, set below via #menu-version.)

// any uncaught error surfaces in the status line (self-diagnosing panel)
window.onerror = (msg, src, line) => {
  const s = $("status");
  if (s) { s.className = "status status--err"; s.textContent = `Panel error: ${msg} (${(src || "").split("/").pop()}:${line})`; }
};

// graceful outside Premiere (plain-browser preview): stub the CEP bridge
const bridge = window.__adobe_cep__ || {
  evalScript: (src, cb) => cb && cb("none"),
  getSystemPath: () => "",
};

// extension root on disk — host.jsx resolves MOGRTs relative to this, and the
// caption installer + auto-updater use it too. The raw bridge returns a URI-encoded
// file:// path; CSInterface would decode it, but we call the raw bridge, so we must
// replicate its platform-specific decode by hand:
//   Mac:     file:///Users/…   -> /Users/…        (strip "file://", leading / is correct)
//   Windows: file:///C:/Users/… -> C:/Users/…      (also drop the / BEFORE the drive)
// The second replace is the Windows fix: without it EXT_ROOT stayed "/C:/Users/…",
// an invalid path, so every File(...).exists was false and "Add" reported
// "MOGRT not found" on Windows while working on Mac.
let EXT_ROOT = "";
try {
  EXT_ROOT = decodeURIComponent(String(bridge.getSystemPath("extension") || ""))
    .replace(/^file:\/\//, "")
    .replace(/^\/([A-Za-z]:)/, "$1");
} catch (e) { /* leave empty; host reports MOGRT-not-found with detail */ }

let curEl = "lt";
let curFmt = null;

/* ---------- host bridge ---------- */
// Premiere can drop an evalScript callback. With no limit on the wait, the promise
// never settled: poll()'s busy flag stayed set and that poller stopped for the rest
// of the session. `ms` caps the wait; past it the call answers "", which every
// caller reads as "no answer" (the reply that comes later is ignored).
//   JSX_WAIT_MS - the default: reads, polls and quick writes.
//   JSX_LONG_MS - the Brand tab's Add (importing a template can take a while).
//   0           - no limit: tool actions run from a dialog. Package can copy media
//                 for minutes; the dialog's own grace period is the way out there.
const JSX_WAIT_MS = 10000, JSX_LONG_MS = 120000;
function jsx(call, ms = JSX_WAIT_MS) {
  return new Promise((resolve) => {
    const t = ms > 0 ? setTimeout(() => resolve(""), ms) : null;
    bridge.evalScript(call, (r) => { clearTimeout(t); resolve(r); });
  });
}
// JSON.stringify produces a valid JS string literal — safe to embed any user
// text (quotes, backslashes, unicode) into the evalScript source.
const lit = (s) => JSON.stringify(String(s));

// Readers that describe ONE clip end their reply with "|id=<clip id>". A clip's
// name is not its identity (every piece of a razored shot shares it), so the
// panel keys its bindings on the id and keeps the name for display. The id is
// OPAQUE: the host builds it (track + start ticks, see ochaClipId) and the panel
// only ever compares it or hands it back - never parse it. The id is empty when
// the host could not read the clip's start: callers then fall back to the name.
function splitId(res) {
  const str = String(res);
  const m = /\|id=([^|]*)$/.exec(str);
  return m ? { body: str.slice(0, m.index), id: m[1] } : { body: str, id: "" };
}
// One field of a "k=v|k=v" host reply ("" when absent). Field values never hold
// "|": the host replaces it in every name it sends (ochaSafe).
const kvOf = (r, k) => (String(r).match(new RegExp(k + "=([^|]*)")) || [])[1] || "";
const keyedText = (what) => (what || "This setting") + " is keyframed on this clip, so the panel left it alone.";
// ONE place turns a host "ERR|..." reply into the sentence shown to the user.
// "ERR|keyed|<what>" = the host refused to write a keyframed property: Premiere
// ignores such a write without an error, so the host reports it instead.
function hostErrText(res, fallback) {
  const str = String(res || "");
  const p = str.split("|");
  if (p[0] === "ERR" && p[1] === "keyed") return keyedText(p[2]);
  // The message is the FIRST field after "ERR|". Some replies carry more fields
  // behind it (ochaColorStatus ends "|0"), which used to be printed as text.
  if (p[0] === "ERR") return p[1] || fallback || "";
  return str || fallback || "";
}
// Background calls (the selection polls, the live slider writes) run about once a
// second, so a failure goes to the status line only when its text CHANGES.
// Returns true when the reply was an error. `key` = one per caller.
const hostErrSeen = {};
function hostFailed(key, res) {
  if (String(res).indexOf("ERR|") !== 0) {
    // Recovered: take our own warning down (warnings stay up otherwise), but only
    // if it is still the one on screen.
    if (hostErrSeen[key] && $("status").textContent === hostErrSeen[key]) hideStatus();
    hostErrSeen[key] = "";
    return false;
  }
  // "Said already" only counts while the message is still ON SCREEN. The status
  // line is hidden or overwritten from many places (a new selection, another
  // message), and remembering the text alone made the next identical refusal
  // silent: the slider moved, the clip did not, and nothing said why.
  const t = hostErrText(res);
  const s = $("status");
  const showing = !s.classList.contains("is-off") && s.textContent === t;
  if (t && (t !== hostErrSeen[key] || !showing)) { hostErrSeen[key] = t; show(esc(t), "warn"); }
  return true;
}

let hostReady = false;
let hostErr = "";
async function loadHost() {
  hostErr = "";
  // Fast path: the manifest ScriptPath loads host.jsx when Premiere STARTS, so
  // after a restart the functions are already here. Check that first.
  let t = await jsx("typeof ochaGetFormat");
  if (t === "function") { hostReady = true; return true; }
  // Not present (panel reopened after a host edit without a restart) — source
  // the file directly in the JSX engine.
  try {
    if (EXT_ROOT) await jsx("$.evalFile(" + lit(EXT_ROOT + "/jsx/host.jsx") + ")");
  } catch (e) { hostErr = "evalFile: " + (e && e.message ? e.message : e); }
  t = await jsx("typeof ochaGetFormat");
  hostReady = (t === "function");
  if (!hostReady && !hostErr) hostErr = "not sourced (typeof=" + t + ") — restart Premiere";
  return hostReady;
}

/* ---------- format chip ---------- */
async function refresh() {
  const chip = $("fmt");
  if (!hostReady) { await loadHost(); }          // self-heal if the host went away
  const res = await jsx("ochaGetFormat()");
  // No answer in time (Premiere busy, e.g. a Package copying media): keep what the
  // chip says. Reading it as "no sequence" would flash a wrong state every tick.
  if (res === "") return;
  const parts = res.split("|");
  // Every tick, BEFORE the early return below: with no sequence open the check
  // answers "none" and hides the banner, so the last sequence's warning can't linger.
  checkColor();
  if (parts.length < 4 || !parts[2]) {
    curFmt = null;
    $("add").disabled = true;
    $("add-noseq").hidden = false;               // says why Add is greyed out
    chip.title = "";
    if (parts.length === 4) {
      chip.textContent = `${parts[0]}×${parts[1]} — unsupported`;
    } else if (!hostReady) {
      // Plain words on the chip; the diagnostic stays in the tooltip for support.
      chip.textContent = "Restart Premiere";
      chip.title = "host: " + (hostErr || "not loaded");
    } else {
      chip.textContent = "no sequence";
    }
    chip.className = "chip";
    return;
  }
  $("add-noseq").hidden = true;
  chip.title = "";
  refreshTracks();
  curFmt = parts[2];
  reelTileState(curFmt === "reels");     // the reel tool's job changes with the sequence
  chip.textContent = `${parts[0]}×${parts[1]} · ${parts[3]}`;
  chip.className = "chip is-ok";
  // Not while an Add is in flight: this tick would re-enable the button under
  // it, and a second click then adds the element twice.
  if (!adding) $("add").disabled = false;
  // keep the Position sliders spanning THIS sequence's frame; placement-mode
  // values follow the format's centre (a bound clip keeps its own values)
  const w = +parts[0] || 0, h = +parts[1] || 0;
  if (w && h && (w !== curW || h !== curH)) {
    curW = w; curH = h;
    setAdjRanges();
    if (!adjEditClip) resetAdjust();
  }
}

/* ---------- track picker ----------
   "" = automatic: the host puts graphics on the top track and the readability
   gradient on the lowest FREE one, so the scrim sits under the text it exists to
   make readable. A chosen value is a 0-based track index. */
// A tool modal has its OWN track picker (the Brand-tab one is a tab away while a
// modal is open). Whichever is on screen owns the choice: modal first when a tool
// is open, otherwise the Brand tab's.
const trackPref = () => {
  const modal = $("tool-modal");                   // NOT "modal" - that id does not exist
  // Read the modal's picker ONLY while a clip-placing tool is on screen. Gating on
  // "a modal is open" alone would hand back a stale value from a tool whose Track
  // row is hidden (Package, Tidy...), i.e. a number the user never chose.
  const cfg = curTool ? TOOLS[curTool] : null;
  const inTool = cfg && cfg.places && modal && !modal.hidden;
  const sel = inTool ? $("modal-track") : $("track-pick");
  return (sel || {}).value || "";
};
let trackListSig = "";
async function refreshTracks() {
  const sels = [$("track-pick"), $("modal-track")].filter(Boolean);
  if (!sels.length) return;
  const res = await jsx("ochaTrackList()") || "none";
  const p = res.split("|");
  if (p[0] !== "OK") return;
  if (res === trackListSig) return;                 // unchanged - don't clobber the choice
  trackListSig = res;
  // The host joins the names with the unit separator: a track name can hold a
  // comma (and "|" is stripped from every name the host sends).
  const names = (p[2] || "").split(US).filter(Boolean);
  // ONE list, filled into every picker - two selects that could drift would be
  // worse than the tab-away problem this solves.
  const html = '<option value="">Automatic</option>'
    + names.map((n, i) => `<option value="${i}">${esc(n)}</option>`).reverse().join("");
  sels.forEach((sel) => {
    const keep = sel.value;
    sel.innerHTML = html;
    sel.value = names[+keep] !== undefined ? keep : "";  // keep the choice if it still exists
  });
}

/* ---------- sequence colour watch ----------
   Reading settings is safe (only the blind WRITE-back is dangerous), so the
   panel can poll this alongside the format chip. Shows a banner - never a
   modal - because this re-runs every 2.5s and on every sequence switch. */
async function checkColor() {
  const banner = $("color-banner");
  if (!banner) return;
  const res = await jsx("ochaColorStatus()") || "none";
  const p = res.split("|");
  if (p[0] !== "OK") { banner.hidden = true; return; }
  const ok = p[3] === "1";
  banner.hidden = ok;
  if (!ok) {
    // Plain words, no colour-space names (Javi, 2026-12-11). p[4] still names the
    // space for the title tooltip, for whoever is debugging.
    $("color-banner-msg").textContent = "This sequence will export washed out.";
    $("color-banner-msg").title = p[4] || "";
  }
}

/* ---------- status ---------- */
let statusTimer = null;
function show(msg, kind) {
  const s = $("status");
  s.className = "status status--" + kind;
  s.innerHTML = msg;
  s.parentElement.classList.remove("is-empty");   // the band only takes room with a message in it
  justAdded = false;
  clearTimeout(statusTimer);
  // success messages clear themselves after a few seconds; warnings/errors stay put
  // so they can be read and acted on.
  if (kind === "ok") statusTimer = setTimeout(hideStatus, 7000);
}
function hideStatus() {
  clearTimeout(statusTimer);
  const s = $("status");
  s.className = "status is-off";
  s.parentElement.classList.add("is-empty");
  justAdded = false;
}

/* ---------- add ---------- */
const RS = "\u001E", US = "\u001F";      // record / unit separators (untypeable)

function collectValues() {
  const kv = [];
  const push = (key, val) => kv.push(key + US + val);
  // EMPTY FIELDS ARE SENT AS EMPTY, never skipped. Skipping them left the template's
  // baked-in placeholder on screen ("Job title, Duty station") when you filled only
  // one line — and, once the panel could edit a selected clip, made it impossible to
  // CLEAR a line: the field was never written, so the 900ms mirror read the old value
  // straight back into the box. Delete, refill, delete, refill. Both templates hide
  // and reflow around an empty line, so "" is the correct instruction, not silence.
  if (curEl === "lt") {
    push("Name", $("lt-name").value.trim());
    push("Title", $("lt-title").value.trim());
    push("3rd line (optional)", $("lt-title2").value.trim());   // host aliases to the old EGP name on pre-0.42 clips
    push("Centre align", $("lt-centre").checked);
    // Chosen BEFORE placing, so a UN-style lower third goes down in one step.
    // "@" prefix keeps it out of the clip's auto name (see ochaAdd).
    push("@font", placementFont);
  } else if (curEl === "loc") {
    push("Place", $("loc-place").value.trim());
    push("Date", $("loc-date").value.trim());
    const blue = document.querySelector("#pin-colour .seg__opt.is-active");
    push("Pin colour", (blue && blue.dataset.col === "blue") ? 1 : 0);   // 0-based: Red=0, Blue=1
    push("Show pin icon", $("loc-icon").checked);
  } else if (curEl === "ending") {
    push("Over black", $("end-black").checked);
    push("Top right", $("end-topright").checked);   // ignored by the template while Over black is on
  } else if (curEl === "text") {
    // one control per line — matches the template's "Line 1/2/3" EGP fields.
    // Empty lines are skipped: the template's expressions close the gap.
    ["text-l1", "text-l2", "text-l3"].forEach((id, i) => {
      push("Line " + (i + 1), $(id).value.trim());   // empty included — see above
    });
    // the readability gradient is its OWN template with its own button + modal —
    // deliberately NOT part of this CTA, which adds the text only
  }
  // Position rides along only when moved off the frame centre (absolute px,
  // clamped — see the Position controls block). Scale stays parked: no @scale
  // is ever sent, so every element keeps the template's designed size.
  if (curFmt && curW && curH) {
    const px = clampPos($("adj-x-n").value, "w"), py = clampPos($("adj-y-n").value, "h");
    if (px !== adjCentre("w")) push("@posX", px);
    if (py !== adjCentre("h")) push("@posY", py);
  }
  return kv.join(RS);
}

function clampNum(v, dflt) {
  const n = parseFloat(v);
  return isNaN(n) ? dflt : n;
}

const EL_LABEL = { lt: "Lower third", loc: "Location", bug: "OCHA logo", ending: "Ending", text: "Text" };

// The companion web app — referenced from the Toolbox tile and the menu, so
// Premiere users discover the tools that DON'T need Premiere (compress, cut
// by transcript, captions).
const WEBAPP_URL = "https://un-ocha.github.io/quickvid_BDU/";
// The ONE way to leave the panel (http and mailto): CEP won't follow a plain link.
function openExternal(url) {
  try {
    if (window.cep && window.cep.util) window.cep.util.openURLInDefaultBrowser(url);
    else window.open(url);
  } catch (e) { try { window.open(url); } catch (e2) {} }
}

/* The readability scrim is a template of its own (OCHA Gradient), added by its own
   button + modal rather than riding along with the Text CTA — Text, Captions and the
   Toolbox all reach the same one. `pos` is bottom | top | full. */
function addGradient(pos, opacity) {
  // "middle-left" / "middle-right" in analytics: the half is a real usage signal,
  // not a variant of plain middle.
  const half = pos === "middle" ? gradHalf() : "full";
  try { Analytics.ping("gradient:" + pos + (half === "full" ? "" : "-" + half)); } catch (e) {}
  // NO INVERSION HERE — send "Top" to mean top. This flipped twice, so the
  // arithmetic, once: the template's expression is
  //     Top > 0 ? 0 : 180        (Linear Wipe clears the side the angle points AWAY from)
  // so Top=true -> angle 0 -> scrim at the TOP, Top=false -> 180 -> BOTTOM.
  // The panel briefly inverted this to compensate for templates built BEFORE that
  // expression was fixed; once they were rebuilt the inversion became a double
  // negative and "Top" started producing a bottom gradient. If it ever looks swapped
  // again, the templates are stale — rebuild them, don't flip this.
  // The halves are only meaningful under Middle, and the template reads them that
  // way too (its expression gates on `mid`) - but send them false anywhere else
  // so an old clip edited into a new position can never keep a stale cloud.
  const kv = ["Top" + US + (pos === "top" ? "true" : "false"),
              "Middle" + US + (pos === "middle" ? "true" : "false"),
              "Middle left" + US + (half === "left" ? "true" : "false"),
              "Middle right" + US + (half === "right" ? "true" : "false"),
              "Full screen" + US + (pos === "full" ? "true" : "false"),
              "Opacity" + US + (opacity == null ? 80 : opacity)].join(RS);
  // gradient defaults to "bottom" in the host, so an empty pref still lands low
  return jsx(`ochaAdd("gradient",${lit(curFmt)},${lit(EXT_ROOT)},${lit(kv)},${lit(trackPref())})`, 0).then((r) => r || "");
}
// The vignette is an ordinary OCHA element, so it rides the same add path as the
// rest - which is also how it inherits the track picker and the size/position
// binder for free. It goes on TOP by default: it darkens the picture, so it has
// to sit above the footage (the readability gradient is the opposite case).
function addVignette(amount) {
  const kv = ["Amount" + US + (amount == null ? 55 : amount),
              "Size" + US + 50].join(RS);
  return jsx(`ochaAdd("vignette",${lit(curFmt)},${lit(EXT_ROOT)},${lit(kv)},${lit(trackPref())})`, 0)
    .then((r) => r || "");
}
function gradPos() {
  const g = document.querySelector("#grad-pos .seg__opt.is-active");
  return (g && g.dataset.pos) || "bottom";
}
function gradHalf() {
  const g = document.querySelector("#grad-mid-w .seg__opt.is-active");
  return (g && g.dataset.half) || "full";
}
// The Middle sub-section only exists while Middle is the chosen position.
function setMidUI() {
  const box = $("grad-mid");
  if (box) box.hidden = gradPos() !== "middle";
}
function gradOpacity() { return clampNum($("grad-op-n").value, 80); }

let adding = false;          // an Add is waiting on Premiere (refresh() must not re-enable the button)
let justAdded = false;       // the status line is the result of an Add (see setBound)
async function addElement() {
  hideStatus();
  // The button is hidden while a clip is bound (every field writes live there), so
  // this is only the guard behind it: a bound clip must never get a duplicate.
  if (boundClip) return;
  if (!curFmt) return show("This sequence isn’t one of the OCHA formats (9:16, 4:5, 1:1, 16:9).", "warn");
  const btn = $("add");
  btn.disabled = true;
  adding = true;
  show("Adding…", "ok");
  try {
    const call = `ochaAdd(${lit(curEl)},${lit(curFmt)},${lit(EXT_ROOT)},${lit(collectValues())},${lit(trackPref())})`;
    const res = await jsx(call, JSX_LONG_MS) || "";
    if (res.indexOf("OK|") === 0) {
      try { Analytics.ping("add:" + curEl + ":" + (curFmt || "?")); } catch (e) {}
      const track = kvOf(res, "track");
      // Everything the host sends is plain text, and show() writes HTML: escape it.
      // No "Applied: Name, Title, ..." list: it named internal controls (Javi, 2026-12-11).
      const warn = kvOf(res, "warn");
      let msg = `Added on ${esc(track)}.`;
      if (warn) msg += ` <em>${esc(warn)}</em>`;
      show(msg, warn ? "warn" : "ok");
      justAdded = true;
    } else {
      show(esc(hostErrText(res, "No response from Premiere.")), "err");
    }
  } catch (e) {
    show("Error: " + esc(e && e.message ? e.message : e), "err");
  } finally {
    adding = false;
    btn.disabled = !curFmt;
  }
}

/* ---------- Position controls (0.42: position only, scale parked) ----------
   ABSOLUTE comp pixels — the same numbers Premiere shows in Effect Controls >
   Motion > Position. Default = the frame centre (what every template designs
   around). Three input routes, all clamped to [0..W]/[0..H] so a clip can
   never leave the comp (the host clamps again as the hard cap): the slider
   (its min/max ARE the frame), the ±1px arrows, and the number field, which
   snaps back into range when a typed value is too high/low. */
// [slider id, number id, axis ("w"|"h"), reset id, dec arrow, inc arrow]
const ADJ_PAIRS = [
  ["adj-x", "adj-x-n", "w", "adj-x-r", "adj-x-dec", "adj-x-inc"],
  ["adj-y", "adj-y-n", "h", "adj-y-r", "adj-y-dec", "adj-y-inc"],
];
let curW = 0, curH = 0;               // active sequence frame size (set by refresh)
const adjMax = (axis) => (axis === "w" ? curW : curH) || 1080;
const adjCentre = (axis) => Math.round(adjMax(axis) / 2);
const clampPos = (v, axis) => {
  const n = Math.round(parseFloat(v));
  return isNaN(n) ? adjCentre(axis) : Math.max(0, Math.min(adjMax(axis), n));
};
// sliders span the frame exactly; called when the format (or bound clip) changes
function setAdjRanges() {
  ADJ_PAIRS.forEach(([sId, nId, axis]) => {
    $(sId).min = 0; $(sId).max = adjMax(axis);
    $(nId).min = 0; $(nId).max = adjMax(axis);
  });
}
function linkPair(sliderId, numId) {
  const s = $(sliderId), n = $(numId);
  s.addEventListener("input", () => { n.value = s.value; });
  n.addEventListener("input", () => {
    const v = parseFloat(n.value);
    if (!isNaN(v)) s.value = Math.max(+s.min, Math.min(+s.max, v));
  });
  // On Enter/blur the box takes the slider's (clamped) value: a typed 500 or an
  // empty box would otherwise stay on screen while the slider said something else.
  n.addEventListener("change", () => { n.value = s.value; });
}
function resetAdjust() {
  ADJ_PAIRS.forEach(([sId, nId, axis]) => {
    $(sId).value = adjCentre(axis); $(nId).value = adjCentre(axis);
  });
}
// Reset = back to the TEMPLATE's designed spot (host reads the parameter's own
// default), NOT the frame centre - which is what made this behave like a
// one-step undo. With nothing bound there is no clip to ask, so the sliders just
// return to the format centre as a neutral starting point for the next Add.
async function resetOne(sId, nId, axis) {
  if (!adjEditClip) {
    $(sId).value = adjCentre(axis); $(nId).value = adjCentre(axis);
    return;
  }
  const res = await jsx("ochaResetPos()") || "";
  if (res.indexOf("OK|") !== 0) {
    show(esc(hostErrText(res, "Couldn’t reset the position.")), "warn");
    return;
  }
  const [, x, y] = res.split("|");
  // BOTH axes go home together: the designed position is a point, not two
  // independent numbers, so resetting one alone would leave the element skewed.
  $("adj-x").value = $("adj-x-n").value = clampPos(x, "w");
  $("adj-y").value = $("adj-y-n").value = clampPos(y, "h");
  show("Back to the template’s default position.", "ok");
}
linkPair("grad-op", "grad-op-n");     // gradient fade slider <-> number
ADJ_PAIRS.forEach(([sId, nId, axis, rId, decId, incId]) => {
  linkPair(sId, nId);
  const nudge = (delta) => {
    const v = clampPos(+$(nId).value + delta, axis);
    $(sId).value = v; $(nId).value = v;
    adjLiveWrite();
  };
  $(decId).addEventListener("click", () => nudge(-1));
  $(incId).addEventListener("click", () => nudge(+1));
  // typed values commit on change (Enter/blur) and STICK to the frame limits
  $(nId).addEventListener("change", () => {
    const v = clampPos($(nId).value, axis);
    $(sId).value = v; $(nId).value = v;
    adjLiveWrite();
  });
  const r = $(rId);
  if (r) r.addEventListener("click", () => resetOne(sId, nId, axis));
});

// advanced accordion — collapsed by default; caution note inside
function setAdjustOpen(open) {
  $("adj-toggle").setAttribute("aria-expanded", open ? "true" : "false");
  $("adj-body").hidden = !open;
}
function collapseAdjust() { setAdjustOpen(false); }
$("adj-toggle").addEventListener("click", () => {
  setAdjustOpen($("adj-toggle").getAttribute("aria-expanded") !== "true");
});

/* selection-aware editing: bind the sliders to a selected OCHA clip.
   In edit mode, slider changes apply live to that clip; with nothing selected
   the sliders are placement defaults for the next Add. */
let adjEditClip = null;   // bound clip's id (its name when the host could not read the clip's start), or null
let adjDragging = false, adjTimer = null;
["adj-x", "adj-y", "adj-x-n", "adj-y-n"].forEach((id) => {
  const el = $(id);
  el.addEventListener("pointerdown", () => { adjDragging = true; });
  el.addEventListener("pointerup", () => { adjDragging = false; });
  el.addEventListener("input", adjLiveWrite);
});
function adjLiveWrite() {
  if (!adjEditClip) return;                     // placement mode → nothing to write
  clearTimeout(adjTimer);
  adjTimer = setTimeout(async () => {
    const r = await jsx(`ochaWriteMotion(${clampPos($("adj-x-n").value, "w")},${clampPos($("adj-y-n").value, "h")})`) || "";
    // A refused write (keyframed Position, selection gone) is said once, not ignored:
    // otherwise the slider moves and the clip does not.
    hostFailed("motion-write", r);
  }, 100);
}
function setAdjustEditing(name) {
  // The inside warning is gone: it repeated the pill's message. The pill alone
  // carries it now, and swaps to "editing" while bound to a clip.
  const tag = document.querySelector(".adj-tag");
  if (!tag) return;
  if (name) {
    tag.textContent = "editing";
    tag.style.color = "var(--accent)"; tag.style.borderColor = "var(--accent)"; tag.style.background = "var(--accent-bg)";
  } else {
    tag.textContent = "use with care";
    tag.style.color = ""; tag.style.borderColor = ""; tag.style.background = "";
  }
}
async function syncAdjust() {
  if (!hostReady || adjDragging) return;
  if (!document.querySelector('.sec[data-sec="brand"]').classList.contains("is-open")) return;
  // don't fight the user mid-typing in a number field
  const act = document.activeElement;
  if (act && (act.id === "adj-x-n" || act.id === "adj-y-n")) return;
  const raw = await jsx("ochaReadMotion()") || "none";
  // An "ERR|..." reply has a pipe too: without this test it parsed as a clip called ERR.
  if (hostFailed("motion", raw) || raw === "none" || raw.indexOf("|") < 0) {
    // unbound → back to placement mode at the frame centre, so the LAST clip's
    // position can't silently ride into the NEXT Add
    if (adjEditClip !== null) { adjEditClip = null; setAdjustEditing(null); resetAdjust(); collapseAdjust(); }
    syncFont(null);
    return;
  }
  // <name>|<x>|<y>|<W>|<H>|...|id=<clip id> — absolute px + the clip's own frame size
  const { body, id } = splitId(raw);
  const p = body.split("|");
  const key = id || p[0];
  if (key !== adjEditClip) {                     // newly selected clip → bind + populate
    adjEditClip = key;
    setAdjustEditing(p[0]);
    // stays COLLAPSED on purpose (Javi): position is a use-with-caution control,
    // so it never opens itself — a new binding even closes it again
    collapseAdjust();
    if (+p[3] && +p[4]) { curW = +p[3]; curH = +p[4]; }
    setAdjRanges();
    $("adj-x").value = $("adj-x-n").value = clampPos(+p[1], "w");
    $("adj-y").value = $("adj-y-n").value = clampPos(+p[2], "h");
    syncFont(p[0], p[6]);                          // p[6] = font index, same call
  }
}

/* ---------- Advanced settings > Font ----------
   Two modes, same control:
     PLACEMENT (nothing selected) - the dropdown is the choice for the NEXT Add,
       sent as @font in collectValues(). Javi: "font selection doesn't appear
       before placing. It should, in case I want to place straight away the UN
       style with Bebas."
     EDIT (an OCHA clip selected) - it mirrors that clip and writes to it live.

   Only the lower third has a Font control, so the group shows for `lt` and stays
   hidden elsewhere. A template built before the feature reports "none" and the
   group hides in edit mode too, rather than offering a control that does nothing. */
let fontClip = null;
// The choice for the NEXT Add, kept SEPARATE from whatever a selected clip happens
// to use. Without this the dropdown carried the last-edited clip's font into the
// next placement, so a new lower third came out Bebas — the OCHA default must
// survive editing a UN-style clip.
// 0-BASED (Raleway=0, Bebas=1) — same convention as "Pin colour". See index.html.
let placementFont = 0;
// NOT `|| 0`-style coercion: 0 is a VALID choice here (it is the OCHA default), so
// a falsy fallback would silently turn Raleway into Bebas.
const fontChoice = () => {
  const v = parseInt(($("adj-font") || {}).value, 10);
  return isNaN(v) ? 0 : v;
};

// Visibility ONLY — must never touch fontClip. selectEl() calls this, and selectEl
// runs when a clip BINDS (setBound -> selectEl). It used to call syncFont(null),
// which cleared the binding a moment after syncAdjust had set it: the dropdown then
// silently did nothing from the panel while Premiere's own Properties still worked.
function fontVisibility() {
  const wrap = $("adj-font-wrap");
  if (wrap && !fontClip) wrap.hidden = curEl !== "lt";   // edit mode: syncFont owns it
}

// `idx` comes from ochaReadMotion's last field — no extra round trip. "" means the
// template has no Font control (an older installed template).
function syncFont(clipName, idx) {
  const wrap = $("adj-font-wrap"), sel = $("adj-font");
  if (!wrap || !sel) return;
  if (!clipName) {                                // back to placement mode
    fontClip = null;
    sel.value = String(placementFont);            // restore the next-Add choice
    wrap.hidden = curEl !== "lt";
    return;
  }
  // "" (not a number) = the template has no Font control -> hide. 0 is VALID
  // (Raleway), so this must test for NaN, never for falsiness.
  const n = parseInt(idx, 10);
  if (isNaN(n)) { wrap.hidden = true; fontClip = null; return; }
  sel.value = String(n);
  wrap.hidden = false;
  fontClip = clipName;
}
if ($("adj-font")) {
  $("adj-font").addEventListener("change", async () => {
    // Placement mode: remember it for the next Add; there is nothing to write yet.
    if (!fontClip) { placementFont = fontChoice(); return; }
    const r = await jsx(`ochaSetFont(${fontChoice()})`) || "";
    if (r.indexOf("ERR|") === 0) show(esc(hostErrText(r)), "warn");
  });
}


/* ---------- editing the SELECTED clip ----------
   Select an OCHA clip and the panel binds to it: its real text is loaded into the
   fields and the Add button goes away, so typing changes THAT clip instead of
   silently building a second one. Deselect and it goes back to adding.
   Mirrors how the Size & position sliders already behave. */
const FIELD_OF = {                       // EGP control name -> panel input id
  "Name": "lt-name",
  "Title": "lt-title",
  "3rd line (optional)": "lt-title2",         // current template name…
  "Title line 2 (optional)": "lt-title2",     // …and the pre-0.42 one, so old clips still load
  "Place": "loc-place",
  "Date": "loc-date",
  "Line 1": "text-l1",
  "Line 2": "text-l2",
  "Line 3": "text-l3",
};
// Only these elements have editable fields, so only these drive "editing mode".
// The OCHA logo (bug) and the readability gradient have nothing to edit — their
// panes just say "add it" — so selecting one must NOT bind the panel and put it in
// editing mode. (Toolbox items aren't timeline clips, so they never reach the
// selection poll at all.)
const EDITABLE_EL = { lt: 1, loc: 1, ending: 1, text: 1 };
let boundClip = null;                    // NAME of the clip we're editing (what the host's writes take), or null
let boundId = "";                        // its clip id ("" if the host could not read the clip's start)
let textWriteTimer = null;

// `id` is only passed when the SELECTION set the binding; our own renames call
// this with the new name and keep the id they already had.
function setBound(clipName, el, id) {
  const was = boundClip ? (boundId || boundClip) : null;
  boundClip = clipName;
  if (!clipName) boundId = ""; else if (id !== undefined) boundId = id;
  // The SELECTION moved to another clip (not our own rename, which passes no id):
  // a message about the last clip must not sit above this one. The one message
  // that stays is the result of an Add, when Premiere selects the clip just added.
  const now = boundClip ? (boundId || boundClip) : null;
  if (was !== now && (id !== undefined || !clipName)) {
    if (justAdded && clipName) justAdded = false; else hideStatus();
  }
  // make the mode unmistakable: sticky banner + accent ring on the whole app.
  // The same class hides the Add button (styles.css): every field writes live.
  document.querySelector(".app").classList.toggle("is-editing", !!clipName);
  $("edit-banner").hidden = !clipName;
  if (clipName) $("edit-banner-el").textContent = EL_LABEL[el] || "Element";
  if (clipName && el && el !== curEl) selectEl(el, true);   // show the matching pane
}

// "+ New": drop the binding so the CTA adds a fresh element. Deselecting in
// Premiere is what truly unbinds (the poll re-reads the selection), so ask the
// host to clear it; setBound(null) flips the UI back immediately.
$("edit-banner-new").addEventListener("click", () => {
  jsx("ochaClearSelection()");
  setBound(null, null);
  hideStatus();
});

function fillFields(blob) {
  (blob || "").split(RS).forEach((pair) => {
    if (!pair) return;
    const [ctl, val] = pair.split(US);
    const id = FIELD_OF[ctl];
    if (id && $(id)) $(id).value = val || "";
  });
}

let mirrorTick = 0;
// Unbind + drop any pending debounced write: it belonged to the clip we are
// letting go of, and must never land on whatever gets selected next.
function dropBinding() {
  clearTimeout(textWriteTimer);
  textWriteBusy = false;
  setBound(null, null);
  hideStatus();          // any message about that clip is now stale
}
async function syncText() {
  if (!hostReady) return;

  // Fast path: ask only WHICH clip is selected. Reading every text property on every
  // tick meant a getMGTComponent() plus a getValue() per control a few times a second
  // — the load in flight when Premiere crashed while editing. Full values are read on
  // a selection change, and otherwise only every 4th tick (~4s) to pick up edits made
  // in Premiere's own panel.
  const rawHead = await jsx("ochaSelectedName()") || "none";
  const readFailed = hostFailed("selection", rawHead);
  if (readFailed || rawHead === "none") {
    if (boundClip !== null) {
      dropBinding();
      // dropBinding clears the status line (messages about the old clip are
      // stale). A read ERROR is not about the old clip: put it back.
      if (readFailed) hostFailed("selection", rawHead);
    }
    return;
  }
  const { body: head, id } = splitId(rawHead);       // <name>|<element>|id=<clip id>
  const i = head.indexOf("|");
  if (i < 0) return;
  const name = head.slice(0, i), el = head.slice(i + 1);
  // Non-editable element selected (OCHA logo / gradient) — don't bind. If we were
  // editing something, drop it: the selection genuinely moved to a clip the panel
  // can't edit, so staying in editing mode would be a lie.
  if (!EDITABLE_EL[el]) {
    if (boundClip !== null) dropBinding();
    return;
  }
  // Same clip = same id. Two lower thirds with the same text share a NAME, so by
  // name alone, clicking from one to the other kept the first one's fields on
  // screen. The name decides only when the host could not read the clip's start.
  const changed = (id && boundId) ? id !== boundId : name !== boundClip;
  if (changed) {
    // rebind FIRST — a pending write belonged to the previous clip, drop it
    clearTimeout(textWriteTimer); textWriteBusy = false;
    setBound(name, el, id);
  } else if (name !== boundClip) {
    boundClip = name;          // renamed (our live rename, or in Premiere): same clip, follow the name
  }
  // Only the FIELD REFILL yields to the typist / an in-flight write. These guards
  // used to sit at the TOP of the poll, so with focus parked in any field a
  // deselect in Premiere was never noticed — the panel claimed something was
  // selected with nothing selected. Selection truth is reconciled above, always.
  if (document.activeElement && document.activeElement.closest("section.pane")) return;
  if (textWriteBusy) return;
  if (!changed && (++mirrorTick % 4) !== 0) return;

  const res = await jsx("ochaReadText()") || "none";
  if (hostFailed("text", res) || res === "none" || res.indexOf("|") < 0) return;
  const i1 = res.indexOf("|"), i2 = res.indexOf("|", i1 + 1);
  const blob = res.slice(i2 + 1);
  if (!textWriteBusy) fillFields(blob);      // re-check: a write may have started
}

// Typing while bound writes straight to that clip, debounced so every keystroke
// isn't a round-trip into Premiere.
let textWriteBusy = false;              // an edit is debouncing/in flight — fields lead the clip
function textEdited() {
  if (!boundClip) return;
  clearTimeout(textWriteTimer);
  textWriteBusy = true;                 // without this, a poll landing inside the debounce
  const expect = boundClip, expectId = boundId;   // the clip this edit belongs to
  textWriteTimer = setTimeout(async () => {   // window would revert the field and the stale
    try {                                     // value would then get WRITTEN — a lost edit.
      const same = () => (expectId ? boundId === expectId : boundClip === expect);
      if (!boundClip || !same()) return;      // unbound or moved mid-debounce — void
      // Renames live, so the item tracks what you typed. Safe now: the host
      // no-ops when the name is unchanged, and we ADOPT the new name below so the
      // poll never mistakes our own rename for a new selection (that mistake is
      // what made the fields refill under the typist).
      // `expect` is the name as of the KEYSTROKE. Our own live rename can move it
      // under an in-flight write, so a name mismatch here is usually us, not the
      // user — resend once against the current name rather than cry wolf.
      // With an id the host matches on that, and the rename cannot trip it; the
      // resend below is only for a clip the host could not read the start of.
      let res = await jsx(`ochaWriteText(${lit(collectValues())},true,${lit(expectId ? "id=" + expectId : expect)})`) || "";
      if (!expectId && res.indexOf("Selection changed") !== -1 && boundClip && boundClip !== expect) {
        res = await jsx(`ochaWriteText(${lit(collectValues())},true,${lit(boundClip)})`) || "";
      }
      if (res.indexOf("OK|") !== 0) {
        // The selection going away mid-debounce is a no-op, not a failure. Errors
        // are sticky by design, so a background write must never raise one for it:
        // deselecting after typing left a red banner sitting there forever.
        const benign = res.indexOf("Selection changed") !== -1 ||
                       res.indexOf("Select an OCHA clip first") !== -1;
        if (!benign) show(esc(hostErrText(res, "Couldn’t update the clip.")), "err");
        return;
      }
      const named = kvOf(res, "named");
      if (named && same()) setBound(named, curEl);
    } finally { textWriteBusy = false; }
  }, 400);
}
// Bind to EVERY control in the element panes, not just the text inputs — the first
// pass only wired FIELD_OF, so toggling "Centre align" (and the icon / over-black
// checkboxes) changed nothing on the selected clip.
document.querySelectorAll('section.pane input, section.pane select').forEach((el) => {
  el.addEventListener("input", textEdited);
  el.addEventListener("change", textEdited);
});

/* ---------- UI wiring ---------- */
function selectEl(el, fromClip) {
  // Clicking a DIFFERENT card by hand = "I want to make a NEW one of these". Just
  // unbinding the UI isn't enough: the old clip is still selected in Premiere, so the
  // 900ms mirror poll re-binds to it and yanks the pane straight back (the "it keeps
  // going back to the OCHA logo" report). Clear Premiere's selection too, so the poll
  // returns none and this really is a clean slate for the new element.
  if (!fromClip && boundClip && el !== curEl) {
    jsx("ochaClearSelection()");
    setBound(null, null);
  }
  curEl = el;
  document.querySelectorAll(".card").forEach((c) => c.classList.toggle("is-active", c.dataset.el === el));
  document.querySelectorAll(".pane").forEach((p) => p.classList.toggle("is-open", p.dataset.pane === el));
  // … each element starts at the default position — unless the sliders are bound
  // to a selected clip. Binding calls this too (setBound -> selectEl), and a reset
  // then left the frame centre on screen for a clip that sits elsewhere: the next
  // 1 px nudge threw it to the centre.
  if (!adjEditClip) resetAdjust();
  collapseAdjust();    // … with the advanced panel closed
  fontVisibility();    // … and Font shows only for the lower third
  hideStatus();
}
document.querySelectorAll(".card").forEach((c) => c.addEventListener("click", () => selectEl(c.dataset.el)));

// segmented controls (pin colour, text-gradient) — one active option each
["#pin-colour", "#grad-pos", "#grad-mid-w"].forEach((sel) => {
  document.querySelectorAll(sel + " .seg__opt").forEach((b) => {
    b.addEventListener("click", () => {
      document.querySelectorAll(sel + " .seg__opt").forEach((q) => q.classList.toggle("is-active", q === b));
      if (sel === "#pin-colour") textEdited();          // not an <input> — bind it by hand
      if (sel === "#grad-pos") setMidUI();              // Middle reveals its own width row
    });
  });
});

/* Controls that only mean something while another is in a given state:
   - the pin colour tints the pin ICON, so its row goes while the icon is off;
   - the ending template ignores "Top right" while "Over black" is on (the logo
     stays centred over black), so the toggle is disabled then, not left live. */
function paneGates() {
  $("pin-colour-row").hidden = !$("loc-icon").checked;
  const tr = $("end-topright");
  tr.disabled = $("end-black").checked;
  tr.closest(".opt-check").classList.toggle("is-disabled", tr.disabled);
}
["loc-icon", "end-black"].forEach((id) => $(id).addEventListener("change", paneGates));
paneGates();

$("add").addEventListener("click", addElement);

// section tabs
document.querySelectorAll(".tab").forEach((t) => {
  t.addEventListener("click", () => {
    const sec = t.dataset.sec;
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("is-active", x === t));
    document.querySelectorAll(".sec").forEach((s) => s.classList.toggle("is-open", s.dataset.sec === sec));
    hideStatus();
  });
});

/* ---------- Toolbox (DataViz pattern: tile → modal with info + a CTA to run) ----------
   Each tool has: `explain` (static "what this does", always shown), an `info`
   call (read-only — the live status line, may carry a trailing "|<count>"), and
   an `action` call (mutates the project). Count-gated tools disable the CTA when
   there's nothing to do. */
/* ---------- packaged-project template relink ----------
   The packager copies the .prproj as a plain file, so nothing is relinked yet.
   A .prproj is gzipped XML with the media paths in it as text, and CEP gives us
   Node + zlib — so every path is rewritten here. Doing it as text is also what
   lets MOGRTs relink at all: Premiere's changeMediaPath refuses templates outright
   (measured — canChangeMediaPath returns false for every one), and this never asks it.

   Only ever touches the COPY inside the package; the project you are working in is
   never opened or modified. A .bak is written first and restored if the result
   doesn't verify, so a failed rewrite leaves a working project, not a broken one. */
async function relinkPackagedProject(fixFile) {
  try {
    const fs = require("fs"), zlib = require("zlib"), path = require("path");
    if (!fs.existsSync(fixFile)) return "";
    // tolerate CR, LF or CRLF - ExtendScript's File writes Mac line endings by default
    const lines = fs.readFileSync(fixFile, "utf8").split(/\r\n|\r|\n/).filter(Boolean);
    try { fs.unlinkSync(fixFile); } catch (e) {}
    const proj = lines.shift();
    const pairs = lines.map((l) => l.split("\t")).filter((p) => p.length === 2);
    if (!proj || !pairs.length || !fs.existsSync(proj)) return "";

    const raw = fs.readFileSync(proj);
    let xml, gz = false;
    try { xml = zlib.gunzipSync(raw).toString("utf8"); gz = true; }
    catch (e) { xml = raw.toString("utf8"); }        // Premiere can save uncompressed

    const bak = proj + ".bak";
    fs.writeFileSync(bak, raw);

    // A path can appear plain, percent-encoded, or XML-escaped depending on the
    // element it sits in, and the API may hand it to us in any of those forms.
    // Generate every spelling of BOTH sides and swap like for like.
    const forms = (p) => {
      const out = [];
      const dec = (() => { try { return decodeURI(p); } catch (e) { return p; } })();
      const enc = (() => { try { return encodeURI(dec); } catch (e) { return dec; } })();
      const esc = (x) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      for (const v of [p, dec, enc, esc(dec)]) if (v && out.indexOf(v) === -1) out.push(v);
      return out;
    };
    let hits = 0;
    for (const [oldP, newP] of pairs) {
      const from = forms(oldP), to = forms(newP);
      for (let i = 0; i < from.length; i++) {
        const b = to[i] !== undefined ? to[i] : to[0];
        const parts = xml.split(from[i]);
        if (parts.length > 1) { hits += parts.length - 1; xml = parts.join(b); }
      }
    }
    if (!hits) {
      try { fs.unlinkSync(bak); } catch (e) {}
      // Nothing matched, which should be impossible - leave the evidence next to
      // the package rather than a silent no-op.
      try {
        const diag = [
          "Relink found 0 matches. What the project asked for vs what is in the .prproj:",
          "", "PAIRS (first 5):",
          ...pairs.slice(0, 5).map(([a, b]) => "  FROM " + a + "\n    TO " + b),
          "", "SAMPLE PATHS FOUND INSIDE THE PROJECT FILE (first 5):",
          ...(xml.match(/<(?:FilePath|ActualMediaFilePath)>[^<]*<\/(?:FilePath|ActualMediaFilePath)>/g) || [])
              .slice(0, 5).map((m) => "  " + m),
        ].join("\n");
        fs.writeFileSync(path.join(path.dirname(proj), "_relink_diagnostic.txt"), diag, "utf8");
      } catch (e) {}
      return " Could not relink the copy — nothing matched. See _relink_diagnostic.txt in the package.";
    }

    fs.writeFileSync(proj, gz ? zlib.gzipSync(Buffer.from(xml, "utf8")) : Buffer.from(xml, "utf8"));

    // VERIFY by reading it back the way Premiere would: it must still decompress,
    // and none of the old paths may survive. Anything less and we put the .bak back.
    let check;
    try {
      const re = fs.readFileSync(proj);
      check = gz ? zlib.gunzipSync(re).toString("utf8") : re.toString("utf8");
    } catch (e) { check = null; }
    // Reuse forms() — an earlier cut called a helper (enc) that the rewrite had
    // already replaced, so verification threw AFTER the file was written: the
    // relink had actually worked and the tool reported an error.
    const stale = check
      ? pairs.filter(([oldP]) => forms(oldP).some((v) => check.indexOf(v) !== -1)).length
      : 1;
    if (!check || stale) {
      fs.copyFileSync(bak, proj);
      try { fs.unlinkSync(bak); } catch (e) {}
      return " Relinking was reverted (the rewritten project didn’t verify) — the package still points at the originals.";
    }
    try { fs.unlinkSync(bak); } catch (e) {}
    return ` Relinked ${pairs.length} file(s) inside the package (${hits} reference(s) rewritten) — it opens self-contained.`;
  } catch (e) {
    return " Couldn’t relink the packaged project: " + e.message + ".";
  }
}

/* The CTA label, and the "this opens outside Premiere" arrow for tools that hand
   off to a browser. NINE places set this label as the modal re-reads its state, so
   it goes through one helper: an icon appended at only some of them would appear
   and vanish as the user moved around the dialog.
   FA Classic Regular arrow-up-right-from-square, inlined - the panel must work
   offline, so never the FA kit script. */
const CTA_EXT_ICON = '<svg class="btn-ext" viewBox="0 0 640 640" fill="currentColor" aria-hidden="true"><path d="M352 88C352 101.3 362.7 112 376 112L494.1 112L263.1 343C253.7 352.4 253.7 367.6 263.1 376.9C272.5 386.2 287.7 386.3 297 376.9L528 145.9L528 264C528 277.3 538.7 288 552 288C565.3 288 576 277.3 576 264L576 88C576 74.7 565.3 64 552 64L376 64C362.7 64 352 74.7 352 88zM144 160C99.8 160 64 195.8 64 240L64 496C64 540.2 99.8 576 144 576L400 576C444.2 576 480 540.2 480 496L480 408C480 394.7 469.3 384 456 384C442.7 384 432 394.7 432 408L432 496C432 513.7 417.7 528 400 528L144 528C126.3 528 112 513.7 112 496L112 240C112 222.3 126.3 208 144 208L232 208C245.3 208 256 197.3 256 184C256 170.7 245.3 160 232 160L144 160z"/></svg>';
function setCta(run, text) {
  if (!run) return;
  run.textContent = String(text == null ? "" : text);   // textContent first: escapes
  const cfg = TOOLS[curTool];
  if (cfg && cfg.ctaExternal) run.insertAdjacentHTML("beforeend", CTA_EXT_ICON);
}

// Shared by the TOOLS table below, so they are declared ABOVE it. Host text is
// plain text and the result line is HTML: both escape.
const trackOf = (r) => esc(kvOf(r, "track")) || "its own track";
const proseOf = (r) => esc(String(r).split("|")[2] || "") || "Done.";
const ctaOf = (cfg, n) => (cfg.cta ? cfg.cta(n) : "");   // Colour has no footer button

const TOOLS = {
  reel: {
    title: "Turn into a reel",
    // ONE line. The status line below already says what happens to THIS sequence
    // (cropped or blurred fill), so the per-shape bullets only repeated it. Shown in
    // convert mode only: reelShowMode() hides it once the sequence is a reel.
    explain: "Makes a <strong>9:16 reel</strong> from this sequence, on a copy. Your original stays as it is.",
    info: "ochaReelInfo()",
    action: () => {
      const drop = ($("reel-drop-grad") || {}).checked ? "1" : "0";
      return jsx(`ochaToReel(${lit(EXT_ROOT)},${lit(drop)},${lit("1")})`, 0).then((r) => r || "");
    },
    // On a reel the button is HIDDEN, not greyed: a disabled "Already a reel"
    // next to Done was a second button that did nothing (loadInfo, reel branch).
    cta: () => "Create reel",
    countGated: true,
    working: "Building the reel…",
    reel: true,                                     // shows the reframing block
    // The host returns a clean headline plus a diagnostic trail. Show the
    // headline; only surface the trail when something in it actually went wrong,
    // so a normal run reads like a sentence and a bad one is still debuggable.
    done: (r) => {
      const s = String(r).replace(/^OK\|/, "");
      const hit = s.match(/Reel '([^']+)' (\d+x\d+)/);
      let msg = hit
        ? `Reel created: <strong>${esc(hit[1])}</strong>.`
        : esc(s);
      const moved = s.match(/replaced=(\d+)/);
      if (moved && +moved[1] > 0) {
        msg += ` ${moved[1]} OCHA graphic${+moved[1] === 1 ? " was" : "s were"} re-placed at reel size.`;
      }
      const gone = s.match(/gradients-dropped=(\d+)/);
      if (gone) msg += ` ${gone[1]} readability gradient${+gone[1] === 1 ? " was" : "s were"} left out.`;
      const tidy = s.match(/tidy\[[^\]]*?(\d+) track/);
      if (tidy) msg += ` ${tidy[1]} empty track${+tidy[1] === 1 ? "" : "s"} removed.`;
      const other = s.match(/OTHERGFX=([^/]+)/);
      if (other) {
        msg += ` <em>These are Premiere’s own text graphics, not OCHA elements, so the tool can’t re-lay them out: `
             + `${esc(other[1].trim())}. Move them by hand — or use the panel’s <strong>Text on screen</strong> next time and they convert automatically.</em>`;
      }
      const keyed = s.match(/KEYED=([^/|]+)/);
      if (keyed) msg += ` <em>Keyframed, so left as they were: ${esc(keyed[1].trim())}.</em>`;
      const bad = s.match(/ELFAIL=([^/]+)/);
      if (bad) msg += ` <em>Couldn’t re-place: ${esc(bad[1].trim())} — add ${+moved?.[1] ? "those" : "them"} from the panel.</em>`;
      if (/captions=carried/.test(s)) {
        msg += " <em>Subtitles kept their text but not their position — Premiere won’t let a script move captions. Nudge them with the reel guide template.</em>";
      }
      if (/captions=not-scriptable/.test(s)) {
        msg += " <em>Premiere wouldn’t let the script remove the copied caption track — if you see the subtitles twice, delete the caption track on the reel (the nested square already carries them).</em>";
      }
      if (/ERR|FAILED|missing/.test(s)) msg += ` <em>${esc(s)}</em>`;
      // No "how to reframe" sentence here: the dialog switches to framing mode and
      // its own instruction line says it. It used to be said three times at once.
      return msg;
    },
  },
  package: {
    title: "Package project",
    explain: "<ul><li>Copies every file this project uses into one folder, sorted by type, with a relinked copy of the project and the OCHA templates.</li>"
      + "<li>Your open project and original files are untouched.</li></ul>",
    info: "ochaPackageInfo()",
    action: async () => {
      const res = await jsx("ochaPackageProject()", 0) || "";
      const m = res.match(/\|fix=(.+)$/);
      if (!m) return res;
      return res.replace(/\|fix=.+$/, "") + await relinkPackagedProject(m[1].trim());
    },
    cta: (n) => (n > 0 ? `Package ${n} file${n === 1 ? "" : "s"}` : "Nothing to package"),
    countGated: true,
    once: true,                                       // done once → show the result, not the CTA again
    working: "Choose a folder, then copying media + saving a relinked copy…",
  },
  gradient: {
    title: "Readability gradient",
    explain: "Dark gradient so white text stays readable.",
    trackHint: "Automatic puts the gradient under your text.",
    settings: "all",                                  // position + fade
    places: true,                                     // puts a CLIP on a track -> offer Track
    editsSelection: true,                             // ...or edits the one already selected
    needsFmt: true,
    ready: "Ready — goes in at the playhead, on its own track.",
    done: (r) => `Added on <strong>${trackOf(r)}</strong>.`,
    cta: () => "Add gradient",
    working: "Adding the gradient…",
    action: () => addGradient(gradPos(), gradOpacity()),
  },
  capstyles: {
    title: "Install caption styles",
    explain: "Adds <strong>OCHA Boxed</strong> and <strong>OCHA Clean</strong> to Premiere’s Style browser. Once per computer.",
    info: "ochaCaptionStylesInstalled()",
    infoLine: (n) => n >= 2 ? "Already installed. Run again to refresh."
      : (n === 1 ? "Partly installed — run to complete." : "Not installed yet."),
    cta: (n) => n >= 2 ? "Reinstall" : "Install caption styles",
    working: "Installing the OCHA caption styles…",
    done: (r) => `Installed <strong>${esc(kvOf(r, "installed")) || "the styles"}</strong>. `
      + `Pick one via the <strong>Style browser</strong> (Properties &gt; Track style) when you make captions.`,
    action: () => jsx(`ochaInstallCaptionStyles(${lit(EXT_ROOT)})`, 0).then((r) => r || ""),
  },
  capguides: {
    title: "Caption position guides",
    explain: "Guide lines for where captions go. <strong>View › Guide Templates</strong> › your format. Restart Premiere after installing.",
    info: "ochaCaptionGuidesInstalled()",
    checkFail: "Couldn’t check Premiere’s guide templates.",
    infoLine: (n) => n >= 4 ? "Installed. Run again to refresh."
      : (n > 0 ? "Partly installed — run to complete." : "Not installed yet — run to install."),
    cta: (n) => n >= 4 ? "Reinstall" : "Install the guides",
    working: "Installing the guide templates…",
    done: () => "Installed <strong>4 guide templates</strong>. They show under <strong>View &gt; Guide Templates</strong> after the next Premiere restart.",
    action: () => jsx("ochaInstallCaptionGuides()", 0),
  },
  webapp: {
    title: "Compress a video",
    ctaExternal: true,        // opens a browser, not a Premiere action - say so on the button
    explain: "Opens the free QuickVid web app. Look for Compress.",
    cta: () => "Open OCHA QuickVid",
    working: "Opening your browser…",
    done: () => "Opened.",
    action: () => { openExternal(WEBAPP_URL); return Promise.resolve("OK|"); },
  },
  colour: {
    title: "Colour",
    // Short on purpose: the controls are self-explanatory and the modal has to fit
    // a narrow docked panel. The long version lived here and squeezed the sliders
    // off screen (Javi, 2026-07-31).
    // ONE line (Javi, 2026-12-11: "nobody is going to read all that"). How to
    // use the sliders is visible; what is not visible is where the change lives.
    explain: "Changes apply as you go, as a colour effect you can refine in Premiere.",
    colour: true,
    info: "ochaColorStatus()",
    // Everything here applies itself: sliders live, sequence fix from its own
    // button at the bottom. A footer CTA would be a third way to do things that
    // are already done, so it is hidden and the one button left reads "Done".
    noRun: true,
  },
  tidytracks: {
    title: "Tidy tracks",
    explain: "<ul><li>Removes empty video and audio tracks. Everything is ticked \u2014 untick what you want to keep.</li>"
      + "<li>A track holding a clip is never listed, even a silent one.</li></ul>",
    info: "ochaEmptyTrackList()",
    list: true,
    listLine: (n) => n
      ? `${n} empty track${n === 1 ? "" : "s"} \u2014 untick any you want to keep.`
      : "No empty tracks \u2014 nothing to remove.",
    cta: (n) => n > 0 ? `Remove ${n} track${n === 1 ? "" : "s"}` : "Nothing selected",
    working: "Removing empty tracks\u2026",
    once: true, doneCta: "Removed",
    action: () => jsx(`ochaRemoveTracks(${lit(listTickedLabels().join(","))})`, 0),
    done: proseOf,
  },
  vignette: {
    title: "Vignette",
    explain: "<ul><li>Darkens the edges so the eye goes to the centre.</li>"
      + "<li>Its own clip \u2014 trim it to the length you want.</li></ul>",
    settings: "fade",                                 // strength only - no position
    places: true,                                     // puts a CLIP on a track -> offer Track
    editsSelection: true,                             // ...or edits the one already selected
    trackHint: "Automatic puts it on top.",
    fadeLabel: "Strength",
    fadeDefault: 55,
    needsFmt: true,
    ready: "Ready — goes in at the playhead, on its own track.",
    cta: () => "Add vignette",
    working: "Adding the vignette…",
    done: (r) => `Added on <strong>${trackOf(r)}</strong>.`,
    action: () => addVignette(gradOpacity()),
  },
  unused: {
    title: "Remove unused",
    explain: "<ul><li>Everything in the project that is on no timeline. Everything is ticked \u2014 untick what you want to keep.</li>"
      + "<li>Sequences and bins are never listed.</li></ul>"
      + "<p class=\"modal-hint\">Leftover OCHA templates go from the templates folder too. Nothing else on disk is touched.</p>",
    info: "ochaUnusedList()",
    list: true,
    listLine: (n) => n
      ? `${n} item${n === 1 ? " is" : "s are"} in the project but on no timeline.`
      : "Nothing unused \u2014 every item is used in a sequence.",
    danger: true,
    cta: (n) => (n > 0 ? `Remove ${n} item${n === 1 ? "" : "s"}` : "Nothing selected"),
    working: "Removing…",
    once: true, doneCta: "Removed",
    action: () => jsx(`ochaUnusedDelete(${lit(listTicked().join(","))})`, 0),
    done: proseOf,
  },
  tidy: {
    title: "Tidy project",
    explain: "<ul><li>Sorts the Project panel into 01 Footage / 02 Images / 03 Graphics / 04 Audio / 05 Other, plus 06 Missing.</li>"
      + "<li>Existing folders are emptied into those and removed. Sequences never move.</li></ul>"
      + "<p class=\"modal-hint\">Nothing on disk is touched. Undo with Cmd/Ctrl+Z.</p>",
    ready: "Ready — sorts whatever is loose at the top level.",
    cta: () => "Tidy project",
    once: true, doneCta: "Tidied",
    working: "Sorting into bins…",
    done: proseOf,
    action: "ochaTidyProject()",
  },
};
let curTool = null;

function modalResult(msg, kind) {
  const r = $("modal-result");
  r.hidden = false;
  r.className = "modal-result is-" + kind;
  r.innerHTML = msg;
}
function modalInfo(msg, isErr) {
  const el = $("modal-info");
  el.hidden = !msg;                              // nothing to say: no empty line
  el.className = "modal-info" + (isErr ? " is-err" : "");
  el.textContent = msg;
}
/* ---------- editing the SELECTED gradient / vignette from its own tool ----------
   Javi: "when a gradient is selected and we open that tool it says: editing
   selected, and changes on it will affect the selected gradient."

   So the Fade slider in the modal does double duty: it describes the NEXT
   gradient when nothing is selected, and drives THAT ONE when a gradient is. The
   Run button turns into Done in edit mode - pressing Add while editing would
   quietly stack a second gradient on top of the first, which is the bug this
   whole feature exists to avoid. */
let editTarget = null, editFadeTimer = null;
// When a tool's action started (0 = none running): the dialog must not close under
// it... for MODAL_BUSY_GRACE_MS. Tool actions wait on Premiere with no time limit
// (see jsx()), because Package can copy media for minutes; if Premiere drops the
// callback the action never answers, so after the grace period the way out works
// again. The action is NOT declared failed, and a result that arrives after the
// dialog closed is discarded (toolRunSeq).
const MODAL_BUSY_GRACE_MS = 20000;
let modalBusySince = 0, modalBusyTimer = null, toolRunSeq = 0;
let toolDone = false;         // the tool's action has succeeded in this dialog

/* The dialog's footer, decided in ONE place. Two labels only:
     "Cancel" - an action can still run, and none has succeeded yet;
     "Done"   - everything else: the action succeeded, there is nothing to run
                (nothing to remove, no sequence, a read error), or the tool
                applies its changes live (Colour, reel framing, editing a
                selected gradient or vignette).
   The action button shows only while it has something to do. */
function setFooter(canRun) {
  const can = !!canRun && !editTarget;
  $("modal-run").hidden = !can;
  $("modal-cancel").textContent = can && !toolDone ? "Cancel" : "Done";
}

// Watch the selection WHILE an editsSelection modal is open: deselect the gradient
// and the tool goes back to "Add gradient"; select one and it flips to editing.
// Javi: "if I unselect the gradient it allows me to add a new one? It stays as
// editing selected." Transitions only - re-running checkEditTarget every tick
// would snap the slider back under the pointer mid-drag.
// Both run from poll() at the bottom of the file.
async function syncModalSelection() {
  // Follow the selection while the Colour or reel modal is open, so picking a
  // different clip reloads ITS values rather than leaving the previous clip's on screen.
  const m = $("tool-modal");
  if (!m || m.hidden) return;
  if (curTool === "colour" && !colBusy) await syncColourSelection(false);
  else if (curTool === "reel" && !reelBusy) await syncReframe(false);
}
async function syncEditTarget() {
  const cfg = curTool ? TOOLS[curTool] : null;
  const modal = $("tool-modal");
  if (!cfg || !cfg.editsSelection || !modal || modal.hidden || modalBusySince) return;
  const res = await jsx("ochaSelectedFade()") || "none";
  if (TOOLS[curTool] !== cfg) return;                          // the dialog moved on meanwhile
  hostFailed("fade", res);
  const el = res.indexOf("|") > 0 ? res.split("|")[0] : null;
  const match = el === curTool;
  if (match && !editTarget) checkEditTarget(cfg);              // selected one mid-modal
  else if (!match && editTarget) {                             // deselected mid-modal
    editTarget = null;
    // Back to "add" mode at once - loadInfo() also restores the button, but it
    // awaits the host first, and edit mode must not linger while that happens.
    setEditMode(cfg, false);
    setCta($("modal-run"), ctaOf(cfg, 1));
    loadInfo();                                                // restores Ready + enable state
  }
}

/* Edit mode shows only what acts on the SELECTED clip, which is the slider.
   Position and Track describe a clip that does not exist yet, and an Add button
   would stack a second gradient on the first, so all three go and the one button
   left is the way out - the same footer the reel uses in framing mode. */
function setEditMode(cfg, on) {
  $("modal-editing").hidden = !on;
  $("grad-pos").hidden = on || cfg.settings !== "all";
  if (on) $("grad-mid").hidden = true; else setMidUI();
  $("modal-track-row").hidden = on || !cfg.places;
  $("modal-track-hint").hidden = on || !cfg.places;
  if (cfg.trackHint) $("modal-track-hint").textContent = cfg.trackHint;
  if (on) {                                    // leaving edit mode: loadInfo() decides
    setFooter(false);
    $("modal-info").hidden = true;             // "Ready - goes in at the playhead" is about adding
  }
}

async function checkEditTarget(cfg) {
  editTarget = null;
  const res = await jsx("ochaSelectedFade()") || "none";
  if (TOOLS[curTool] !== cfg) return;          // closed or switched while Premiere answered
  const [el, val] = res.indexOf("|") > 0 ? res.split("|") : [null, null];
  // nothing selected, a read error, or a vignette while in the gradient tool
  if (el !== curTool) { setEditMode(cfg, false); return; }
  editTarget = el;
  const label = el === "vignette" ? "vignette" : "readability gradient";
  const knob = el === "vignette" ? "Strength" : "Fade";
  $("modal-editing").innerHTML = `<strong>Editing the selected ${esc(label)}.</strong> ` +
    `${esc(knob)} changes apply to it straight away — nothing new is added.`;
  setEditMode(cfg, true);
  const n = parseInt(val, 10);
  if (!isNaN(n)) { $("grad-op").value = n; $("grad-op-n").value = n; }
}

// Live write while editing. Debounced, so dragging is one call at the end of the
// gesture rather than one per pixel.
["grad-op", "grad-op-n"].forEach((id) => {
  const e = $(id);
  if (!e) return;
  e.addEventListener("input", () => {
    if (!editTarget) return;                     // "add" mode: the value is just a setting
    const v = Math.max(0, Math.min(100, parseInt(e.value, 10) || 0));
    clearTimeout(editFadeTimer);
    editFadeTimer = setTimeout(async () => {
      const r = await jsx(`ochaSetFade(${v})`) || "";
      if (!editTarget || !r) return;             // closed / deselected meanwhile, or no answer in time
      if (r.indexOf("ERR|") === 0) modalInfo(hostErrText(r), true);
      else modalInfo(`${editTarget === "vignette" ? "Strength" : "Fade"} set to ${v}%.`, false);
    }, 150);
  });
});

function openTool(key) {
  const cfg = TOOLS[key];
  if (!cfg) return;
  // A tool (gradient, reel, package, clean, caption styles) is always a different
  // function from editing a selected element. If we were bound to a clip, drop it and
  // clear Premiere's selection so opening the tool is a clean start, not a lingering
  // edit binding behind the modal that the poll would keep reasserting.
  // Gradient and vignette can EDIT the selected clip, so their selection is
  // left alone. Every other tool starts clean.
  const keepsSelection = !!TOOLS[key] && !!TOOLS[key].editsSelection;
  if (boundClip && !keepsSelection) { jsx("ochaClearSelection()"); setBound(null, null); }
  curTool = key;
  editTarget = null;                 // a leftover edit state would hijack Run
  $("modal-title").textContent = cfg.title;
  $("modal-desc").innerHTML = cfg.explain;          // static explanation
  $("modal-desc").hidden = false;                   // the reel hides it in framing mode
  // per-tool settings: "all" = position + fade, "fade" = fade only (position fixed)
  $("modal-list").hidden = !cfg.list;              // tick-list tools fill this in loadInfo
  $("modal-settings").hidden = !cfg.settings;
  $("modal-colour").hidden = !cfg.colour;
  $("modal-reel").hidden = !cfg.reel;
  // Track: only for tools that place a clip (setEditMode below), and reset to
  // Automatic on every open so a choice made for one gradient cannot silently
  // ride into the next.
  if (cfg.places) $("modal-track").value = "";
  // The fade slider is shared, so each tool names it and sets its own default -
  // "Fade" for the gradient, "Strength" for the vignette.
  if (cfg.settings) {
    $("grad-op-lab").textContent = cfg.fadeLabel || "Fade";
    const d = cfg.fadeDefault == null ? 80 : cfg.fadeDefault;
    $("grad-op").value = d; $("grad-op-n").value = d;
  }
  // Reset the position to Bottom on every open. It's the common case (text and
  // captions both sit low), and a choice left over from last time is a quiet way
  // to end up with the scrim on the wrong edge.
  document.querySelectorAll("#grad-pos .seg__opt").forEach((b) =>
    b.classList.toggle("is-active", b.dataset.pos === "bottom"));
  document.querySelectorAll("#grad-mid-w .seg__opt").forEach((b) =>
    b.classList.toggle("is-active", b.dataset.half === "full"));
  // Add mode to start with (position, Middle row, Track); checkEditTarget below
  // switches to edit mode if the selected clip is this tool's own.
  setEditMode(cfg, false);
  modalInfo("Checking the project…", false);        // live status line
  $("modal-result").hidden = true;
  const run = $("modal-run");
  toolDone = false;
  setFooter(!cfg.noRun);                            // Colour applies itself: no footer action
  setCta(run, ctaOf(cfg, 0));
  run.disabled = true;
  run.classList.toggle("is-danger", !!cfg.danger);
  if ($("tool-modal").hidden) modalOpener = document.activeElement;   // where focus returns on close
  $("tool-modal").hidden = false;
  $("modal-box").focus();            // keyboard and screen readers start inside the dialog
  loadInfo();
  if (cfg.editsSelection) checkEditTarget(cfg);
  if (cfg.colour) {
    // Back to "Selected clips" on every open. Left on "Whole sequence" from last
    // time, the first slider drag regraded the whole timeline.
    document.querySelectorAll("#col-scope .seg__opt").forEach((b) =>
      b.classList.toggle("is-active", b.dataset.scope === "sel"));
    $("col-fix").hidden = true;      // shown by loadInfo only when the sequence needs fixing
    colClip = null; syncColourSelection(true);
  }
  if (cfg.reel) { reelClip = null; reelFraming = null; syncReframe(true); }
}
async function loadInfo() {
  const cfg = TOOLS[curTool];
  if (!hostReady) { await loadHost(); }
  if (!hostReady) { modalInfo("Premiere host not ready — restart Premiere with a project open.", true); setFooter(false); return; }
  // Tools with no read-only probe (gradient, caption styles): nothing to count.
  // `needsFmt` = puts a clip on a timeline, so it needs an OCHA-format sequence;
  // installing caption styles writes to Premiere itself and needs no project.
  if (!cfg.info) {
    const ok = !cfg.needsFmt || !!curFmt;
    modalInfo(ok ? (cfg.ready || "")
                 : "Open a sequence in one of the OCHA formats (9:16, 4:5, 1:1, 16:9) first.", !ok);
    setRun(cfg, 1, ok);
    return;
  }
  const res = await jsx(cfg.info) || "";
  // The dialog may have moved on to another tool while Premiere answered: a late
  // reply must not rewrite that tool's buttons and status line.
  if (TOOLS[curTool] !== cfg) return;
  const parts = res.split("|");
  const ok = parts[0] === "OK";
  // `infoLine` tools return OK|<count>: derive the status line and CTA from the
  // count itself (e.g. caption styles — installed / partly / not).
  if (cfg.infoLine) {
    const n = parseInt(parts[1], 10) || 0;
    modalInfo(ok ? cfg.infoLine(n) : (cfg.checkFail || "Couldn’t check Premiere’s Text Styles."), !ok);
    setRun(cfg, n, ok);
    return;
  }
  if (cfg.list) {
    const names = (parts[2] || "").split(US).filter(Boolean);
    // The wording is per-tool (`listLine`): Remove unused and Tidy tracks share
    // this list machinery but describe completely different things.
    modalInfo(ok ? cfg.listLine(names.length)
                 : hostErrText(res, "Couldn’t scan the project."), !ok);
    $("modal-list").hidden = !names.length;
    fillList(names);
    // An empty list leaves nothing to run. A full one: fillList's count has
    // already set the button (enabled while at least one row is ticked).
    if (!names.length) setRun(cfg, 0, false); else setFooter(true);
    return;
  }
  const status = ok ? (parts[1] || "") : hostErrText(res, "Couldn’t read the project.");
  const count = parts.length > 2 ? parseInt(parts[2], 10) : null;
  if (cfg.reel) {
    // "reel" | "crop" | "fill" — decides which half of the tool shows, and
    // whether the gradient option is even applicable (crop recipe only).
    reelSourceShape = parts[3] || null;
    reelTileState(reelSourceShape === "reel");
    reelShowMode(reelSourceShape === "reel");
    if (ok && reelSourceShape === "reel") {
      // Framing mode: the instruction line inside the block says what to do, so
      // the status line ("This is a reel... select a shot") would repeat it, and
      // there is nothing left to Run.
      $("modal-info").hidden = true;
      setFooter(false);                           // the only button left: a way out
      return;
    }
    setFooter(true);       // back in convert mode (the sequence changed under an open dialog)
  }
  modalInfo(status, !ok);
  if (!ok) { setRun(cfg, 0, false); return; }
  // The Colour tool's count means "the sequence still needs Rec. 709": it decides
  // whether the Sequence section (and its Fix button) shows.
  if (cfg.colour) {
    // Plain words, not the host's colour-space prose (Javi, 2026-12-11).
    setColourFixUI(count > 0, count > 0 ? "This sequence will export washed out." : (status || ""));
    // The Sequence section already states this above its own button; repeating it
    // in the status line printed the same sentence twice in one modal.
    modalInfo("", false);
    $("modal-info").hidden = true;
    return;
  }
  setRun(cfg, isNaN(count) ? 0 : (count == null ? 1 : count), cfg.countGated ? count > 0 : true);
}
// The footer's action button for `n` things: label, enabled state and footer
// together, so no branch can leave a visible button with a stale label.
function setRun(cfg, n, can) {
  const run = $("modal-run");
  setCta(run, ctaOf(cfg, n));
  run.disabled = !can;
  setFooter(can);
}
async function runToolAction() {
  const cfg = TOOLS[curTool];
  // EDIT MODE: the slider has already applied the change live, so Run just closes.
  // Running the action here would add a SECOND gradient on top of the one being
  // edited - exactly the mistake this mode exists to prevent.
  // (The button is hidden in edit mode; this is the guard behind it.)
  if (editTarget) { closeModal(); return; }
  if (!cfg || !cfg.action || modalBusySince) return;
  const run = $("modal-run"), cancel = $("modal-cancel");
  run.disabled = true; cancel.disabled = true;
  modalResult(cfg.working, "run");
  // `action` is either a host call string, or a function returning one (tools whose
  // call depends on the modal's own settings, e.g. the gradient's position/fade).
  // modalBusySince keeps the dialog open until the result is in: Esc, the X and
  // the scrim used to close it mid-run, and the result was then written to nobody.
  let res = "";
  const runId = ++toolRunSeq;
  modalBusySince = Date.now();
  clearTimeout(modalBusyTimer);
  // Every path that ends or lets go of this run clears the timer, so when it fires
  // the run is still the one in progress.
  modalBusyTimer = setTimeout(() => { cancel.disabled = false; }, MODAL_BUSY_GRACE_MS);
  try {
    res = (typeof cfg.action === "function" ? await cfg.action() : await jsx(cfg.action, 0)) || "";
  } catch (e) {
    res = "ERR|" + (e && e.message ? e.message : e);
  }
  // Closed while it ran (only possible after the grace period): this result
  // belongs to a dialog that is gone, or to another tool's by now.
  if (runId !== toolRunSeq) return;
  clearTimeout(modalBusyTimer);
  modalBusySince = 0;
  const ok = res.indexOf("OK|") === 0;
  try { Analytics.ping("tool:" + curTool + (ok ? "" : ":failed")); } catch (e) {}
  // `done` turns the host's kv reply (track=V2|set=…) into a sentence; without one
  // the reply is already prose (the counting tools), so just strip the status prefix.
  // Host text is plain text and the result line is HTML: escape whatever is not
  // built by a `done`. The warning match is NOT greedy (more fields can follow it).
  const warn = kvOf(res, "warn");
  let msg = ok && cfg.done ? cfg.done(res) : esc(hostErrText(res).replace(/^(OK|WARN)\|/, ""));
  if (ok && cfg.done && warn) msg += ` <em>${esc(warn)}</em>`;
  modalResult(msg || "No response from Premiere.", ok ? "ok" : "err");
  cancel.disabled = false;
  toolDone = ok;
  setFooter(true);        // success: "Done". Failure: "Cancel", and the action can run again
  if (ok && cfg.once) {
    // One-shot tools: grey the CTA rather than hide it, so it's obvious the action
    // ran rather than the button having vanished. Reopening the tool resets it.
    // Only show a greyed CTA when the tool gives it its own past-tense label.
    // Without one it read "Done" right next to the Cancel button, which also
    // becomes "Done" on success - two identical buttons.
    if (cfg.doneCta) { run.disabled = true; setCta(run, cfg.doneCta); }
    else { run.hidden = true; }
  } else if (ok) {
    refresh(); loadInfo();             // refresh format chip + re-read counts
  } else {
    run.disabled = false;
  }
}
/* Tick-list: every row starts TICKED — the tool's whole point is "remove these",
   and the user unticks what they want to keep. */
function fillList(names) {
  const box = $("modal-list-items");
  box.innerHTML = names.map((n, i) =>
    `<label class="modal-list__row"><input type="checkbox" data-i="${i}" checked /><span>${esc(n)}</span></label>`).join("");
  box.querySelectorAll("input").forEach((c) => c.addEventListener("change", listCount));
  listCount();
}
function listTicked() {
  return [...$("modal-list-items").querySelectorAll("input:checked")].map((c) => c.dataset.i);
}
// The LABELS of the ticked rows ("V2", "A5"...). listTicked() returns row INDEXES
// (what Remove unused's host call expects) - passing those to ochaRemoveTracks made
// it parse "0" as track-kind "0", skip every entry, and report success over a
// NO-OP. That was 2026-07-31's "shows the whole process but nothing gets removed".
function listTickedLabels() {
  return [...$("modal-list-items").querySelectorAll("input:checked")]
    .map((c) => (c.parentElement.querySelector("span") || {}).textContent || "");
}
function listCount() {
  const n = listTicked().length, all = $("modal-list-items").querySelectorAll("input").length;
  $("modal-list-count").textContent = `${n} of ${all} selected`;
  const run = $("modal-run");
  if (curTool && TOOLS[curTool] && TOOLS[curTool].list) {
    run.disabled = n === 0;
    setCta(run, TOOLS[curTool].cta(n));
  }
}
$("modal-list-all").addEventListener("click", () => {
  $("modal-list-items").querySelectorAll("input").forEach((c) => { c.checked = true; }); listCount();
});
$("modal-list-none").addEventListener("click", () => {
  $("modal-list-items").querySelectorAll("input").forEach((c) => { c.checked = false; }); listCount();
});

// The ONE way out of the dialog: the footer button, the X, the scrim and Esc.
function closeModal() {
  // A tool is mid-run: its result has to land first. Past the grace period the
  // run is let go instead (see MODAL_BUSY_GRACE_MS); bumping toolRunSeq makes
  // its late result a no-op.
  if (modalBusySince) {
    if (Date.now() - modalBusySince < MODAL_BUSY_GRACE_MS) return;
    toolRunSeq++; modalBusySince = 0; clearTimeout(modalBusyTimer);
    $("modal-run").disabled = false;
  }
  $("tool-modal").hidden = true;
  $("modal-cancel").disabled = false;
  curTool = null;
  editTarget = null;
  toolDone = false;
  // Focus goes back to the button that opened the dialog, when it is still there.
  if (modalOpener && document.contains(modalOpener)) { try { modalOpener.focus(); } catch (e) {} }
  modalOpener = null;
}
/* Keyboard: Tab stays inside the open dialog. Without this it walks into the
   panel behind the scrim, where nothing can be seen or clicked. */
let modalOpener = null;
function modalFocusables() {
  return [...$("modal-box").querySelectorAll("button, input, select, textarea, a[href], [tabindex]")]
    .filter((e) => !e.disabled && e.tabIndex >= 0 && e.offsetParent !== null);
}
document.addEventListener("keydown", (e) => {
  if (e.key !== "Tab" || $("tool-modal").hidden) return;
  const f = modalFocusables();
  if (!f.length) { e.preventDefault(); $("modal-box").focus(); return; }
  const first = f[0], last = f[f.length - 1], act = document.activeElement;
  const inside = $("modal-box").contains(act) && act !== $("modal-box");
  if (e.shiftKey && (!inside || act === first)) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && (!inside || act === last)) { e.preventDefault(); first.focus(); }
});
// Every button that opens a tool, on any tab: element id -> TOOLS key.
const TOOL_OPENERS = {
  "tool-reel": "reel", "tool-colour": "colour", "tool-gradient": "gradient",
  "tool-vignette": "vignette", "tool-tidytracks": "tidytracks", "tool-unused": "unused",
  "tool-tidy": "tidy", "tool-package": "package", "tool-webapp": "webapp",
  "text-grad-btn": "gradient",                                   // Branding > Text
  "cap-install": "capstyles", "cap-guides": "capguides", "cap-gradient": "gradient",
  "color-banner-fix": "colour",                                  // the washed-out warning
};
Object.keys(TOOL_OPENERS).forEach((id) => $(id).addEventListener("click", () => openTool(TOOL_OPENERS[id])));
// Look buttons preload the four sliders, so you can SEE what a look is and nudge
// it before applying. Numbers mirror OCHA_LOOKS in the host, which mirrors the web
// app's engine/look.py - one colour model across both products.
const OCHA_LOOK_VALUES = {
  none:    { b: 0, c: 0,  s: 0,    w: 0,   sh: 0,  hi: 0 },
  natural: { b: 4, c: 8,  s: 4,    w: 4,   sh: 6,  hi: 6 },
  warm:    { b: 4, c: 10, s: 10,   w: 26,  sh: 6,  hi: 8 },
  cool:    { b: 2, c: 10, s: 2,    w: -24, sh: 6,  hi: 8 },
  mono:    { b: 2, c: 14, s: -100, w: 0,   sh: 8,  hi: 10 },
};
const COL_IDS = ["col-b", "col-c", "col-w", "col-s", "col-sh", "col-hi"];
const colVal = (id) => parseInt(($(id) || {}).value, 10) || 0;

/* LIVE colour. Javi: "life updates when moving the sliders instead of clicking
   apply". Two speeds, because the two scopes cost very different amounts:

     Selected clips  -> `input`, debounced ~140ms. A handful of clips, so it can
                        follow the drag.
     Whole sequence  -> `change` only, i.e. ONE call when you let go. Rewriting
                        every clip on the timeline per pixel of drag would hammer
                        Premiere, and a slider that silently rewrites forty clips
                        while you move it is alarming rather than helpful.

   The first call on a clip is the slow one (Lumetri has to be attached and its
   parameters take a beat to appear); every call after that just sets values. */
let colTimer = null, colBusy = false, colPending = false;
let colClip = null;                      // whose values the sliders show: clip id (name if the start was unreadable)

/* Load the SELECTED clip's existing grade into the sliders.
   Javi: "can everything reset when a new clip is selected? and can the edited
   clips maintain the info of what was modified, so we can adjust later?" - one
   answer to both: read the clip's real Lumetri values back. A graded clip shows
   its own numbers (so you continue from where it is), an ungraded one shows
   zeros (so it reads as a reset).

   Only on a CLIP CHANGE, never every tick - repopulating mid-drag would fight
   the pointer, the same trap the fade slider hit. */
function setColSliders(v) {
  const map = { "col-b": v[0], "col-c": v[1], "col-s": v[2], "col-w": v[3], "col-sh": v[4], "col-hi": v[5] };
  COL_IDS.forEach((id) => {
    if ($(id)) $(id).value = map[id];
    if ($(id + "-n")) $(id + "-n").value = map[id];
  });
  // the look row no longer describes what is on screen
  document.querySelectorAll("#col-look .seg__opt").forEach((o) =>
    o.classList.toggle("is-active", o.dataset.look === "none"));
}

/* "Selected clips" with nothing selected: the sliders would act on nothing, so
   they are replaced by one instruction line. "Whole sequence" always shows them.
   (`hidden` works on any element in this panel: styles.css has ONE global
   `[hidden] { display: none !important }`, so no gate needs a special wrapper.) */
let colHasClip = false;
function colGate() {
  const all = colScope() === "all";
  const show = all || colHasClip;
  if ($("col-pick")) $("col-pick").hidden = show;
  if ($("col-controls")) $("col-controls").hidden = !show;
  if ($("col-clip")) $("col-clip").hidden = all;     // names the target; moot for "all"
  if ($("col-live")) $("col-live").hidden = !all;    // only "all" behaves differently
}
async function syncColourSelection(force) {
  const raw = await jsx("ochaReadColour()") || "none";
  if (curTool !== "colour") return;              // closed or switched while Premiere answered
  hostFailed("colour", raw);                     // a read error counts as nothing selected
  const { body: res, id } = splitId(raw);        // OK|<name>|b|c|s|w|sh|hi|id=<clip id>
  const banner = $("col-clip");
  if (res.indexOf("OK|") !== 0) {
    if (colClip !== null || force) { colClip = null; setColSliders([0, 0, 0, 0, 0, 0]); }
    if (banner) { banner.textContent = ""; banner.classList.remove("is-on"); }
    colHasClip = false; colGate();
    return;
  }
  const p = res.split("|");
  const name = p[1];
  if (banner) { banner.textContent = name; banner.classList.add("is-on"); }
  colHasClip = true; colGate();
  // Keyed on the id, not the name: every piece of a razored shot shares a name,
  // so by name the first piece's grade stayed on screen for the second.
  const key = id || name;
  if (key === colClip && !force) return;           // same clip: leave the sliders alone
  colClip = key;
  setColSliders([p[2], p[3], p[4], p[5], p[6], p[7]].map((n) => parseInt(n, 10) || 0));
}

/* ---------------- reframing a cropped reel shot ----------------
   Same interaction as Colour above, deliberately: select a clip, a banner names
   it, the sliders drive it live, and each clip keeps its own value. One thing to
   learn, not two.

   HOLD is a static crop position. PAN keyframes the same property from one
   position to another across the clip, for a deliberate move. Both are per clip:
   the user razors where the framing needs to change, because the timeline razor
   is visible and native, and a second in/out mechanism inside the panel would be
   an invisible one. */
let reelClip = null, reelMode = "hold", reelBusy = false, reelTimer = null;
// Zoom is sent to the host ONLY after the user moved the Zoom control on this
// shot. Sent on every write, a shot whose Scale is keyframed refused even a
// plain sideways move. reelZoomHome = what the host said the zoom is.
let reelZoomTouched = false, reelZoomHome = 100;
const REEL_ZOOM_MIN = 1;                    // the host needs zoom > 0; the inputs' min matches
let reelSourceShape = null;                 // "crop" | "fill" | "reel" — from ochaReelInfo

/* The tile does DIFFERENT work depending on the open sequence, so it should not
   keep claiming it will convert something that is already converted. */
function reelTileState(isReel) {
  const tile = $("tool-reel");
  if (!tile) return;
  const label = tile.querySelector(".tool-tile-name");
  if (label) label.textContent = isReel ? "Adapt clips to frame" : "Turn into a reel";
  tile.classList.toggle("tool-tile--on", !!isReel);
  tile.title = isReel
    ? "This sequence is already a reel. Reframe each clip: razor it, click it, then slide it left or right, or zoom in."
    : "Turn the active square, 4:5 or landscape sequence into a 9:16 reel.";
}

function setReelSliders(a, b, z) {
  const put = (id, v) => { if ($(id)) $(id).value = v; if ($(id + "-n")) $(id + "-n").value = v; };
  put("reel-a", a); put("reel-b", b);
  if (z != null) put("reel-z", z);
}
/* The tool has two jobs and only ever does one at a time: convert a sequence, or
   reframe the shots of one already converted. `framing` picks which half shows. */
let reelFraming = null;                     // last mode shown; null until first read
function reelShowMode(framing) {
  // The selection poll can see the active sequence change under an open dialog
  // (reel <-> not a reel). Title and block follow here; the Run button and status
  // line belong to loadInfo(), so re-read them when the mode flips.
  const flipped = reelFraming !== null && reelFraming !== !!framing;
  reelFraming = !!framing;
  if (flipped && curTool === "reel") loadInfo();
  if ($("reel-frame")) $("reel-frame").hidden = !framing;
  // Same name as the tile, so the dialog says the job it is doing now.
  if (curTool === "reel") {
    $("modal-title").textContent = framing ? "Adapt clips to frame" : TOOLS.reel.title;
    $("modal-desc").hidden = !!framing;
  }
  if ($("reel-opts")) $("reel-opts").hidden = !!framing || reelSourceShape !== "crop";
}
/* Until a shot is selected the framing controls act on nothing, so they are
   replaced by one instruction line. */
function reelGate(hasClip) {
  if ($("reel-pick")) $("reel-pick").hidden = !!hasClip;
  if ($("reel-controls")) $("reel-controls").hidden = !hasClip;
}
function setReelMode(mode) {
  reelMode = mode === "pan" ? "pan" : "hold";
  document.querySelectorAll("#reel-mode .seg__opt").forEach((o) =>
    o.classList.toggle("is-active", o.dataset.mode === reelMode));
  if ($("reel-b-wrap")) $("reel-b-wrap").hidden = reelMode !== "pan";
  if ($("reel-a-lab")) $("reel-a-lab").textContent = reelMode === "pan" ? "Starts at" : "Position";
}

/* Follow the selection while the modal is open. `force` reloads the sliders even
   for the same clip (on open, and after a reset). */
async function syncReframe(force) {
  const res = await jsx("ochaReframeInfo()") || "none";
  if (curTool !== "reel") return;                // closed or switched while Premiere answered
  const failed = hostFailed("reframe", res);
  const banner = $("reel-clip");
  const say = (txt, on) => { if (banner) { banner.textContent = txt; banner.classList.toggle("is-on", !!on); } };
  if (res.indexOf("OK|") !== 0) {
    // "notreel" means the tool is in CONVERT mode: show the pre-conversion
    // options instead of framing controls for a reel that does not exist yet.
    // A read ERROR says nothing about the sequence, so the mode stays as it is.
    if (!failed) reelShowMode(res.indexOf("notreel") !== 0);
    if (reelClip !== null || force) { reelClip = null; setReelSliders(0, 0); setReelMode("hold"); }
    reelGate(false);                     // instruction line instead of dead controls
    say("", false);
    return;
  }
  const p = res.split("|");
  const name = p[1], id = p[6] || name;
  reelShowMode(true);
  reelGate(true);
  say(name, true);
  // Keyed on the clip id (p[6]), not the name: razoring a shot - which is the
  // workflow this tool tells you to use - gives every piece the same clip.name,
  // so keying on the name left piece 1's numbers on screen while piece 2 was
  // selected, and the next click wrote them onto piece 2.
  if (id === reelClip && !force) return;           // same clip: don't yank the slider mid-drag
  reelClip = id;
  reelZoomTouched = false;
  const z = parseInt(p[7], 10);
  reelZoomHome = isNaN(z) || z < REEL_ZOOM_MIN ? 100 : z;
  setReelMode(p[2]);
  setReelSliders(parseInt(p[3], 10) || 0, parseInt(p[4], 10) || 0, reelZoomHome);
}

/* Debounced so dragging doesn't queue one ExtendScript round trip per pixel;
   `now` skips the wait for a click (mode switch, reset). */
function scheduleReframe(now) {
  clearTimeout(reelTimer);
  const go = async () => {
    if (!reelClip) return;
    reelBusy = true;
    const a = colVal("reel-a");
    const b = reelMode === "pan" ? colVal("reel-b") : a;
    // isNaN, not "|| 100": 0 is falsy, and a zoom dragged to the bottom jumped
    // the shot to fit-the-frame while the slider read 0.
    let z = parseInt(($("reel-z") || {}).value, 10);
    if (isNaN(z)) z = reelZoomHome;
    if (z < REEL_ZOOM_MIN) z = REEL_ZOOM_MIN;
    const zArg = reelZoomTouched ? String(z) : "";     // empty = leave Scale alone
    // 5th argument = the clip these numbers belong to. The host checks it against
    // the selection, so a write that lands after the user clicked another shot is
    // refused instead of reframing the wrong one.
    const r = await jsx(`ochaSetReframe(${lit(reelMode)},${lit(String(a))},${lit(String(b))},${lit(zArg)},${lit(reelClip)})`) || "";
    reelBusy = false;
    if (String(r).indexOf("ERR|") === 0 && curTool === "reel") {
      modalInfo(hostErrText(r), true);
      // Zoom refused (Scale is keyframed): put the control back where the clip
      // really is, so the next sideways move is not refused for the same reason.
      if (r.indexOf("ERR|keyed|Zoom") === 0) { reelZoomTouched = false; setReelSliders(a, b, reelZoomHome); }
    }
  };
  if (now) go(); else reelTimer = setTimeout(go, 140);
}

["reel-a", "reel-b", "reel-z"].forEach((id) => {
  const s = $(id), n = $(id + "-n");
  const isZoom = id === "reel-z";
  const touch = () => { if (isZoom) reelZoomTouched = true; };
  if (s) s.addEventListener("input", () => { touch(); if (n) n.value = s.value; scheduleReframe(false); });
  // slider first (it clamps), then the box takes the clamped value back
  if (n) n.addEventListener("change", () => { touch(); if (s) { s.value = n.value; n.value = s.value; } scheduleReframe(true); });
  const r = $(id + "-r");
  const home = isZoom ? 100 : 0;               // zoom's "home" is fit-the-frame
  if (r) r.addEventListener("click", () => { touch(); if (s) s.value = home; if (n) n.value = home; scheduleReframe(true); });
});
document.querySelectorAll("#reel-mode .seg__opt").forEach((b) =>
  b.addEventListener("click", () => { setReelMode(b.dataset.mode); scheduleReframe(true); }));

// Reset: per slider and all at once. Both apply immediately - a reset you have to
// confirm is not a reset. "All at zero" means the clip goes back to ungraded.
function resetColour(ids) {
  ids.forEach((id) => {
    if ($(id)) $(id).value = 0;
    if ($(id + "-n")) $(id + "-n").value = 0;
  });
  if (ids.length > 1) {
    document.querySelectorAll("#col-look .seg__opt").forEach((o) =>
      o.classList.toggle("is-active", o.dataset.look === "none"));
  }
  scheduleColour(true);
}
COL_IDS.forEach((id) => {
  const r = $(id + "-r");
  if (r) r.addEventListener("click", () => resetColour([id]));
});
if ($("col-reset-all")) $("col-reset-all").addEventListener("click", () => resetColour(COL_IDS));

// The sequence fix: its own button, its own section, at the bottom.
// The section shows only when there is something to fix, or (`keep`) to confirm
// a fix just made: on a correct sequence it only repeated "nothing to fix"
// above a button that could not be pressed.
function setColourFixUI(needs, why, keep) {
  const b = $("col-fix-btn"), w = $("col-fix-why");
  $("col-fix").hidden = !needs && !keep;
  if (w) w.textContent = why || "";
  if (!b) return;
  b.disabled = !needs;
  b.textContent = "Fix sequence";
}
if ($("col-fix-btn")) {
  $("col-fix-btn").addEventListener("click", async () => {
    const b = $("col-fix-btn");
    b.disabled = true; b.textContent = "Setting\u2026";
    const r = await jsx("ochaFixColor()", JSX_LONG_MS) || "";
    if (r.indexOf("OK|") === 0) {
      setColourFixUI(false, "Fixed. Scrub the timeline \u2014 the washed-out look should be gone.", true);
      const drift = (String(r).match(/drift=(.*)$/) || [])[1];
      if (drift) modalInfo("Note \u2014 other sequence settings also moved: " + drift, true);
    } else {
      setColourFixUI(true, hostErrText(r, "Could not change the sequence."));
    }
  });
}
function colScope() {
  const el = document.querySelector("#col-scope .seg__opt.is-active");
  return (el && el.dataset.scope) || "sel";
}
async function applyColourLive() {
  if (colBusy) { colPending = true; return; }      // never stack calls into Premiere
  colBusy = true;
  try {
    const r = await jsx(`ochaApplyColour(${colVal("col-b")},${colVal("col-c")},` +
      `${colVal("col-s")},${colVal("col-w")},${colVal("col-sh")},${colVal("col-hi")},` +
      `${lit(colScope())})`, JSX_LONG_MS) || "";    // a whole-sequence grade touches every clip
    if (curTool !== "colour") return;            // closed while Premiere worked: nothing to tell
    if (!r) return;                              // no answer in time: nothing true to say
    if (r.indexOf("ERR|") === 0) modalInfo(hostErrText(r), true);
    else {
      const n = String(r).split("|")[1];
      // keyed=<n>: clips where a keyframed control was left alone. Without this
      // the line said "Applied" while the picture did not change. skipped=<n>:
      // graphics left out of a whole-sequence grade.
      const keyed = parseInt(kvOf(r, "keyed"), 10) || 0;
      const skipped = parseInt(kvOf(r, "skipped"), 10) || 0;
      let said = `Applied to ${n} clip${n === "1" ? "" : "s"}.`;
      if (keyed) said += " Keyframed controls were left alone.";
      if (skipped) said += " Graphics were left out.";
      modalInfo(said, !!keyed);
    }
  } finally {
    colBusy = false;
    if (colPending) { colPending = false; applyColourLive(); }   // run the last value
  }
}
function scheduleColour(immediate) {
  clearTimeout(colTimer);
  if (immediate) return applyColourLive();
  colTimer = setTimeout(applyColourLive, 140);
}
document.querySelectorAll("#col-look .seg__opt").forEach((b) => {
  b.addEventListener("click", () => {
    document.querySelectorAll("#col-look .seg__opt").forEach((o) => o.classList.toggle("is-active", o === b));
    const v = OCHA_LOOK_VALUES[b.dataset.look] || OCHA_LOOK_VALUES.none;
    const set = { "col-b": v.b, "col-c": v.c, "col-w": v.w, "col-s": v.s, "col-sh": v.sh, "col-hi": v.hi };
    COL_IDS.forEach((id) => {
      if ($(id)) $(id).value = set[id];
      if ($(id + "-n")) $(id + "-n").value = set[id];
    });
    scheduleColour(true);                       // a look is one decision - apply at once
  });
});
document.querySelectorAll("#col-scope .seg__opt").forEach((b) => {
  b.addEventListener("click", () => {
    document.querySelectorAll("#col-scope .seg__opt").forEach((o) => o.classList.toggle("is-active", o === b));
    colGate();
  });
});
COL_IDS.forEach((id) => {
  linkPair(id, id + "-n");
  const sl = $(id), nu = $(id + "-n");
  // input = during the drag (selected clips only); change = on release (both).
  if (sl) {
    sl.addEventListener("input", () => { if (colScope() !== "all") scheduleColour(false); });
    sl.addEventListener("change", () => scheduleColour(true));
  }
  if (nu) nu.addEventListener("change", () => scheduleColour(true));
});

$("modal-run").addEventListener("click", runToolAction);
$("modal-cancel").addEventListener("click", closeModal);
$("modal-x").addEventListener("click", closeModal);
$("modal-scrim").addEventListener("click", closeModal);
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("tool-modal").hidden) closeModal(); });

// external links (mailto, http) — CEP won't follow a plain <a href>; open in the
// user's default browser / mail client via the CEP util (fallback to window.open)
document.querySelectorAll(".ext-link").forEach((a) => {
  a.addEventListener("click", (e) => {
    e.preventDefault();
    const url = a.dataset.url;
    if (!url) return;
    if (url.indexOf("crisisrelief") !== -1) { try { Analytics.ping("donate:click"); } catch (er) {} }
    if (url.indexOf("quickvid_BDU") !== -1) { try { Analytics.ping("webapp:open"); } catch (er) {} }
    openExternal(url);
  });
});

/* ---------- kebab menu (About / Appearance / What's new / donate) ----------
   Same pattern as the DataViz plugin: a header button toggles an absolutely-positioned
   dropdown; a document click (outside) or Escape closes it. The appearance (light/dark)
   toggle lives inside the menu now, not as a standalone header button. */
const menuBtn = $("menu-btn"), menuDropdown = $("menu-dropdown");
function closeMenu() {
  menuDropdown.classList.remove("visible");
  menuBtn.classList.remove("active");
  menuBtn.setAttribute("aria-expanded", "false");
}
if (menuBtn && menuDropdown) {
  menuBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = menuDropdown.classList.toggle("visible");
    menuBtn.classList.toggle("active", open);
    menuBtn.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) updateMenuStatus();     // refresh the update line + diagnostics on open
  });
  // click anywhere outside the menu (and not on the button) closes it
  document.addEventListener("click", (e) => {
    if (menuDropdown.classList.contains("visible") &&
        !menuDropdown.contains(e.target) && !menuBtn.contains(e.target)) closeMenu();
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && menuDropdown.classList.contains("visible")) closeMenu(); });
}

// appearance toggle (inside the menu) — same persisted light/dark as before
$("btn-theme-toggle").addEventListener("click", () => {
  const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
  applyTheme(next);
  try { localStorage.setItem(THEME_KEY, next); } catch (e) {}
});

// About shows the running version
{ const mv = $("menu-version"); if (mv) mv.textContent = "v" + PANEL_VERSION; }

// "What's new" — the notes for the version we're actually running, read from the
// LOCAL version.json (the same `notes` field we fill each release). Best-effort:
// if the file can't be read the section just stays hidden.
function loadWhatsNew() {
  const wrap = $("menu-whatsnew-wrap"), body = $("menu-whatsnew"), tag = $("menu-whatsnew-ver");
  if (!wrap || !body || !EXT_ROOT) return;
  let xhr; try { xhr = new XMLHttpRequest(); } catch (e) { return; }
  // file:/// + path-with-leading-slash-stripped works for both: Mac "/Users/…" ->
  // "file:///Users/…", Windows "C:/Users/…" -> "file:///C:/Users/…".
  try { xhr.open("GET", encodeURI("file:///" + EXT_ROOT.replace(/^\//, "") + "/version.json") + "?t=" + Date.now(), true); }
  catch (e) { return; }
  xhr.onreadystatechange = () => {
    if (xhr.readyState !== 4) return;
    let info; try { info = JSON.parse(xhr.responseText); } catch (e) { return; }
    if (!info || !info.notes) return;
    body.textContent = info.notes;
    if (tag && info.version) tag.textContent = "v" + info.version;
    wrap.hidden = false;
  };
  try { xhr.send(); } catch (e) { /* best-effort */ }
}
loadWhatsNew();

// Menu footer: update status ("You have the latest version" / "vX available") plus
// a click-to-reveal diagnostics readout — which updater gate is failing (node,
// helper, symlink, writability) without attaching a debugger. DataViz pattern; it
// is what made the Windows update debugging possible there.
function updateMenuStatus() {
  const el = $("menu-update-status");
  if (el) {
    if (!latestInfo) el.textContent = "Couldn’t check for updates";
    else if (cmpVer(PANEL_VERSION, latestInfo.version) >= 0) el.innerHTML = "✓ You have the latest version";
    else el.innerHTML = "New version <strong>v" + esc(latestInfo.version) + "</strong> available — see the banner";
  }
  const d = $("menu-diag");
  if (d) {
    let diag;
    try { diag = AutoUpdater.diagnose(EXT_ROOT); } catch (e) { diag = { error: String(e && e.message || e) }; }
    d.textContent = "panel: v" + PANEL_VERSION + "\n" +
      Object.keys(diag).map((k) => k + ": " + diag[k]).join("\n");
  }
}
{ const s = $("menu-update-status");
  if (s) s.addEventListener("click", () => { const d = $("menu-diag"); if (d) d.hidden = !d.hidden; }); }


/* ---------- Update check (GitHub-hosted version.json; notify + manual download) ----------
   Mirrors the DataViz plugin's version check but channelled via GitHub (same repo
   the web app self-updates from) instead of Dropbox — no tokens, versioned, free.
   MVP = notify-only: shows a banner linking to the download/instructions. Full
   silent .zxp auto-extract (DataViz phase 2) needs a signed .zxp + --enable-nodejs. */
const UPDATE_URL = "https://raw.githubusercontent.com/UN-OCHA/quickvid_BDU/main/premiere/cep/version.json";
const UPD_DISMISS_KEY = "qv-update-dismissed";
// The banner is shared by the new-version prompt and the post-update "Updated ✓" /
// error / staged notes. Track which version (if any) is being OFFERED, so the single
// dismiss handler records "don't nag me about this one" only for the new-version case.
let offeredVersion = null;
let latestInfo = null;      // last successfully fetched version.json (menu status line)
function cmpVer(a, b) {                         // -1 a<b, 0 equal, 1 a>b
  const pa = String(a).split("."), pb = String(b).split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const na = parseInt(pa[i], 10) || 0, nb = parseInt(pb[i], 10) || 0;
    if (na !== nb) return na < nb ? -1 : 1;
  }
  return 0;
}
function checkForUpdate() {
  // XHR (not fetch) — CEP's CEF allows cross-origin XHR; matches DataViz.
  let xhr;
  try { xhr = new XMLHttpRequest(); } catch (e) { return; }
  xhr.open("GET", UPDATE_URL + "?t=" + Date.now(), true);
  xhr.timeout = 6000;
  xhr.onreadystatechange = () => {
    if (xhr.readyState !== 4) return;
    if (xhr.status < 200 || xhr.status >= 300) return;         // offline / blocked → silent
    let info;
    try { info = JSON.parse(xhr.responseText); } catch (e) { return; }
    if (!info || !info.version) return;
    latestInfo = info;               // menu status line reads this ("latest" / "vX available")
    if (cmpVer(PANEL_VERSION, info.version) >= 0) return;      // already current or newer
    try { if (localStorage.getItem(UPD_DISMISS_KEY) === info.version) return; } catch (e) {}  // dismissed this one
    showUpdateBanner(info);
  };
  try { xhr.send(); } catch (e) { /* silent */ }
}
function bannerMsg(html) { const m = $("update-msg"); if (m) m.innerHTML = html; }

function showUpdateBanner(info) {
  const bar = $("update-banner");
  if (!bar) return;
  const url = info.downloadUrl || "https://github.com/UN-OCHA/quickvid_BDU";
  const btn = $("update-now");
  // Full gate, not just "node exists": helper present + not a symlinked dev
  // install + the folder actually writable (Program Files installs are read-only
  // for non-admins). When any gate fails we show the manual link, never a fake
  // "Update now" that pretends to work. (DataViz isAvailable(), ported.)
  const canInstall = AutoUpdater.isAvailable(EXT_ROOT) && info.packageUrl;

  bannerMsg("New version <strong>v" + esc(info.version) + "</strong>");
  if (canInstall) {
    // One click: download, then the helper installs it once Premiere quits.
    btn.hidden = false;
    // Always re-enable on render. The handler disables the button while working and
    // the success path leaves it that way (it hides it instead), so a later re-render
    // would otherwise show a permanently dead button.
    btn.disabled = false;
    btn.textContent = "Update now";
    btn.onclick = () => {
      btn.disabled = true;
      bannerMsg("Downloading v" + esc(info.version) + "\u2026");
      Analytics.ping("update:start");
      AutoUpdater.download(info.packageUrl, info.version, EXT_ROOT, {
        onProgress: (pct) => bannerMsg("Downloading v" + esc(info.version) + " \u2014 " + pct + "%"),
        onError: (msg) => {
          btn.disabled = false;
          bannerMsg("Update failed: " + esc(msg) + ". ");
          linkOut(url, "Download it manually");
          Analytics.ping("update:failed");
        },
        onDone: () => {
          const res = AutoUpdater.apply(info.version);
          if (!res.ok) {
            btn.disabled = false;
            bannerMsg("Couldn’t start the installer: " + esc(res.error) + ". ");
            linkOut(url, "Download it manually");
            Analytics.ping("update:failed");
            return;
          }
          btn.hidden = true;
          bannerMsg("v" + esc(info.version) + " is ready \u2014 <strong>quit Premiere</strong> to finish installing.");
          Analytics.ping("update:staged");
        },
      });
    };
  } else {
    // No Node (old manifest) or no package published: the original notify-only path.
    btn.hidden = true;
    bannerMsg("New version <strong>v" + esc(info.version) + "</strong> \u2014 ");
    linkOut(url, "how to update");        // no installer: the original notify-only path
  }

  offeredVersion = info.version;   // dismissing THIS one records it — see the init handler
  bar.hidden = false;
}

// Append a clickable link that opens in the real browser, not inside the panel.
function linkOut(url, label) {
  const m = $("update-msg");
  if (!m) return;
  const a = document.createElement("u");
  a.className = "update-link-out";
  a.textContent = label;
  a.onclick = () => openExternal(url);
  m.appendChild(a);
}

/* What happened while the panel was closed? An update installs after Premiere
   quits, so the result can only be reported on the next launch. */
function reportUpdateResult() {
  if (!AutoUpdater.available()) return;
  const st = AutoUpdater.checkMarkers(EXT_ROOT);
  const bar = $("update-banner");
  offeredVersion = null;           // a result note, not a nag — dismissing it just hides
  if (st.kind === "applied") {
    $("update-now").hidden = true;
    // TRUST BUT VERIFY: the marker only proves the helper RAN. If it claims a
    // version NEWER than the code now executing, the extraction didn't actually
    // land (the exact failure we shipped once: helper "succeeded", files never
    // changed). Say so instead of celebrating a phantom update.
    if (st.version && cmpVer(PANEL_VERSION, st.version) < 0) {
      bannerMsg("The update to <strong>v" + esc(st.version) + "</strong> didn’t take \u2014 still running v" + PANEL_VERSION + ". See \u22ee menu for diagnostics.");
      Analytics.ping("update:phantom");
    } else {
      bannerMsg("Updated to <strong>v" + esc(st.version || PANEL_VERSION) + "</strong> \u2713");
      Analytics.ping("update:applied");
    }
    bar.hidden = false;
  } else if (st.kind === "error") {
    $("update-now").hidden = true;
    bannerMsg("The last update didn’t install: " + esc(st.message));
    bar.hidden = false;
  } else if (st.kind === "staged") {
    $("update-now").hidden = true;
    // Re-arm: the helper spawned last session is gone (it dies with its 30-min
    // wait, or never ran). Without a fresh spawn, "quit Premiere to finish" would
    // be a promise nobody keeps \u2014 the DataViz "pending" lesson.
    const re = AutoUpdater.apply(st.version);
    if (re.ok) bannerMsg("v" + esc(st.version) + " is downloaded \u2014 <strong>quit Premiere</strong> to finish installing.");
    else bannerMsg("Update couldn’t restart: " + esc(re.error));
    bar.hidden = false;
  }
}

loadHost().then(refresh);
// Caption position guides: SILENT auto-install, once per panel version.
// Premiere only reads Installed Guides.guides at LAUNCH (measured — and live
// guide creation isn't scriptable at all, see docs/decisions.md 2026-07-23),
// so installing during THIS session makes the templates appear by the user's
// NEXT session with no manual step. Runs on every version bump so updated
// band values ship too (the host install is idempotent + backed up). The
// Captions tile stays for status, reinstall and the how-to. Failures stay
// silent here — the tile's own status line reports the real state.
const GUIDES_AUTO_KEY = "ocha-guides-installed";
loadHost().then(() => {
  try {
    if (!hostReady || localStorage.getItem(GUIDES_AUTO_KEY) === PANEL_VERSION) return;
    jsx("ochaInstallCaptionGuides()", 0).then((res) => {
      if ((res || "").indexOf("OK|") === 0) {
        try { localStorage.setItem(GUIDES_AUTO_KEY, PANEL_VERSION); } catch (e1) {}
        try { Analytics.ping("capguides:auto"); } catch (e2) {}
      }
    });
  } catch (e) { /* never let auto-install break panel boot */ }
});
// anonymous usage pings (version / event / time zone) — see js/analytics.js.
// Never sends typed text, project names or paths.
try { Analytics.init(PANEL_VERSION); } catch (e) { /* analytics must never break the panel */ }
// ONE dismiss (×) handler for the update banner, whatever state it's in. It used to
// be wired only inside showUpdateBanner, so the post-update "Updated ✓" / error /
// staged notes had a dead × and couldn't be closed.
$("update-dismiss").addEventListener("click", () => {
  if (offeredVersion) { try { localStorage.setItem(UPD_DISMISS_KEY, offeredVersion); } catch (e) {} }
  $("update-banner").hidden = true;
});
reportUpdateResult();           // did an update land while we were away?
checkForUpdate();               // once on load; a new release surfaces on next panel open
/* ONE way to poll Premiere. A tick never starts while the previous one is still
   waiting on the host: ExtendScript runs calls one at a time, so when Premiere is
   busy (a render, a save, an import) overlapping ticks only pile up behind each
   other and all land at once afterwards. An error in a tick goes to the status
   line like any other panel error, and the next tick still runs. */
function poll(fn, ms) {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await fn(); }
    catch (e) { window.onerror(String(e && e.message ? e.message : e), fn.name, 0); }
    finally { busy = false; }
  }, ms);
}
poll(refresh, 2500);            // format chip, colour warning, track list
poll(syncAdjust, 900);          // bind the Position sliders to a selected OCHA clip
poll(syncText, 900);            // bind the text fields to a selected OCHA clip
poll(syncModalSelection, 900);  // Colour / reel dialog follows the selected clip
poll(syncEditTarget, 900);      // gradient / vignette dialog: add <-> edit the selected one
