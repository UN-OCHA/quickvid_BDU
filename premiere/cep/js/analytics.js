/* OCHA QuickVid (Premiere panel) — anonymous usage pings.
 *
 * Same shape as the DataViz plugin's client/analytics.js, pointed at QuickVid's
 * OWN Apps Script deployment so it can never inflate the DataViz figures (that
 * endpoint appends to one flat log its dashboard counts wholesale).
 *
 * WHAT IS SENT, and nothing else (three fields, to ENDPOINT only):
 *   v   = panel version          e.g. "2026.0.56"
 *   e   = event name             e.g. "open:mac", "add:lt", "tool:reel"
 *   loc = coarse location        e.g. "Europe/Zurich" — the computer's TIME ZONE,
 *         read locally. The same field and value the web app sends
 *         (browser/analytics.js), so both land in the same sheet column.
 * NEVER send project names, typed text, file paths or sequence names — the point
 * is "which features get used, on what platform", not who did what.
 *
 * NO THIRD PARTY, EVER. Until 2026.0.56 `loc` was a city and country looked up
 * from the user's IP address at ip-api.com, over plain http: every panel start
 * told an outside service the colleague's IP. Do not bring a geo lookup back —
 * the time zone gives the region and identifies nobody.
 *
 * Fire-and-forget: every call is wrapped, a failure is silent, and nothing here
 * may ever block or break the panel.
 *
 * SETUP: paste the /exec URL of your deployment into ENDPOINT below.
 * While it is empty this file is a NO-OP — no request leaves the machine.
 * Steps: docs/ANALYTICS_SETUP.md
 */
var Analytics = (function () {
  "use strict";

  // QuickVid's OWN deployment (sheet: "OCHA QuickVid Plugin Analytics") — deliberately
  // not the DataViz endpoint, whose dashboard counts every row in its log.
  var ENDPOINT = "https://script.google.com/macros/s/AKfycbwxIHRGOb5rLeXbL2RtHDNFMPRRNrBg8VvEnHp-mru8u4lTkiRfrmb8ItSN_aTrUQ_2-g/exec";

  var _version = "";
  var _platform = "other";

  function detectPlatform() {
    try {
      var p = (navigator.platform || "").toLowerCase();
      if (p.indexOf("win") >= 0) return "win";
      if (p.indexOf("mac") >= 0) return "mac";
      if (p.indexOf("linux") >= 0) return "linux";
    } catch (e) {}
    return "other";
  }

  // The time zone name, e.g. "Europe/Zurich". Read from the computer: no request.
  function where() {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "unknown"; }
    catch (e) { return "unknown"; }
  }

  function init(appVersion) {
    if (!ENDPOINT) return;                       // not configured — stay silent
    _version = appVersion || "";
    _platform = detectPlatform();
    ping("open:" + _platform);
  }

  function ping(event) {
    if (!ENDPOINT) return;
    try {
      var xhr = new XMLHttpRequest();
      xhr.open("GET", ENDPOINT +
        "?v=" + encodeURIComponent(_version) +
        "&e=" + encodeURIComponent(event || "open") +
        "&loc=" + encodeURIComponent(where()), true);
      xhr.timeout = 5000;
      xhr.onerror = function () {};
      xhr.send();
    } catch (e) { /* silent */ }
  }

  return { init: init, ping: ping };
})();
