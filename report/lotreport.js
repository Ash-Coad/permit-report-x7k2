/* Lotline subdivision feasibility report (Sourcing › report). Built entirely in the browser from Durham's own GIS
   (Ash chose instant in-browser reports, Dec 3 2026). Needs vendor/jsts.min.js + report/lotscreen.js loaded first.

   PURPOSE: subdivision feasibility only (Ash, Dec 3 2026: "not a lot data viewer"). Every row on the page must help
   decide whether, and how, the lot can be split. Rows that cannot be determined are left out, never shown as unknown.

   ACCURACY RULES (from the 115 St Paul St sample, rounds 1 and 2):
   * Every measurement is made in NC State Plane feet (EPSG:2264) on the county's own parcel shape, in a
     street-aligned frame that is a rigid rotation + shift of State Plane (distances and areas unchanged).
   * Longitude/latitude is used only to DRAW, through an affine fitted to Durham's own server output for the parcels
     around the lot, and the fit's error is reported.
   * Web Mercator is never measured. Owner names, mailing addresses and assessed values are never requested.

   DISTRICTS: the nine residential districts of UDO Sec. 4.1.1 (RR, RS-20, RS-10, RS-8, RS-M, RU-5, RU-5(2), RU-M,
   RC; Ash confirmed the list Dec 3 2026). Each district's numbers come from screener_rules.json ("d:<district>:…",
   each with its UDO section and quote). The hourly listing screen still covers RU-5 and RU-5(2) only (Ash's choice).

   STREAM BUFFERS: width from the Sec. 8.5.4B.1 table (tier × watershed overlay × stream type), plus the 10 ft
   building setback of Sec. 8.5.9C. Sec. 8.5.4C.1 measures from the top of the bank; Durham's hydro lines are single
   lines along the channel, so the buffer is drawn from that line and the page says so. Durham's data does not say
   whether a stream is perennial or intermittent: where the table differs, the larger width is used and the page
   says so. */
(function () {
  "use strict";
  var LS = window.LotScreen, G = LS.geo;
  var A = "https://services2.arcgis.com/G5vR3cOjh6g2Ed8E/arcgis/rest/services";
  var W = "https://webgis2.durhamnc.gov/server/rest/services";
  // The screen's inputs: EXACTLY what tracker/sourcing/gis.py asks for (same layers, fields and search boxes).
  var PARCELS = A + "/Parcels_NEW/FeatureServer/0", BUILDINGS = A + "/Impervious_Surfaces/FeatureServer/0";
  var ROADS = W + "/PublicServices/Transportation/MapServer/6", HISTORIC = A + "/Planning/FeatureServer/10";
  var NPO = A + "/Planning/FeatureServer/0", TIERS = A + "/Planning/FeatureServer/5", FLOOD = W + "/PublicServices/Environmental/MapServer/6";
  var PARCEL_FIELDS = "PIN,LOCATION_ADDR,ZONING,LAND_CLASS,CITY,CALCULATED_ACRES,PHYADDR_ZIP";     // no owner fields, ever
  // The report's extra layers (Durham's own servers).
  var PROP = W + "/PublicServices/Property/MapServer/4", ENV = W + "/PublicServices/Environmental/MapServer/";
  var PLAN = W + "/PublicServices/Planning/MapServer/", SWS = W + "/PublicWorksServices/StormwaterSystem/MapServer/";
  var SAFE = "PIN,LOCATION_ADDR,ZONING,CITY,CALCULATED_ACRES,DEEDED_ACRES,PHYADDR_ZIP";     // no owner fields or values, ever
  var DISTRICTS = ["RR", "RS-20", "RS-10", "RS-8", "RS-M", "RU-5", "RU-5(2)", "RU-M", "RC"];
  var SMALL_ANY_TIER = ["RC", "RS-M", "RU-M", "RU-5", "RU-5(2)"];
  var WS_COLS = ["M/LR-A", "M/LR-B", "E-A", "E-B", "F/J-A", "F/J-B"];
  var SETBACK_FT = 10;                       // Sec. 8.5.9C: "at least ten feet from the edge of the riparian buffer"
  var CACHE = {};
  var UI = (function () {                    // the reader's map choices, kept while the page is open
    var d = { lot: true, split: true, envelope: true, drive: true, house: true, stream: true, meas: false, base: "street" };
    try { var s = JSON.parse(sessionStorage.getItem("lr_ui") || "null"); if (s) Object.keys(d).forEach(function (k) { if (k in s) d[k] = s[k]; }); } catch (e) { /* private mode */ }
    return d;
  })();
  function saveUI() { try { sessionStorage.setItem("lr_ui", JSON.stringify(UI)); } catch (e) { /* private mode */ } }

  // ── small helpers ────────────────────────────────────────────────────────────────────────────────────────────────
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function f1(v) { return (Math.round(v * 10) / 10).toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 }); }
  function f0(v) { return Math.round(v).toLocaleString("en-US"); }
  function ft(v) { return f0(v) + " ft"; }
  function sf(v) { return f0(v) + " sf"; }
  function cap1(s) { s = String(s || ""); return s.charAt(0).toUpperCase() + s.slice(1); }
  function title(s) { return String(s || "").toLowerCase().replace(/(^|[^a-z'])([a-z])/g, function (m, a, b) { return a + b.toUpperCase(); }); }
  function tierName(t) { return { URBAN: "Urban", SUBURBAN: "Suburban", RURAL: "Rural", DOWNTOWN: "Downtown", "COMPACT NEIGHBORHOOD": "Compact Neighborhood", COMPACT: "Compact Neighborhood" }[String(t || "").toUpperCase()] || title(t); }
  // UDO quotes as shown: the page text puts a space before glossary punctuation, and table cells left blank are
  // printed as dashes; neither belongs on screen (Ash: no dashes in the interface)
  function dq(q) { return String(q || "").replace(/\s+([,.;:)])/g, "$1").replace(/\s*[\u2013\u2014]\s*/g, " (blank) ").replace(/\s+/g, " ").trim(); }
  function pyRound(x) { var f = Math.floor(x), d = x - f; return d > 0.5 ? f + 1 : d < 0.5 ? f : (f % 2 === 0 ? f : f + 1); }
  function today() { return new Date().toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" }); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  // ── talking to Durham's map services ─────────────────────────────────────────────────────────────────────────────
  function post(url, params, ms) {
    var body = Object.keys(params).map(function (k) { return encodeURIComponent(k) + "=" + encodeURIComponent(params[k]); }).join("&");
    var ctl = window.AbortController ? new AbortController() : null, t = setTimeout(function () { if (ctl) ctl.abort(); }, ms || 30000);
    return fetch(url, { method: "POST", body: body, headers: { "Content-Type": "application/x-www-form-urlencoded" }, signal: ctl ? ctl.signal : undefined, credentials: "omit", referrerPolicy: "no-referrer" })
      .then(function (r) { if (!r.ok) throw new Error("Durham's map service answered " + r.status + "."); return r.json(); })
      .then(function (j) { clearTimeout(t); if (j && j.error) throw new Error("Map service error: " + (j.error.message || JSON.stringify(j.error))); return j; },
            function (e) { clearTimeout(t); throw e && e.name === "AbortError" ? new Error("Durham's map service did not answer in time.") : e; });
  }
  function query(layer, where, fields, env, sr) {                 // gis.query(): same parameters
    var p = { where: where || "1=1", outFields: fields || "*", outSR: sr || 2264, f: "json", returnGeometry: "true" };
    if (env) { p.geometry = env.map(function (v) { return String(pyRound(v)); }).join(","); p.geometryType = "esriGeometryEnvelope"; p.inSR = 2264; p.spatialRel = "esriSpatialRelIntersects"; }
    return post(layer + "/query", p).then(function (j) { return j.features || []; });
  }
  function sqlq(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }
  function pad(b, d) { return [b[0] - d, b[1] - d, b[2] + d, b[3] + d]; }

  // Address search: suggestions from the county parcel layer (address and PIN only).
  function search(text) {
    var t = String(text || "").toUpperCase().replace(/[^A-Z0-9 '\-./]/g, " ").replace(/\s+/g, " ").trim();
    if (!t) return Promise.resolve([]);
    var fields = "PIN,LOCATION_ADDR,ZONING";
    var opts = function (where) { return post(PARCELS + "/query", { where: where, outFields: fields, returnGeometry: "false", f: "json", orderByFields: "LOCATION_ADDR", resultRecordCount: 8 }).then(function (j) { return (j.features || []).map(function (f) { return f.attributes; }); }); };
    if (/^\d{10}$/.test(t.replace(/\D/g, "")) && t.replace(/[\d\s-]/g, "") === "") return opts("PIN = " + sqlq(t.replace(/\D/g, "")));
    return opts("LOCATION_ADDR LIKE " + sqlq(t + "%")).then(function (r) {
      if (r.length) return r;
      var m = t.match(/^(\d+[A-Z]?)\s+(.+)$/); if (!m) return [];
      var words = m[2].split(" ").filter(function (w) { return w.length > 2 && ["STREET", "AVENUE", "ROAD", "DRIVE", "LANE", "COURT", "PLACE", "CIRCLE", "BOULEVARD", "SAINT"].indexOf(w) < 0; });
      var w = words.sort(function (a, b) { return b.length - a.length; })[0]; if (!w) return [];
      return opts("LOCATION_ADDR LIKE " + sqlq(m[1] + " %" + w + "%"));
    });
  }

  // Everything one report needs, fetched in parallel. Each part that fails is noted, never fatal (except the parcel).
  function gather(pin, progress) {
    if (window.LOTREPORT_FIXTURES && window.LOTREPORT_FIXTURES[pin]) return Promise.resolve(window.LOTREPORT_FIXTURES[pin]);
    progress("Finding the parcel in Durham County's records…");
    return query(PARCELS, "PIN = " + sqlq(pin), PARCEL_FIELDS).then(function (feats) {
      if (!feats.length) throw new Error("PIN " + pin + " is not in Durham County's parcel layer.");
      var g = LS.esriGeom(feats[0].geometry); if (!g) throw new Error("This parcel has no usable shape in the county map.");
      var b = G.bounds(g), out = { pin: pin, parcel: feats, surr: {}, errors: {}, fetched: new Date().toISOString() };
      progress("Reading Durham's map layers around the lot…");
      var jobs = {
        buildings: [BUILDINGS, "IMPERVIOUSTYPE='BUILDING'", "OBJECTID", pad(b, 60)], roads: [ROADS, "1=1", "*", pad(b, 300)],
        historic: [HISTORIC, "1=1", "OBJECTID", b], npo: [NPO, "1=1", "NPO_NAME", b], tiers: [TIERS, "1=1", "NAME,TYPE", b], flood: [FLOOD, "1=1", "ZoneCode", b]
      };
      var extra = {
        prop: [PROP, "PIN = " + sqlq(pin), SAFE, null], around: [PROP, "1=1", "OBJECTID,PIN", pad(b, 200)], around4326: [PROP, "1=1", "OBJECTID,PIN", pad(b, 200), 4326],
        hydro_lines: [ENV + "0", "1=1", "OBJECTID,FTR_CODE", pad(b, 600)], hydro_polys: [ENV + "8", "1=1", "NAME", pad(b, 600)], flood_dev: [ENV + "6", "1=1", "ZoneCode", pad(b, 600)],
        steep: [ENV + "9", "1=1", "OBJECTID", pad(b, 200)], contours: [ENV + "3", "1=1", "ELEV", pad(b, 30)],
        watershed: [PLAN + "3", "1=1", "NAME,WATERSHED", b], zoning: [PLAN + "12", "1=1", "UDO_LABEL", b],
        sw_pipes: [SWS + "6", "1=1", "OBJECTID", pad(b, 200)], sw_structs: [SWS + "2", "1=1", "OBJECTID", pad(b, 200)],
        sw_channels: [SWS + "4", "1=1", "OBJECTID", pad(b, 200)], sw_facilities: [SWS + "1", "1=1", "SCMID", pad(b, 200)]
      };
      var run = function (target, name, a) {
        return query(a[0], a[1], a[2], a[3], a[4]).then(function (f) { target[name] = f; }, function (e) { target[name] = null; out.errors[name] = e.message; });
      };
      var all = [];
      Object.keys(jobs).forEach(function (k) { all.push(run(out.surr, k, jobs[k])); });
      Object.keys(extra).forEach(function (k) { all.push(run(out, k, extra[k])); });
      return Promise.all(all).then(function () {
        ["buildings", "roads", "tiers"].forEach(function (k) { if (out.surr[k] === null) throw new Error("Durham's " + k + " layer could not be read (" + out.errors[k] + "). Please try again in a minute."); });
        ["historic", "npo", "flood"].forEach(function (k) { if (out.surr[k] === null) out.surr[k] = []; });
        return out;
      });
    });
  }

  // ── turning Durham's data into the report (all in feet) ──────────────────────────────────────────────────────────
  function ringOf(g) {                     // largest polygon's outer ring, counterclockwise, without the closing point
    if (!g || g.isEmpty()) return null;
    var p = g; if (g.getNumGeometries() > 1) G.parts(g).forEach(function (q) { if (q.getArea() > p.getArea() || p === g) p = q; });
    if (p.getGeometryType() !== "Polygon") return null;
    var c = G.coordsOf(p.getExteriorRing()); c.pop();
    var s = 0; for (var i = 0; i < c.length; i++) { var a = c[i], b = c[(i + 1) % c.length]; s += a[0] * b[1] - b[0] * a[1]; }
    if (s < 0) c.reverse();
    return c.map(function (q) { return [Math.round(q[0] * 1e4) / 1e4, Math.round(q[1] * 1e4) / 1e4]; });
  }
  function polysOnly(g) {                  // overlay results can carry stray lines or points; keep the area only
    if (!g || g.getGeometryType() !== "GeometryCollection") return g;
    var ps = G.parts(g).filter(function (p) { return /Polygon/.test(p.getGeometryType()); });
    return ps.length ? G.union(ps) : G.GF.createPolygon();
  }
  function ringsOf(g) { if (!g || g.isEmpty()) return []; return G.parts(g).filter(function (p) { return p.getGeometryType() === "Polygon" && p.getArea() > 1; }).map(ringOf); }
  function linesOf(g) { if (!g || g.isEmpty()) return []; return G.parts(g).filter(function (p) { return p.getLength() > 0; }).map(function (p) { return G.coordsOf(p); }); }
  function esri(f) { return f && f.geometry ? LS.esriGeom(f.geometry) : null; }
  function roadSegs(surr) {
    var rs = [], rn = [];
    (surr.roads || []).forEach(function (f) {
      var rg = esri(f); if (!rg) return; var a = f.attributes || {};
      var nm = a.ROAD_NAME || a.STRNAME || a.FULLNAME || a.STREET_NAME || "?";
      G.parts(rg).forEach(function (ln) { var cc = G.coordsOf(ln); for (var i = 0; i < cc.length - 1; i++) { rs.push(G.line([cc[i], cc[i + 1]])); rn.push(nm); } });
    });
    return { segs: rs, names: rn };
  }
  // Durham's own lon/lat for the parcels around the lot, paired vertex by vertex with the same parcels in feet → the
  // drawing affine (least squares). Error reported in feet.
  function fitAffine(f2264, f4326, x0, y0) {
    var by = {}; (f4326 || []).forEach(function (f) { by[f.attributes.OBJECTID] = f; });
    var pairs = [];
    (f2264 || []).forEach(function (f) {
      var o = by[f.attributes.OBJECTID]; if (!o || !f.geometry || !o.geometry) return;
      var r1 = f.geometry.rings, r2 = o.geometry.rings; if (!r1 || !r2 || r1.length !== r2.length) return;
      for (var i = 0; i < r1.length; i++) { if (r1[i].length !== r2[i].length) return; }
      for (i = 0; i < r1.length; i++) for (var k = 0; k < r1[i].length - 1; k++) pairs.push([r1[i][k][0] - x0, r1[i][k][1] - y0, r2[i][k][0], r2[i][k][1]]);
    });
    if (pairs.length < 6) return null;
    function solve(col) {                    // normal equations for v = a·x + b·y + c
      var S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], R = [0, 0, 0];
      pairs.forEach(function (p) { var v = [p[0], p[1], 1]; for (var i = 0; i < 3; i++) { R[i] += v[i] * p[col]; for (var j = 0; j < 3; j++) S[i][j] += v[i] * v[j]; } });
      for (var i = 0; i < 3; i++) { var m = i; for (var r = i + 1; r < 3; r++) if (Math.abs(S[r][i]) > Math.abs(S[m][i])) m = r;
        var t = S[i]; S[i] = S[m]; S[m] = t; var u = R[i]; R[i] = R[m]; R[m] = u;
        for (r = i + 1; r < 3; r++) { var k = S[r][i] / S[i][i]; for (var c = i; c < 3; c++) S[r][c] -= k * S[i][c]; R[r] -= k * R[i]; } }
      var x = [0, 0, 0]; for (i = 2; i >= 0; i--) { var s = R[i]; for (var c2 = i + 1; c2 < 3; c2++) s -= S[i][c2] * x[c2]; x[i] = s / S[i][i]; }
      return x;
    }
    var cx = solve(2), cy = solve(3), lat0 = cy[2] * Math.PI / 180, worst = 0;
    pairs.forEach(function (p) {
      var dl = (cx[0] * p[0] + cx[1] * p[1] + cx[2] - p[2]) * 364567 * Math.cos(lat0), dp = (cy[0] * p[0] + cy[1] * p[1] + cy[2] - p[3]) * 364567;
      worst = Math.max(worst, Math.hypot(dl, dp));
    });
    return { cx: cx, cy: cy, x0: x0, y0: y0, n: pairs.length, worst_ft: worst };
  }
  function hausdorff(a, b) {               // largest distance from any corner of one outline to the other outline, both ways
    if (!a || !b) return null;
    var d = 0;
    [[a, b], [b, a]].forEach(function (ab) { ab[0].getCoordinates().forEach(function (c) { d = Math.max(d, G.GF.createPoint(c).distance(ab[1].getBoundary())); }); });
    return d;
  }
  function placeHouse(clear, w, d, fallback) {      // the fitting spot nearest the middle of the clear area (1 ft steps)
    if (clear && !clear.isEmpty()) {
      var b = G.bounds(clear), cc = clear.getCentroid(), best = null;
      [[w, d], [d, w]].forEach(function (wd) {
        for (var y = b[1]; y + wd[1] <= b[3] + 1e-6; y += 1) for (var x = b[0]; x + wd[0] <= b[2] + 1e-6; x += 1) {
          var dd = Math.hypot(x + wd[0] / 2 - cc.getX(), y + wd[1] / 2 - cc.getY());
          if (best && dd >= best[0]) continue;
          if (clear.contains(G.box(x, y, x + wd[0], y + wd[1]))) best = [dd, x + wd[0] / 2, y + wd[1] / 2, wd[0], wd[1]];
        }
      });
      if (best) return { cx: Math.round(best[1] * 100) / 100, cy: Math.round(best[2] * 100) / 100, w: best[3], d: best[4], rot: 0 };
    }
    return { cx: Math.round(fallback[0] * 100) / 100, cy: Math.round(fallback[1] * 100) / 100, w: w, d: d, rot: 0 };
  }

  // ── district standards (from screener_rules.json, each with its UDO section and quote) ───────────────────────────
  function byId(rd) { var o = {}; rd.rules.forEach(function (r) { o[r.id] = r; }); return o; }
  function districtValues(by, zoning, tier, inWs) {
    var d = zoning === "RU-5(2)" ? "RU-5" : zoning;                   // RU-5 and RU-5(2) share a column in Sec. 7.1.2B
    var where = d === "RR" ? (tier === "RURAL" ? (inWs ? "rural_ws" : "rural") : "other") : "";
    var rule = function (k) { return by["d:" + d + ":" + k + (where ? ":" + where : "")] || null; };
    var num = function (k) { var r = rule(k); return r && r.value != null ? (r.unit === "ac" ? r.value * 43560 : r.value) : null; };
    if (num("min_lot_area") == null) return null;
    var ff = by["d:" + d + ":flag_front_width"] || null;
    return { area: num("min_lot_area"), width: num("min_lot_width"), street: num("street_yard"), side: num("side_yard"), rear: num("rear_yard"),
             total: tier === "URBAN" ? null : num("side_total"), flagFront: ff ? ff.value : null, where: where,
             src: { area: rule("min_lot_area"), width: rule("min_lot_width"), street: rule("street_yard"), side: rule("side_yard"), total: rule("side_total"), rear: rule("rear_yard"), flagFront: ff } };
  }
  function smallValues(by) {
    var v = function (i) { return by[i] ? by[i].value : null; };
    return { area: v("small_lot_min_area"), width: v("small_lot_min_width"), street: v("small_lot_street_yard"), side: v("small_lot_side_yard"), rear: v("small_lot_rear_yard"),
             total: null, flagFront: null, footprint: v("small_lot_footprint_cap"), heated: v("small_lot_house_cap"),
             src: { area: by.small_lot_min_area, width: by.small_lot_min_width, street: by.small_lot_street_yard, side: by.small_lot_side_yard, rear: by.small_lot_rear_yard } };
  }
  function screenWith(rulesData, attrs, geom, surr, zoning, v) {     // the browser screen, run with one district's numbers
    var rd = clone(rulesData); rd.zones = [zoning]; rd.small_lot_option_enabled = false;
    var set = { min_lot_area: v.area, min_lot_width: v.width, street_yard: v.street, side_yard: v.side, rear_yard: v.rear };
    rd.rules.forEach(function (r) { if (set[r.id] != null) r.value = set[r.id]; });
    var P = LS.params(rd); if (v.flagFront != null) P.front_lot_width_std = v.flagFront;
    var sc = LS.screen(attrs, geom, surr, P); sc.P = P; return sc;
  }
  function bufferWidth(by, tier, wsCode) {                            // Sec. 8.5.4B.1 table, read from its quoted row
    var row = by["buffer_row:" + (/COMPACT|DOWNTOWN/.test(String(tier || "").toUpperCase()) ? "DOWNTOWN" : String(tier || "").toUpperCase())];
    if (!row) return null;
    var t = row.quote.split(" Width ")[1].trim().split(/\s+/), pairs = [];
    for (var i = 0; i < t.length;) { var p = { p: t[i], i: t[i + 1] }; i += 2; if (t[i] === "1") { p.hd = true; i++; } pairs.push(p); }
    var code = String(wsCode || "").toUpperCase().replace(/\s+/g, ""), col = 0;
    WS_COLS.forEach(function (c, k) { if (code.indexOf(c) === 0) col = k + 1; });
    var pr = pairs[col]; if (!pr || pr.p === "NA") { pr = pairs[0]; col = 0; }
    var P = parseFloat(pr.p), I = parseFloat(pr.i);
    if (isNaN(P) || isNaN(I)) return null;
    return { w: Math.max(P, I), p: P, i: I, same: P === I, hd: !!pr.hd, overlay: col ? WS_COLS[col - 1] : "", tier: tier };
  }

  function build(Graw, rulesData) {
    var by = byId(rulesData), feat = Graw.parcel[0], L_ = LS.labels;
    var g0 = LS.esriGeom(feat.geometry);
    // zoning: the county record, or Durham's zoning map when the record is blank or split (same as the Sourcing screen)
    var rz = LS.resolveZoning((feat.attributes || {}).ZONING, Graw.zoning, g0), zoning = rz[0], isRes = DISTRICTS.indexOf(zoning) >= 0;
    var attrs = clone(feat.attributes || {}); attrs.ZONING = zoning + (rz[1] ? "(D)" : "");
    var wsF = (Graw.watershed || []).filter(function (f) { var q = esri(f); return q && q.intersects(g0); })[0];
    var wsCode = wsF ? String(wsF.attributes.WATERSHED || "").trim() : "", wsName = wsF ? String(wsF.attributes.NAME || "").trim() : "";
    var V = null, sc, tier;
    if (isRes) {
      V = districtValues(by, zoning, "", !!wsF);
      sc = screenWith(rulesData, attrs, feat.geometry, Graw.surr, zoning, V);
      tier = String(sc.res.tier || "").toUpperCase();
      var V2 = districtValues(by, zoning, tier, !!wsF);                  // RR depends on the tier; side totals end in the Urban Tier
      if (["area", "width", "street", "side", "rear"].some(function (k) { return V2[k] !== V[k]; })) sc = screenWith(rulesData, attrs, feat.geometry, Graw.surr, zoning, V2);
      V = V2;
    } else {
      sc = LS.screen(attrs, feat.geometry, Graw.surr, LS.params(rulesData)); sc.P = LS.params(rulesData);
      tier = String(sc.res.tier || "").toUpperCase();
      if (sc.res.label === L_.NOT_ZONED) sc.res.why = [LS.zoningReason(zoning)];
    }
    var res = sc.res, sk = sc.sketch, det = sc.detail;
    if (rz[2]) res.notes.unshift(rz[2]);
    var screened = isRes && [L_.MEETS, L_.UNCLEAR, L_.FAILS].indexOf(res.label) >= 0;
    // the Small Lot Option, run as its own path (Sec. 7.1.2C)
    var smallOk = isRes && (SMALL_ANY_TIER.indexOf(zoning) >= 0 || (tier === "URBAN" && zoning !== "RS-20"));
    var VS = smallValues(by), sc2 = null;
    if (screened && smallOk) sc2 = screenWith(rulesData, attrs, feat.geometry, Graw.surr, zoning, VS);
    var small0 = sc2 && sc2.detail.side0 ? sc2.detail.side0 : null;
    var stdOK = !!(det.best && det.best.cand.grade !== "fail");
    var useSmall = screened && !stdOK && small0 && small0.grade !== "fail";

    var g = sk.lot || g0;
    if (g.getNumGeometries() > 1) { var big = null; G.parts(g).forEach(function (q) { if (!big || q.getArea() > big.getArea()) big = q; }); g = big; }
    var F = useSmall ? sc2.detail.frame0 : det.best ? det.best.F : det.frame0 || null;
    if (!F) {
      var rs = roadSegs(Graw.surr), fr0 = rs.segs.length ? LS.frontage(g, rs.segs, rs.names) : null, main = null;
      if (fr0 && fr0.groups.length) fr0.groups[0].segs.forEach(function (s) { if (!main || s.getLength() > main.getLength()) main = s; });
      if (!main) LS.segs(g).forEach(function (s) { if (!main || s.getLength() > main.getLength()) main = s; });
      F = new LS.Frame(g, main);
    }
    var L = F.to(g), LB = G.bounds(L);
    var FA = { a: F.inv[0], b: F.inv[1], c: F.inv[2], d: F.inv[3], e: F.inv[4], f: F.inv[5] };
    var gc = g.getCentroid(), af = fitAffine(Graw.around, Graw.around4326, gc.getX(), gc.getY());
    var M = null;
    if (af) {
      var cx = af.cx, cy = af.cy;
      M = { p0: cx[0] * FA.a + cx[1] * FA.d, p1: cx[0] * FA.b + cx[1] * FA.e, p2: cx[0] * (FA.c - af.x0) + cx[1] * (FA.f - af.y0) + cx[2],
            q0: cy[0] * FA.a + cy[1] * FA.d, q1: cy[0] * FA.b + cy[1] * FA.e, q2: cy[0] * (FA.c - af.x0) + cy[1] * (FA.f - af.y0) + cy[2] };
    }
    var house = sk.house ? F.to(sk.house) : null, others = (det.others || []).map(function (o) { return F.to(o); });
    var reducedOk = tier === "URBAN" || (tier === "SUBURBAN" && (zoning.indexOf("RU") === 0 || zoning === "RS-M"));

    // streams and their buffers (Sec. 8.5.4): drawn from Durham's stream lines and water bodies
    var bw = bufferWidth(by, tier, wsCode);
    var isStream = function (f) { var c = String((f.attributes || {}).FTR_CODE || "").trim().toUpperCase(); return !c || /^(STREAM|RIVER)/.test(c); };
    var streams = (Graw.hydro_lines || []).filter(isStream).map(esri).filter(Boolean), water = (Graw.hydro_polys || []).map(esri).filter(Boolean);
    var dist = function (list) { return list.length ? Math.min.apply(null, list.map(function (s) { return s.distance(g); })) : null; };
    var dStream = dist(streams), dWater = dist(water);
    var bufG = null, setG = null, bufOnLot = 0, setOnLot = 0;
    if (bw && streams.length + water.length) {
      var reach = streams.concat(water).filter(function (s) { return s.distance(g) <= bw.w + SETBACK_FT + 300; });
      if (reach.length) {
        var win = G.buf(g, 350);
        var bu = G.union(reach.map(function (s) { return G.buf(s, bw.w); })), se = G.union(reach.map(function (s) { return G.buf(s, bw.w + SETBACK_FT); }));
        bufOnLot = bu.intersection(g).getArea(); setOnLot = se.intersection(g).getArea();
        bufG = bu.intersection(win); setG = se.intersection(win);
      }
    }
    var bufF = bufG && !bufG.isEmpty() ? F.to(bufG) : null, setF = setG && !setG.isEmpty() ? F.to(setG) : null;
    var near = function (s) { return s.distance(g) < 450; };

    // the proposed layout: the screen's own best layout, with the test house placed where it fits nearest the middle
    var Pstd = sc.P, hw = Pstd.house_w, hd = Pstd.house_d;
    var Rs = V ? { min_area: V.area, min_width: V.width, street_yard: V.street, side: V.side, rear: V.rear } : null;
    var Rsm = { min_area: VS.area, min_width: VS.width, street_yard: VS.street, side: VS.side, rear: VS.rear };
    var prop = { mode: "none", poleW: reducedOk ? Pstd.pole_reduced : Pstd.pole_std, poleSide: "right", lineY: 0, shared: false, split: (LB[0] + LB[2]) / 2,
                 house: { cx: (LB[0] + LB[2]) / 2, cy: LB[3] * 0.75, w: hw, d: hd, rot: 0 }, heated: 1200, stories: 2, height: 26, parking: 2, removeEx: false };
    var best = det.best;
    var clearOf = function (env) {
      if (!env || env.isEmpty()) return env;
      var c = env, sheds = others.filter(function (o) { return o.intersects(env); });
      if (sheds.length) c = c.difference(G.buf(G.union(sheds), V ? V.side : 5));
      if (setF) c = c.difference(setF);
      return c;
    };
    var sideNew = function (x, R) {
      var cut = G.box(LB[0] - 5, -5, x, LB[3] + 5), left = L.intersection(cut), right = L.difference(cut);
      var newLot = !house || left.intersects(house.getCentroid()) ? right : left;      // same rule as calc(): with no house, the new lot is on the right
      return placeHouse(clearOf(LS.envelope(newLot, R, null)), hw, hd, G.centroidXY(newLot));
    };
    if (useSmall) { prop.mode = "small"; prop.split = small0.x; prop.house = sideNew(small0.x, Rsm); }
    else if (screened && best && best.kind === "flag lot") {
      var cd = best.cand, rear = L.intersection(G.box(LB[0] - 5, cd.rear_y, LB[2] + 5, LB[3] + 5));
      prop.mode = "flag"; prop.poleW = cd.pole_ft; prop.poleSide = cd.side; prop.lineY = cd.rear_y;
      prop.house = placeHouse(clearOf(G.bufMitre(rear, -V.side)), hw, hd, G.centroidXY(rear));
    } else if (screened && best && best.kind === "side-by-side split") { prop.mode = "side"; prop.split = best.cand.x; prop.house = sideNew(best.cand.x, Rs); }
    else if (screened && house) {
      var hb = G.bounds(house), ry = Math.min(hb[3] + V.rear, LB[3] - 20), rr = L.intersection(G.box(LB[0] - 5, ry, LB[2] + 5, LB[3] + 5));
      prop.mode = "flag"; prop.lineY = ry;
      prop.house = placeHouse(clearOf(G.bufMitre(rr, -V.side)), hw, hd, G.centroidXY(rr));
    } else if (screened) { prop.mode = "side"; prop.house = sideNew(prop.split, Rs); }

    // site constraints that change what can be split
    var pa = (Graw.prop && Graw.prop[0]) ? Graw.prop[0].attributes : {};
    var pg = (Graw.prop && Graw.prop[0]) ? LS.esriGeom(Graw.prop[0].geometry) : null;
    var REG = function (z) { return z && z !== "X" && z !== "0.2 PCT ANNUAL CHANCE FLOOD HAZARD"; };
    var floodOn = 0; (Graw.flood_dev || []).forEach(function (f) { var q = esri(f); if (q && REG((f.attributes || {}).ZoneCode)) floodOn += q.intersection(g).getArea(); });
    var sfha = (Graw.flood_dev || []).filter(function (f) { return REG((f.attributes || {}).ZoneCode); }).map(esri).filter(Boolean);
    var contOn = [];
    (Graw.contours || []).forEach(function (f) { var q = esri(f), e = (f.attributes || {}).ELEV; if (q && e != null && q.intersects(g) && contOn.indexOf(e) < 0) contOn.push(e); });
    contOn.sort(function (a, b) { return a - b; });
    var zl = {}; (Graw.zoning || []).forEach(function (f) { var q = esri(f); if (!q) return; var a = q.intersection(g).getArea(); if (a > 1) { var k = String((f.attributes || {}).UDO_LABEL || "").trim(); zl[k] = (zl[k] || 0) + a; } });
    var swKeys = ["sw_pipes", "sw_structs", "sw_channels", "sw_facilities"];
    var site = {
      buffer: bw, dist_stream: dStream, dist_water: dWater, buffer_on_lot: bufOnLot, setback_on_lot: setOnLot,
      flood_on_lot: floodOn, dist_flood: sfha.length ? Math.min.apply(null, sfha.map(function (q) { return q.distance(g); })) : null, flood_known: Graw.flood_dev != null,
      steep_on: (Graw.steep || []).map(esri).filter(function (q) { return q && q.intersects(g); }).length > 0, steep_known: Graw.steep != null, contours_on: contOn,
      watershed: wsName, watershed_code: wsCode, watershed_known: Graw.watershed != null,
      historic_local: res.historic_district, npo: res.npo, split_zoning: Object.keys(zl).filter(function (k) { return zl[k] > 0.02 * g.getArea(); }),
      sw_count: swKeys.reduce(function (a, k) { return a + ((Graw[k] || []).length); }, 0), sw_known: swKeys.every(function (k) { return Graw[k] != null; }), corner: !!res.corner
    };

    // accuracy checks (each computed here, from the same county shape)
    var lotSf = g.getArea(), checks = [];
    var pct = function (a, b) { return Math.abs(a - b) / b * 100; }, round = function (v) { return Math.abs(lotSf - v) <= 218; };   // county acres are rounded to 0.01 acre
    var calcAc = pa.CALCULATED_ACRES != null ? pa.CALCULATED_ACRES : attrs.CALCULATED_ACRES;
    if (calcAc) checks.push({ c: "Lot area vs the county's calculated acreage (" + calcAc + " ac)", r: sf(lotSf) + " measured vs " + sf(calcAc * 43560) + ", " + f1(pct(lotSf, calcAc * 43560)) + "% apart" + (round(calcAc * 43560) ? " (within the county's rounding)" : ""), ok: pct(lotSf, calcAc * 43560) <= 2 || round(calcAc * 43560) });
    if (pa.DEEDED_ACRES) checks.push({ c: "Lot area vs the deeded acreage (" + pa.DEEDED_ACRES + " ac)", r: f1(pct(lotSf, pa.DEEDED_ACRES * 43560)) + "% apart" + (round(pa.DEEDED_ACRES * 43560) ? " (within rounding)" : ""), ok: pct(lotSf, pa.DEEDED_ACRES * 43560) <= 2 || round(pa.DEEDED_ACRES * 43560) });
    var hdd = hausdorff(g, pg);
    if (hdd != null) checks.push({ c: "Durham's parcel layer vs the outline measured here", r: "Largest difference " + (hdd * 12 < 0.01 ? "under 0.01 in" : f1(hdd * 12) + " in"), ok: hdd < 0.5 });
    if (af) checks.push({ c: "Drawing vs Durham's own map coordinates", r: "Fitted to " + af.n + " parcel corners; largest error " + (af.worst_ft * 12).toFixed(2) + " in", ok: af.worst_ft < 0.5 });
    var lat = af ? af.cy[2] : 36, merc = (1 / Math.pow(Math.cos(lat * Math.PI / 180), 2) - 1) * 100;
    checks.push({ c: "Units", r: "Measured in NC State Plane feet. Web map units would overstate this lot's area by " + f0(merc) + "%, so they are never used.", ok: true });

    var parcelsLL = { type: "FeatureCollection", features: (Graw.around4326 || []).filter(function (f) { return f.geometry && f.geometry.rings; }).map(function (f) {
      return { type: "Feature", properties: { PIN: (f.attributes || {}).PIN }, geometry: { type: "Polygon", coordinates: f.geometry.rings } }; }) };
    var q = {}; rulesData.rules.forEach(function (r) { q[r.id] = { q: dq(r.quote), s: r.section }; });
    var capR = by.reduced_pole_house_cap || {};
    // driveways and parking (Sec. 10.2, 10.3, 10.4) and the infill limits (Sec. 6.8), all read from the rules file
    var tierU = String(tier || "").toUpperCase(), rv = function (k, d0) { return by[k] && by[k].value != null ? +by[k].value : d0; };
    var infill = isRes && lotSf < 4 * 43560 && (tierU === "URBAN" || (tierU === "SUBURBAN" && zoning.indexOf("RU") === 0));
    var compact = /COMPACT|DOWNTOWN/.test(tierU);
    var maxSp = compact ? rv("parking_max_compact", 2) : (function () { var x = rv("parking_rate", 2) * rv("parking_max_tiers", 175) / 100, fr0 = x - Math.floor(x); return fr0 >= rv("parking_fraction", 0.5) ? Math.ceil(x) : Math.floor(x); })();
    var park = { w: (by.parking_space_size || {}).width_ft || 8.5, l: rv("parking_space_size", 18), max: maxSp, rate: rv("parking_rate", 2), pct: rv("parking_max_tiers", 175),
                 drive: 10, walk: 4, driveMax: infill ? rv("infill_vua_width", 12) : rv("driveway_max_width", 30), infill: infill, compact: compact,
                 wideMax: rv("infill_vua_width", 12) * 2, extraSf: rv("infill_vua_extra", 400) };
    var stdApproved = V ? ["area", "width", "street", "side", "rear"].every(function (k) { return V.src[k] && V.src[k].approved === true; }) : true;
    // the two paths side by side (Sec. 7.1.2B and Sec. 7.1.2C)
    var smallLots = null;
    if (small0) {
      var F0 = sc2.detail.frame0, L0 = F0.to(g), B0 = G.bounds(L0), cut0 = G.box(B0[0] - 5, -5, small0.x, B0[3] + 5);
      var a0 = L0.intersection(cut0), b0 = L0.difference(cut0);
      smallLots = { a: a0.getArea(), b: b0.getArea() };
    }
    var smallWhy = smallOk ? "" : zoning === "RS-20" ? "Not allowed in RS-20 (Sec. 6.3.1A, note 3)." : "Allowed only in RC, RS-M, RU-M, RU-5 and RU-5(2), or in any district in the Urban Tier (Sec. 7.1.2C.1).";
    return {
      generated: today(), pin: res.pin, address: res.parcel_address || pa.LOCATION_ADDR || "", zip: pa.PHYADDR_ZIP || attrs.PHYADDR_ZIP || "",
      M: M, FA: FA, east_is_plus_x: FA.a > 0, screened: screened, isRes: isRes,
      lot: ringOf(L), house: house ? ringOf(house) : null, sheds: others.map(ringOf).filter(Boolean),
      bldgs: (Graw.surr.buildings || []).map(esri).filter(Boolean).map(function (b2) { return ringOf(F.to(b2)); }).filter(Boolean),
      buffers: bufF ? ringsOf(bufF) : [], setback: setF ? ringsOf(setF) : [],
      streams: streams.filter(near).map(function (s) { return linesOf(F.to(s)); }).reduce(function (a, b2) { return a.concat(b2); }, []),
      water: water.filter(near).map(function (s) { return ringsOf(F.to(s)); }).reduce(function (a, b2) { return a.concat(b2); }, []),
      parcels: parcelsLL, proposed: prop,
      rules: { district: zoning, tier: tier, reducedOk: reducedOk, std: V, small: VS, smallOk: smallOk, smallWhy: smallWhy,
               poleStd: Pstd.pole_std, poleRed: Pstd.pole_reduced, frontFlag: Pstd.front_lot_width_flag, cap: capR.value || 1200, capStories: 2, capHeight: 32,
               draft: !stdApproved || ["flag_pole_standard", "flag_pole_reduced", "flag_remaining_lot_width"].some(function (k) { return !by[k] || by[k].approved !== true; }),
               amended: (by.min_lot_area || {}).last_amended || "", park: park, infill: infill,
               margin: { ft: +((rulesData.close_call_margin || {}).ft || 2), sf: +((rulesData.close_call_margin || {}).sf || 250) } },
      paths: { std: { kind: best ? best.kind : "", pole: best && best.kind === "flag lot" ? best.cand.pole_ft : null, grade: best ? best.cand.grade : null },
               small: small0 ? { grade: small0.grade, lots: smallLots } : null, clusterOk: lotSf >= 2 * 43560 },
      quotes: q, screen: res, corner: res.corner,
      parcel: { pin: pa.PIN || res.pin, lot_area: lotSf },
      site: site, checks: checks, affine: af, house_sf: sk.house ? sk.house.getArea() : null
    };
  }

  // ── geometry in feet (frame coordinates) for the interactive plan ────────────────────────────────────────────────
  function area(r) { var s = 0; for (var i = 0; i < r.length; i++) { var p = r[i], q = r[(i + 1) % r.length]; s += p[0] * q[1] - q[0] * p[1]; } return Math.abs(s) / 2; }
  function clip(r, axis, v, keepGE) {
    var out = [], k = axis === "x" ? 0 : 1;
    function ins(p) { return keepGE ? p[k] >= v - 1e-9 : p[k] <= v + 1e-9; }
    for (var i = 0; i < r.length; i++) {
      var p = r[i], q = r[(i + 1) % r.length], pi = ins(p), qi = ins(q);
      if (pi) out.push(p);
      if (pi !== qi) { var t = (v - p[k]) / (q[k] - p[k]); out.push([p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])]); }
    }
    return out;
  }
  function span(r, y) {
    var xs = [];
    for (var i = 0; i < r.length; i++) {
      var p = r[i], q = r[(i + 1) % r.length];
      if (Math.abs(p[1] - y) < 1e-9 && Math.abs(q[1] - y) < 1e-9) { xs.push(p[0], q[0]); continue; }
      if ((p[1] - y) * (q[1] - y) <= 0 && p[1] !== q[1]) xs.push(p[0] + (y - p[1]) * (q[0] - p[0]) / (q[1] - p[1]));
    }
    return xs.length ? [Math.min.apply(null, xs), Math.max.apply(null, xs)] : null;
  }
  function ptSeg(p, a, b) {
    var dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy, t = L2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2 : 0;
    t = Math.max(0, Math.min(1, t)); var x = a[0] + t * dx - p[0], y = a[1] + t * dy - p[1]; return Math.sqrt(x * x + y * y);
  }
  function cross(a, b, c) { return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]); }
  function segX(a, b, c, d) { var d1 = cross(c, d, a), d2 = cross(c, d, b), d3 = cross(a, b, c), d4 = cross(a, b, d); return ((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0)); }
  function segSeg(a, b, c, d) { return segX(a, b, c, d) ? 0 : Math.min(ptSeg(a, c, d), ptSeg(b, c, d), ptSeg(c, a, b), ptSeg(d, a, b)); }
  function edges(r, closed) { var e = []; for (var i = 0; i < r.length - (closed === false ? 1 : 0); i++) e.push([r[i], r[(i + 1) % r.length]]); return e; }
  function inside(p, r) {
    var c = false;
    for (var i = 0, j = r.length - 1; i < r.length; j = i++) {
      if (((r[i][1] > p[1]) !== (r[j][1] > p[1])) && (p[0] < (r[j][0] - r[i][0]) * (p[1] - r[i][1]) / (r[j][1] - r[i][1]) + r[i][0])) c = !c;
    }
    return c;
  }
  function edgesDist(es, fs) { var m = Infinity; es.forEach(function (e) { fs.forEach(function (f) { m = Math.min(m, segSeg(e[0], e[1], f[0], f[1])); }); }); return m; }
  function polyDist(A2, B) {
    if (A2.some(function (p) { return inside(p, B); }) || B.some(function (p) { return inside(p, A2); })) return 0;
    return edgesDist(edges(A2), edges(B));
  }
  function rect(h) {
    var a = h.rot * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), w = h.w / 2, d = h.d / 2;
    return [[-w, -d], [w, -d], [w, d], [-w, d]].map(function (p) { return [h.cx + p[0] * c - p[1] * s, h.cy + p[0] * s + p[1] * c]; });
  }
  function bounds(r) { var b = [Infinity, Infinity, -Infinity, -Infinity]; r.forEach(function (p) { b[0] = Math.min(b[0], p[0]); b[1] = Math.min(b[1], p[1]); b[2] = Math.max(b[2], p[0]); b[3] = Math.max(b[3], p[1]); }); return b; }
  function widest(r, y0, y1) { var m = 0; for (var y = y0; y <= y1 + 1e-9; y += 0.5) { var s = span(r, y); if (s) m = Math.max(m, s[1] - s[0]); } return m; }
  function classify(lot) {                 // a lot's edges: street (front quarter), rear (back quarter), sides (the rest)
    var nb = bounds(lot), o = { street: [], rear: [], side: [] };
    edges(lot).forEach(function (e) {
      var my = (e[0][1] + e[1][1]) / 2, horiz = Math.abs(e[1][1] - e[0][1]) < Math.abs(e[1][0] - e[0][0]);
      if (horiz && my < nb[1] + 0.25 * (nb[3] - nb[1])) o.street.push(e); else if (horiz && my > nb[1] + 0.75 * (nb[3] - nb[1])) o.rear.push(e); else o.side.push(e);
    });
    return o;
  }
  function sideGaps(h, sideEdges) {        // distances from a house to the side lines on its left and on its right
    var hb = bounds(h), mid = (hb[0] + hb[2]) / 2, l = [], r = [];
    sideEdges.forEach(function (e) { ((e[0][0] + e[1][0]) / 2 < mid ? l : r).push(e); });
    var d = function (es) { return es.length ? edgesDist(edges(h), es) : Infinity; };
    return [d(l), d(r)];
  }

  // ── a small SVG map (no WebGL needed): north-up Web Mercator DISPLAY only; nothing is measured on it ─────────────
  function SvgMap(el, opts) {
    var R = 6378137, TS = 256, self = this;
    el.classList.add("lr-sm"); el.innerHTML = "";
    var tilesEl = document.createElement("div"); tilesEl.className = "lr-sm-tiles";
    var ovEl = document.createElement("div"); ovEl.className = "lr-sm-ov";
    var NS = "http://www.w3.org/2000/svg", svg = document.createElementNS(NS, "svg"); svg.setAttribute("class", "lr-sm-svg");
    var labEl = document.createElement("div"); labEl.className = "lr-sm-labels";
    var scaleEl = document.createElement("div"); scaleEl.className = "lr-sm-scale";
    var attrEl = document.createElement("div"); attrEl.className = "lr-sm-attr";
    var zoomEl = document.createElement("div"); zoomEl.className = "lr-sm-zoom";
    zoomEl.innerHTML = '<button type="button" aria-label="Zoom in">+</button><button type="button" aria-label="Zoom out">&#8722;</button>';
    [tilesEl, ovEl, svg, labEl, scaleEl, attrEl, zoomEl].forEach(function (x) { el.appendChild(x); });
    function mx(lon) { return R * lon * Math.PI / 180; }
    function my(lat) { return R * Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)); }
    function lon(x) { return x / R * 180 / Math.PI; }
    function lat(y) { return (2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * 180 / Math.PI; }
    var V = { x: 0, y: 0, z: 19 }, Wd = 0, H = 0;
    function res() { return 2 * Math.PI * R / TS / Math.pow(2, V.z); }
    function toPx(ll) { var r = res(); return [Wd / 2 + (mx(ll[0]) - V.x) / r, H / 2 - (my(ll[1]) - V.y) / r]; }
    function toLL(px, py) { var r = res(); return [lon(V.x + (px - Wd / 2) * r), lat(V.y - (py - H / 2) * r)]; }
    self.toLL = toLL; self.toPx = toPx;
    var bases = opts.bases, base = opts.base, layers = [], data = {}, labels = [], overlays = opts.overlays || [];
    self.addLayer = function (L) { L.visible = L.visible !== false; layers.push(L); };
    self.setData = function (id, g) { data[id] = g; };
    self.layerVisible = function (id) { var v = null; layers.forEach(function (L) { if (L.id === id) v = L.visible; }); return v; };
    self.setVisible = function (id, v) {
      var ov = false;
      layers.forEach(function (L) { if (L.id === id) L.visible = v; });
      overlays.forEach(function (O) { if (O.id === id) { O.visible = v; ov = true; } });
      if (ov) { self.render(); refreshOverlays(); }
    };
    self.setPaint = function (id, k, v) { layers.forEach(function (L) { if (L.id === id) L.paint[k] = v; }); };
    self.setBase = function (b) { base = b; tileCache = {}; tilesEl.innerHTML = ""; self.render(); };
    self.clearLabels = function () { labels = []; };
    self.label = function (ll, text, cls) { labels.push({ ll: ll, text: text, cls: cls || "" }); };
    self.fit = function (b, padPx) {
      size(); var x0 = mx(b[0][0]), x1 = mx(b[1][0]), y0 = my(b[0][1]), y1 = my(b[1][1]);
      V.x = (x0 + x1) / 2; V.y = (y0 + y1) / 2;
      var r = Math.max((x1 - x0) / Math.max(1, Wd - 2 * padPx), (y1 - y0) / Math.max(1, H - 2 * padPx));
      V.z = Math.min(opts.maxZoom, Math.log2(2 * Math.PI * R / TS / r)); self.render(); refreshOverlays();
    };
    function size() { Wd = el.clientWidth; H = el.clientHeight; }
    self.resize = function () { size(); self.render(); refreshOverlays(); };
    var tileCache = {};
    function renderTiles() {
      var B = bases[base]; attrEl.textContent = B.attribution; el.classList.toggle("lr-sm-plain", !B.url);
      if (!B.url) { tilesEl.innerHTML = ""; tileCache = {}; return; }
      var tz = Math.max(0, Math.min(B.maxzoom, Math.round(V.z))), n = Math.pow(2, tz);
      var spanM = 2 * Math.PI * R / n, scale = spanM / res();
      var left = V.x - Wd / 2 * res(), top = V.y + H / 2 * res();
      var tx0 = Math.floor((left + Math.PI * R) / spanM), ty0 = Math.floor((Math.PI * R - top) / spanM);
      var tx1 = Math.floor((left + Wd * res() + Math.PI * R) / spanM), ty1 = Math.floor((Math.PI * R - (top - H * res())) / spanM);
      var keep = {};
      for (var tx = tx0; tx <= tx1; tx++) for (var ty = ty0; ty <= ty1; ty++) {
        var key = base + "/" + tz + "/" + tx + "/" + ty; keep[key] = 1;
        var img = tileCache[key];
        if (!img) { img = document.createElement("img"); img.alt = ""; img.draggable = false; img.src = B.url.replace("{z}", tz).replace("{x}", tx).replace("{y}", ty); tilesEl.appendChild(img); tileCache[key] = img; }
        var px = (tx * spanM - Math.PI * R - V.x) / res() + Wd / 2, py = (V.y - (Math.PI * R - ty * spanM)) / res() + H / 2;
        img.style.cssText = "left:" + px + "px;top:" + py + "px;width:" + (scale + 0.5) + "px;height:" + (scale + 0.5) + "px";
      }
      Object.keys(tileCache).forEach(function (k) { if (!keep[k]) { tileCache[k].remove(); delete tileCache[k]; } });
    }
    var ovTimer = null;
    function refreshOverlays() {
      clearTimeout(ovTimer);
      ovTimer = setTimeout(function () {
        var r = res(), bb = [V.x - Wd / 2 * r, V.y - H / 2 * r, V.x + Wd / 2 * r, V.y + H / 2 * r];
        overlays.forEach(function (O) {
          if (!O.visible) { if (O.img) O.img.style.display = "none"; return; }
          if (!O.img) { O.img = document.createElement("img"); O.img.alt = ""; O.img.draggable = false; if (O.base) O.img.className = "base"; ovEl.appendChild(O.img); }
          var img = O.img, url = O.url + "&bbox=" + bb.join(",") + "&size=" + Math.round(Wd) + "," + Math.round(H), v = [V.x, V.y, V.z], w = Wd, h = H;
          var nxt = new Image();
          nxt.onload = function () { img.src = url; img.dataset.v = JSON.stringify(v); img.style.cssText = "left:0;top:0;width:" + w + "px;height:" + h + "px;display:block"; placeOverlays(); };
          nxt.src = url;
        });
      }, 200);
    }
    function placeOverlays() {
      overlays.forEach(function (O) {
        if (!O.img || !O.img.dataset.v || !O.visible) return;
        var v = JSON.parse(O.img.dataset.v), k = Math.pow(2, V.z - v[2]), r = res();
        var cx = Wd / 2 + (v[0] - V.x) / r, cy = H / 2 - (v[1] - V.y) / r;
        O.img.style.left = (cx - Wd * k / 2) + "px"; O.img.style.top = (cy - H * k / 2) + "px"; O.img.style.width = Wd * k + "px"; O.img.style.height = H * k + "px";
      });
    }
    function d(coords, close) { return coords.map(function (c, i) { var p = toPx(c); return (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1); }).join("") + (close ? "Z" : ""); }
    function geomPath(g) {
      if (!g) return "";
      if (g.type === "Polygon") return g.coordinates.map(function (r) { return d(r, true); }).join("");
      if (g.type === "LineString") return d(g.coordinates, false);
      return "";
    }
    self.render = function () {
      if (!Wd) size();
      renderTiles(); placeOverlays();
      var out = [];
      layers.forEach(function (L) {
        if (!L.visible || !data[L.source]) return;
        (data[L.source].features || []).forEach(function (f) {
          var P = L.paint, col = P.color === "prop" ? (f.properties.c || "#000") : P.color;
          var drag = L.drag ? ' data-drag="' + L.drag + '"' : "", dash = P.dash ? ' stroke-dasharray="' + P.dash + '"' : "";
          var lid = ' data-layer="' + L.id + '"';
          if (L.type === "circle") {
            var p = toPx(f.geometry.coordinates);
            out.push('<circle cx="' + p[0] + '" cy="' + p[1] + '" r="' + P.radius + '" fill="' + P.fill + '" stroke="' + col + '" stroke-width="' + P.width + '"' + lid + drag + "/>");
            return;
          }
          var path = geomPath(f.geometry), sw = P.width || 1;
          // a thin white casing under the main lines keeps them readable on the street map and on the aerial
          if (P.casing) out.push('<path d="' + path + '" fill="none" stroke="#fff" stroke-opacity=".9" stroke-width="' + (sw + 3) + '" stroke-linejoin="round" stroke-linecap="round"/>');
          if (L.type === "fill") out.push('<path d="' + path + '" fill="' + col + '" fill-opacity="' + P.opacity + '" fill-rule="evenodd"' + (P.outline ? ' stroke="' + (P.outline === "prop" ? col : P.outline) + '" stroke-width="' + sw + '"' + dash : ' stroke="none"') + ' stroke-linejoin="round"' + lid + drag + "/>");
          else out.push('<path d="' + path + '" fill="none" stroke="' + col + '" stroke-opacity="' + (P.opacity == null ? 1 : P.opacity) + '" stroke-width="' + sw + '"' + dash + ' stroke-linejoin="round" stroke-linecap="' + (P.dash ? "butt" : "round") + '"' + lid + drag + "/>");
        });
      });
      svg.innerHTML = out.join("");
      labEl.innerHTML = labels.map(function (l) { var p = toPx(l.ll); return '<div class="lr-mlbl ' + l.cls + '" style="left:' + p[0].toFixed(1) + "px;top:" + p[1].toFixed(1) + 'px">' + esc(l.text) + "</div>"; }).join("");
      var ftPerPx = res() * Math.cos(lat(V.y) * Math.PI / 180) * 3.28084, nice = [5, 10, 20, 25, 50, 100, 200, 250, 500, 1000];
      var len = nice.filter(function (n) { return n / ftPerPx <= 130; }).pop() || 5;
      scaleEl.innerHTML = '<span style="width:' + (len / ftPerPx).toFixed(0) + 'px"></span>' + len + " ft";
    };
    var act = null;
    el.addEventListener("pointerdown", function (e) {
      if (e.target.closest(".lr-sm-zoom")) return;
      var r = el.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top, kind = e.target.getAttribute && e.target.getAttribute("data-drag");
      el.setPointerCapture(e.pointerId);
      if (kind && opts.onDragStart) { act = { kind: kind }; opts.onDragStart(kind, toLL(px, py)); el.classList.add("grabbing"); }
      else act = { kind: "pan", px: px, py: py, x: V.x, y: V.y };
      e.preventDefault();
    });
    el.addEventListener("pointermove", function (e) {
      var r = el.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
      if (!act) { var k = e.target.getAttribute && e.target.getAttribute("data-drag"); el.style.cursor = k ? (opts.cursors[k] || "pointer") : ""; return; }
      if (act.kind === "pan") { V.x = act.x - (px - act.px) * res(); V.y = act.y + (py - act.py) * res(); self.render(); }
      else if (opts.onDrag) opts.onDrag(toLL(px, py));
    });
    function up() { if (!act) return; var k = act.kind; act = null; el.classList.remove("grabbing"); if (k === "pan") refreshOverlays(); else if (opts.onDragEnd) opts.onDragEnd(); }
    el.addEventListener("pointerup", up); el.addEventListener("pointercancel", up);
    function zoomAt(px, py, dz) {
      var before = toLL(px, py); V.z = Math.max(opts.minZoom, Math.min(opts.maxZoom, V.z + dz));
      var r = res(); V.x = mx(before[0]) - (px - Wd / 2) * r; V.y = my(before[1]) + (py - H / 2) * r; self.render(); refreshOverlays();
    }
    el.addEventListener("wheel", function (e) { if (!e.ctrlKey && !el.classList.contains("lr-sm-active")) return; e.preventDefault(); var r = el.getBoundingClientRect(); zoomAt(e.clientX - r.left, e.clientY - r.top, e.deltaY < 0 ? 0.5 : -0.5); }, { passive: false });
    el.addEventListener("click", function () { el.classList.add("lr-sm-active"); });
    el.addEventListener("mouseleave", function () { el.classList.remove("lr-sm-active"); });
    zoomEl.children[0].addEventListener("click", function () { zoomAt(Wd / 2, H / 2, 1); });
    zoomEl.children[1].addEventListener("click", function () { zoomAt(Wd / 2, H / 2, -1); });
  }
  var ACTIVE_MAP = null;
  window.addEventListener("resize", function () { if (ACTIVE_MAP && document.body.contains(ACTIVE_MAP.el)) ACTIVE_MAP.map.resize(); });

  // ── map styling: black and one strong blue for the main lines, a deep teal for water, red only for violations ────
  var INK = "#111111", BLUE = "#1d4ed8", WATER = "#0e7490", RED = "#b91c1c";
  var PAVE = "#6b7280", YARD = "#4d7c0f";
  var GROUPS = [   // the layer toggles; each shows its line style exactly as drawn on the map
    { id: "lot", name: "Lot Lines", layers: ["lot", "parcels"], sw: '<path d="M2 8H30" stroke="' + INK + '" stroke-width="3"/>' },
    { id: "split", name: "Proposed Split", layers: ["newline", "newline-hit", "split", "split-hit", "pole", "newhouse", "house2", "handle"], sw: '<path d="M2 8H30" stroke="' + BLUE + '" stroke-width="3" stroke-dasharray="7 4"/>' },
    { id: "envelope", name: "Setbacks and Yards", layers: ["envelope", "yards"], sw: '<path d="M2 8H30" stroke="' + BLUE + '" stroke-width="1.6" stroke-dasharray="5 3"/>' },
    { id: "drive", name: "Driveways and Parking", layers: ["drive", "spaces", "walk"], sw: '<rect x="4" y="3" width="24" height="10" fill="' + PAVE + '" fill-opacity=".45" stroke="' + INK + '" stroke-width="1"/>' },
    { id: "house", name: "Existing Buildings", layers: ["exist", "gone", "sheds", "bldgs"], sw: '<rect x="6" y="3" width="20" height="10" fill="' + INK + '" fill-opacity=".12" stroke="' + INK + '" stroke-width="2"/>' },
    { id: "stream", name: "Stream and Buffer", layers: ["streams", "water", "buffers", "setback"], sw: '<path d="M2 8H30" stroke="' + WATER + '" stroke-width="3"/>' }
  ];
  var KEY = [   // every line style on the map, with its meaning
    ["lot", "Lot line (county tax map)", '<path d="M2 8H30" stroke="' + INK + '" stroke-width="3"/>'],
    ["lot", "Neighboring parcel line", '<path d="M2 8H30" stroke="' + INK + '" stroke-opacity=".5" stroke-width="1"/>'],
    ["split", "New lot line (drag to move)", '<path d="M2 8H30" stroke="' + BLUE + '" stroke-width="3" stroke-dasharray="7 4"/>'],
    ["pole", "Flag pole (driveway strip)", '<path d="M2 8H30" stroke="' + BLUE + '" stroke-width="1.6" stroke-dasharray="4 3"/>'],
    ["split", "New house (drag; the dot rotates it)", '<rect x="6" y="3" width="20" height="10" fill="' + BLUE + '" fill-opacity=".15" stroke="' + BLUE + '" stroke-width="2.5"/>'],
    ["envelope", "Setback line (each lot's buildable area)", '<path d="M2 8H30" stroke="' + BLUE + '" stroke-width="1.6" stroke-dasharray="5 3"/>'],
    ["envelope", "Required yard", '<rect x="4" y="3" width="24" height="10" fill="' + YARD + '" fill-opacity=".14"/>'],
    ["drive", "Driveway (10 ft) and front walk (4 ft)", '<rect x="4" y="3" width="24" height="10" fill="' + PAVE + '" fill-opacity=".45"/>'],
    ["drive", "Parking space, 8 ft 6 in by 18 ft", '<rect x="6" y="2" width="20" height="12" fill="none" stroke="' + INK + '" stroke-width="1.5"/>'],
    ["house", "Existing house to be removed", '<rect x="6" y="3" width="20" height="10" fill="none" stroke="' + INK + '" stroke-width="1.5" stroke-dasharray="2 2"/>'],
    ["house", "Existing house (county outline)", '<rect x="6" y="3" width="20" height="10" fill="' + INK + '" fill-opacity=".12" stroke="' + INK + '" stroke-width="2"/>'],
    ["shed", "Shed or accessory building", '<rect x="6" y="3" width="20" height="10" fill="none" stroke="' + INK + '" stroke-width="1.5" stroke-dasharray="4 2"/>'],
    ["stream", "Stream (mapped line)", '<path d="M2 8H30" stroke="' + WATER + '" stroke-width="3"/>'],
    ["buffer", "Stream buffer edge", '<path d="M2 8H30" stroke="' + WATER + '" stroke-width="2" stroke-dasharray="7 4"/>'],
    ["setback", "Building setback, 10 ft outside the buffer", '<path d="M2 8H30" stroke="' + WATER + '" stroke-width="1.4" stroke-dasharray="2 3"/>'],
    ["fail", "Breaks a rule", '<path d="M2 8H30" stroke="' + RED + '" stroke-width="4"/>']
  ];
  function swatch(svg) { return '<svg class="lr-swatch" viewBox="0 0 32 16" aria-hidden="true">' + svg + "</svg>"; }
  var MORE = [
    { id: "flood", name: "Flood zones", svc: "PublicServices/Environmental", show: "6" },
    { id: "contours", name: "Contours (2 ft)", svc: "PublicServices/Environmental", show: "3" },
    { id: "steep", name: "Steep slopes (25% or more)", svc: "PublicServices/Environmental", show: "9" },
    { id: "watershed", name: "Watershed protection overlays", svc: "PublicServices/Planning", show: "3" },
    { id: "historic", name: "Historic districts", svc: "PublicServices/Planning", show: "10,11" },
    { id: "npo", name: "Neighborhood Protection Overlays", svc: "PublicServices/Planning", show: "0" },
    { id: "swinfra", name: "Public stormwater pipes and channels", svc: "PublicWorksServices/StormwaterSystem", show: "1,2,4,5,6" }
  ];
  var ICON = {
    pass: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    fail: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    review: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v5.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="8" cy="12" r="1.2" fill="currentColor"/></svg>',
    cond: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="4.5" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>'
  };
  var STATUS = { pass: "Meets", fail: "Does Not Meet", review: "Review", cond: "Condition" };
  function pill(st, text) { return '<span class="lr-st ' + st + '">' + ICON[st] + "<span>" + esc(text || STATUS[st]) + "</span></span>"; }

  function mount(root, D, keep) {
    var RU = D.rules, M = D.M, Q = D.quotes, EAST = D.east_is_plus_x;
    var $ = function (s) { return root.querySelector(s); }, $$ = function (s) { return Array.prototype.slice.call(root.querySelectorAll(s)); };
    var ll = function (p) { return [M.p0 * p[0] + M.p1 * p[1] + M.p2, M.q0 * p[0] + M.q1 * p[1] + M.q2]; };
    var DET = M.p0 * M.q1 - M.p1 * M.q0;
    var fr = function (lngLat) { var a = lngLat[0] - M.p2, b = lngLat[1] - M.q2; return [(M.q1 * a - M.p1 * b) / DET, (-M.q0 * a + M.p0 * b) / DET]; };
    var LOT = D.lot, LB = bounds(LOT), VYS = LOT.map(function (p) { return p[1]; });
    var EXIST = D.house, SHEDS = D.sheds;
    var SETG = D.setback.length ? G.union(D.setback.map(function (r) { return G.polygon(r); })) : null;
    var S = keep.S || (keep.S = clone(D.proposed));
    if (S.parking == null) S.parking = 2;
    S.removeEx = !!S.removeEx && !!EXIST;
    var PK = RU.park;
    var EXc = function () { return S.removeEx ? null : EXIST; };          // the existing house, unless this layout removes it
    var std = RU.std, sm = RU.small;
    var R = function () { return S.mode === "small" ? sm : std; };
    var reduced = function () { return S.poleW < RU.poleStd; };
    var compass = function (side) { return (side === "right") === EAST ? "East" : "West"; };
    function sideX(y, side) { var s = span(LOT, y); return s ? (side === "left" ? s[0] : s[1]) : null; }
    function pole(w, side, y1) {
      var ys = [LB[1]].concat(VYS.filter(function (y) { return y > LB[1] + 1e-6 && y < y1 - 1e-6; }), [y1]);
      ys = ys.filter(function (y, i) { return ys.indexOf(y) === i; }).sort(function (a, b) { return a - b; });
      var outer = [], inner = [], sg = side === "left" ? 1 : -1;
      for (var i = 0; i < ys.length - 1; i++) {
        var a = [sideX(ys[i], side), ys[i]], b = [sideX(ys[i + 1], side), ys[i + 1]];
        if (a[0] == null || b[0] == null) continue;
        var len = Math.hypot(b[0] - a[0], b[1] - a[1]), sin = Math.abs(b[1] - a[1]) / len, h = w / sin;
        if (!outer.length) outer.push(a);
        outer.push(b);
        inner.push([a[0] + sg * h, a[1]], [b[0] + sg * h, b[1]]);
      }
      return { ring: outer.concat(inner.slice().reverse()), inner: inner.slice().reverse(), outer: outer, hAt: function (y) {
        for (var k = 0; k < inner.length; k += 2) if (y >= inner[k][1] - 1e-9 && y <= inner[k + 1][1] + 1e-9) {
          var t = (y - inner[k][1]) / ((inner[k + 1][1] - inner[k][1]) || 1); return Math.abs((inner[k][0] + t * (inner[k + 1][0] - inner[k][0])) - sideX(y, side));
        } return w; } };
    }
    function ge(a, b) { return a >= b - 1e-3; }   // 0.001 ft tolerance for stored-coordinate rounding
    function envelopeOf(lotRing, all) {            // where the new house can go: inside the yards and outside the buffer setback
      var g = G.polygon(lotRing).buffer(0), e = all ? G.bufMitre(g, -std.side) : LS.envelope(g, { street_yard: R().street, side: R().side, rear: R().rear }, null);
      if (e && SETG) e = e.difference(SETG);
      return e && !e.isEmpty() ? ringsOf(e) : [];
    }

    // ── the calculation: every number on the page comes from here ───────────────────────────────────────────────
    function calc() {
      if (S.mode === "flag") S.removeEx = false;
      var C = { mode: S.mode, rows: [], issues: [], notes: [], fire: [], geo: {} };
      var ex = EXc(), nh = rect(S.house); C.geo.newHouse = nh;
      C.lotArea = area(LOT);
      if (S.mode === "flag") {
        var y1 = S.lineY, P = pole(S.poleW, S.poleSide, y1);
        var below = clip(LOT, "y", y1, false), rearR = clip(LOT, "y", y1, true);
        var jb = G.polygon(below).buffer(0), jp = polysOnly(G.polygon(P.ring).buffer(0).intersection(jb)), jf = polysOnly(jb.difference(jp));   // pole and front lot, kept inside the lot
        C.poleArea = jp.getArea(); C.frontArea = jf.getArea(); C.rearArea = area(rearR);
        C.flagArea = C.rearArea + C.poleArea; C.poleLen = y1 - LB[1];
        var spY = span(LOT, std.street); C.frontWidth = spY ? spY[1] - spY[0] - P.hAt(std.street) : 0;
        C.rearWidth = widest(rearR, y1, LB[3]); C.rearDepth = LB[3] - y1;
        var exB = bounds(ex); C.rearYard = y1 - exB[3]; C.gap = polyDist(ex, P.ring);
        var pa = span(LOT, y1), open = S.poleSide === "left" ? [pa[0], pa[0] + P.hAt(y1)] : [pa[1] - P.hAt(y1), pa[1]];
        var fl = [];
        edges(rearR).forEach(function (e) {
          if (Math.abs(e[0][1] - y1) < 1e-6 && Math.abs(e[1][1] - y1) < 1e-6) {
            var lo = Math.min(e[0][0], e[1][0]), hi = Math.max(e[0][0], e[1][0]);
            if (open[0] > lo) fl.push([[lo, y1], [Math.min(open[0], hi), y1]]);
            if (open[1] < hi) fl.push([[Math.max(open[1], lo), y1], [hi, y1]]);
          } else fl.push(e);
        });
        edges(P.inner, false).forEach(function (e) { fl.push(e); });
        C.inRear = nh.every(function (p) { return inside(p, rearR); }) && edgesDist(edges(nh), edges(rearR)) > 0;
        C.newSetback = C.inRear ? edgesDist(edges(nh), fl) : 0; C.newToLines = C.newSetback;
        C.shedsPole = SHEDS.some(function (s) { return polyDist(s, P.ring) === 0; });
        C.shedsHouse = SHEDS.some(function (s) { return polyDist(s, nh) === 0; });
        C.geo.pole = ringsOf(jp); C.geo.rear = rearR; C.geo.front = ringsOf(jf);
        C.geo.newLine = [[pa[0], y1], [pa[1], y1]];
        C.geo.envelope = envelopeOf(rearR, true);
        C.exToNewLines = Math.min(C.rearYard, C.gap);
        if (std.total != null) {                     // side yards in total: existing house in the front lot, new house in the rear lot
          var frs = C.geo.front[0] ? classify(C.geo.front[0]).side : [], g1 = sideGaps(ex, frs);
          C.exTotal =S.poleSide === "left" ? Math.min(g1[0], C.gap) + g1[1] : g1[0] + Math.min(g1[1], C.gap);
          var g2 = sideGaps(nh, classify(rearR).side); C.newTotal = C.inRear ? g2[0] + g2[1] : 0;
        }
        var fp = S.house.w * S.house.d; C.impHouse = fp / C.flagArea * 100; C.impMax = (fp + C.poleArea) / C.flagArea * 100;
      } else if (S.mode === "side" || S.mode === "small") {
        var s = S.split, Lft = clip(LOT, "x", s, false), Rgt = clip(LOT, "x", s, true);
        var exOnLeft = ex ? ex.reduce(function (a, p) { return a + p[0] / ex.length; }, 0) < s : true;
        var exLot = exOnLeft ? Lft : Rgt, newLot = exOnLeft ? Rgt : Lft;
        C.lotA = area(exLot); C.lotB = area(newLot);
        var wY = function (r) { var q = span(r, R().street); return q ? q[1] - q[0] : 0; };
        C.widthA = wY(exLot); C.widthB = wY(newLot);
        if (ex) { var exB2 = bounds(ex); C.crosses = exB2[0] < s && exB2[2] > s; C.exToSplit = C.crosses ? 0 : Math.min.apply(null, ex.map(function (p) { return Math.abs(p[0] - s); })); }
        else { C.crosses = false; C.exToSplit = Infinity; }
        var ce = classify(newLot);
        C.inNew = nh.every(function (p) { return inside(p, newLot); }) && edgesDist(edges(nh), edges(newLot)) > 0;
        C.nStreet = C.inNew ? edgesDist(edges(nh), ce.street) : 0; C.nSide = C.inNew ? edgesDist(edges(nh), ce.side) : 0; C.nRear = C.inNew ? edgesDist(edges(nh), ce.rear) : 0;
        C.newToLines = Math.min(C.nStreet, C.nSide, C.nRear);
        if (R().total != null) {
          var gA = ex && !C.crosses ? sideGaps(ex, classify(exLot).side) : null, gB = sideGaps(nh, ce.side);
          C.exTotal = gA ? gA[0] + gA[1] : null; C.newTotal = C.inNew ? gB[0] + gB[1] : 0;
        }
        C.shedsHouse = SHEDS.some(function (q) { return polyDist(q, nh) === 0; });
        C.shedsLine = SHEDS.some(function (q) { var b = bounds(q); return b[0] < s && b[2] > s; });
        C.geo.lotA = exLot; C.geo.lotB = newLot; C.geo.split = [[s, LB[1] - 2], [s, LB[3] + 2]];
        if (!ex && EXIST && S.removeEx) {                // the existing house comes down: a second new house on the first lot
          var h2 = placeOn(exLot, R(), S.house.w, S.house.d); C.geo.house2 = rect(h2);
          var ca = classify(exLot);
          C.inA = C.geo.house2.every(function (p) { return inside(p, exLot); }) && edgesDist(edges(C.geo.house2), edges(exLot)) > 0;
          C.aStreet = C.inA ? edgesDist(edges(C.geo.house2), ca.street) : 0; C.aSide = C.inA ? edgesDist(edges(C.geo.house2), ca.side) : 0; C.aRear = C.inA ? edgesDist(edges(C.geo.house2), ca.rear) : 0;
          C.exToSplit = Infinity; C.crosses = false;
        }
        C.geo.envelope = envelopeOf(newLot, false);
        C.exToNewLines = C.exToSplit;
        C.impHouse = S.house.w * S.house.d / C.lotB * 100; C.impMax = C.impHouse;
      }
      if (S.mode !== "none") {
        var lotsR = S.mode === "flag" ? [[C.geo.front[0], false], [C.geo.rear, true]] : [[C.geo.lotA, false], [C.geo.lotB, false]];
        C.geo.envelope = []; C.geo.yards = [];
        lotsR.forEach(function (lr) {
          if (!lr[0] || lr[0].length < 3) return;
          var env = envelopeOf(lr[0], lr[1]); C.geo.envelope = C.geo.envelope.concat(env);
          var yg = G.polygon(lr[0]).buffer(0); env.forEach(function (r) { yg = yg.difference(G.polygon(r).buffer(0)); });
          C.geo.yards = C.geo.yards.concat(holed(yg));
        });
        C.site = sitework(C); rows(C);
      }
      return C;
    }

    // ── driveways, parking, walks (feet, frame coordinates; street along the bottom) ──────────────────────────────
    var PLACED = {};
    function placeOn(lotRing, Rn, w, d) {      // a house in a lot's buildable area, front set back far enough to park in front
      var key = JSON.stringify([lotRing.map(function (p) { return [Math.round(p[0] * 10), Math.round(p[1] * 10)]; }), Rn.street, Rn.side, Rn.rear, w, d, S.parking]);
      if (PLACED[key]) return clone(PLACED[key]);
      var lg = G.polygon(lotRing).buffer(0), env = LS.envelope(lg, { street_yard: Rn.street, side: Rn.side, rear: Rn.rear }, null);
      if (env && SETG) env = env.difference(SETG);
      var out = null;
      if (env && !env.isEmpty()) {
        var b = G.bounds(env), cx = (b[0] + b[2]) / 2, sy = bounds(lotRing)[1], want = sy + Math.max(Rn.street, PK.l * S.parking) + d / 2 + 0.5;
        var tries = [];
        for (var dy = 0; dy <= b[3] - b[1]; dy += 2) for (var dx = 0; dx <= (b[2] - b[0]) / 2 + 2; dx += 2) {
          [[cx + dx, want + dy], [cx - dx, want + dy], [cx + dx, want - dy], [cx - dx, want - dy]].forEach(function (c) { tries.push([Math.abs(c[1] - want) * 1.5 + Math.abs(c[0] - cx), c[0], c[1]]); });
        }
        tries.sort(function (a, b2) { return a[0] - b2[0]; });
        for (var t = 0; t < tries.length && t < 1500; t++) {
          var x = tries[t][1], y = tries[t][2];
          if (env.contains(G.box(x - w / 2, y - d / 2, x + w / 2, y + d / 2))) { out = { cx: Math.round(x * 10) / 10, cy: Math.round(y * 10) / 10, w: w, d: d, rot: 0 }; break; }
        }
      }
      if (!out) { var c0 = G.centroidXY(lg); out = { cx: c0[0], cy: c0[1], w: w, d: d, rot: 0 }; }
      PLACED[key] = out; return clone(out);
    }
    function holed(g) {                       // polygon parts as [outer ring, hole rings...] for drawing
      if (!g || g.isEmpty()) return [];
      return G.parts(g).filter(function (p) { return p.getGeometryType() === "Polygon" && p.getArea() > 1; }).map(function (p) {
        var rr = [p.getExteriorRing()]; for (var i = 0; i < p.getNumInteriorRing(); i++) rr.push(p.getInteriorRingN(i));
        return rr.map(function (r) { return r.getCoordinates().map(function (c) { return [c.x, c.y]; }); });
      });
    }
    function better(a, b) { for (var j = 0; j < a.length; j++) if (a[j] !== b[j]) return a[j] > b[j]; return false; }
    function box4(x0, y0, x1, y1) { return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]; }
    function gArea(g) { return g && !g.isEmpty() ? g.getArea() : 0; }
    function streetY(r, x) { var ys = []; edges(r).forEach(function (e) { var a = e[0], b = e[1]; if ((a[0] - x) * (b[0] - x) <= 0 && a[0] !== b[0]) ys.push(a[1] + (x - a[0]) * (b[1] - a[1]) / (b[0] - a[0])); }); return ys.length ? Math.min.apply(null, ys) : LB[1]; }
    // One house's driveway (10 ft, Lotline's drawing width), tandem parking spaces drawn to Sec. 10.4.2A size, and a 4 ft walk.
    // Tried in this order, keeping the first that fits every space: under the front of the house, then beside it.
    function design(h, lotR, blockers, flag) {
      var lotG = G.polygon(lotR).buffer(0), hb = bounds(h), n = S.parking, W = PK.drive, sw = PK.w, sl = PK.l;
      var hard = blockers.map(function (r) { return G.polygon(r).buffer(0); }).concat([G.polygon(h).buffer(0)]);
      var clash = function (g) { return hard.some(function (q) { return gArea(g.intersection(q)) > 0.05; }); };
      var lotPlus = flag ? lotG.union(flag.strip) : lotG;
      var best = null;
      var kinds = flag ? [["under", flag.x0]] : [["under", hb[0]], ["under", hb[2] - W], ["beside", hb[0] - W], ["beside", hb[2]]];
      if (flag && (flag.x0 + W <= hb[0] || flag.x0 >= hb[2])) kinds = [["beside", flag.x0]];
      kinds.forEach(function (k) {
        var x0 = k[1], yEnd = k[0] === "under" ? hb[1] : Math.min(hb[3], hb[1] + sl * Math.max(1, n));
        var base = flag ? flag.y1 : Math.min(streetY(lotR, x0), streetY(lotR, x0 + W)) - 40;
        var dg = G.polygon(box4(x0, base, x0 + W, yEnd)).intersection(lotG);
        if (flag) dg = dg.union(flag.strip);
        if (gArea(dg) < 1) return;
        var sp = [], fit = 0, low = flag ? LB[1] : Math.max(streetY(lotR, x0), streetY(lotR, x0 + W));
        for (var i = 0; i < n; i++) {
          var y1 = yEnd - sl * i, y0 = y1 - sl, xs = x0 + (W - sw) / 2, r = box4(xs, y0, xs + sw, y1), rg = G.polygon(r);
          if (y0 < low - 1e-6 || !lotPlus.buffer(0.01).contains(rg) || clash(rg)) break;
          sp.push(r); fit++;
        }
        var ok = !clash(dg), pave = gArea(dg);
        var score = [ok ? 1 : 0, fit, k[0] === "under" ? 1 : 0, -pave];
        if (!best || better(score, best.score)) best = { score: score, kind: k[0], x0: x0, yEnd: yEnd, drive: dg, spaces: sp, fit: fit, ok: ok, pave: pave };
      });
      if (!best) return { drive: [], spaces: [], walk: [], fit: 0, ok: false, pave: 0, sideGap: 0, why: "No room for a driveway" };
      // the walk: from a door in the open part of the house front, straight to the street, else over to the driveway
      var dX0 = best.x0, dX1 = best.x0 + W, cover = best.kind === "under" ? [Math.max(hb[0], dX0), Math.min(hb[2], dX1)] : null;
      var gaps = cover ? [[hb[0], cover[0]], [cover[1], hb[2]]] : [[hb[0], hb[2]]];
      gaps.sort(function (a, b) { return (b[1] - b[0]) - (a[1] - a[0]); });
      var door = (gaps[0][0] + gaps[0][1]) / 2, ww = PK.walk, walk = null;
      var pav = best.drive.union(G.union(best.spaces.map(function (r) { return G.polygon(r); }).concat([G.polygon(box4(0, 0, 0.01, 0.01))])));
      if (!flag) {
        var wg = G.polygon(box4(door - ww / 2, Math.min(streetY(lotR, door - ww / 2), streetY(lotR, door + ww / 2)) - 40, door + ww / 2, hb[1])).intersection(lotG);
        if (gaps[0][1] - gaps[0][0] >= ww + 1 && !clash(wg) && gArea(wg.intersection(pav)) < 0.05) walk = wg;
      }
      if (!walk) {                                        // a short connector along the front of the house to the driveway
        var toX = door < dX0 ? dX0 : dX1, xa = Math.min(door - ww / 2, toX), xb = Math.max(door + ww / 2, toX);
        var cg = G.polygon(box4(xa, hb[1] - ww, xb, hb[1])).intersection(flag ? lotPlus : lotG);
        if (gArea(cg) > 1) walk = cg.difference(pav);
      }
      var lotSides = classify(lotR).side, dr = ringOf(best.drive);
      return { drive: ringsOf(best.drive), spaces: best.spaces, walk: walk ? ringsOf(walk) : [], fit: best.fit, ok: best.ok, kind: best.kind,
               pave: best.pave + (walk ? gArea(walk) : 0), width: W, door: door,
               sideGap: dr && lotSides.length && !flag ? edgesDist(edges(dr), lotSides) : null,
               inBuffer: D.buffers.some(function (r) { return gArea(best.drive.intersection(G.polygon(r).buffer(0))) > 1; }) };
    }
    function sitework(C) {
      var ex = EXc(), out = { homes: [], pave: 0 };
      var blockers = ex ? [ex] : [];          // houses only: a shed in the way gets the "would need to be removed" note instead
      if (C.mode === "flag") {
        var off = Math.max(0, (S.poleW - PK.drive) / 2), inner = pole(off + PK.drive, S.poleSide, S.lineY).ring, outer0 = pole(off, S.poleSide, S.lineY).ring;
        var strip = G.polygon(inner).buffer(0); if (off > 0.01) strip = strip.difference(G.polygon(outer0).buffer(0));
        strip = strip.intersection(G.polygon(LOT).buffer(0));
        var sb = G.bounds(strip.intersection(G.polygon(box4(LB[0] - 5, S.lineY - 2, LB[2] + 5, S.lineY)))), x0 = sb[0];
        out.homes.push(design(C.geo.newHouse, C.geo.rear, blockers, { strip: strip, x0: x0, y1: S.lineY }));
      } else {
        var hs = [[C.geo.newHouse, C.geo.lotB]];
        if (C.geo.house2) hs.unshift([C.geo.house2, C.geo.lotA]);
        hs.forEach(function (p, i) { out.homes.push(design(p[0], p[1], blockers.concat(hs.filter(function (q, j) { return j !== i; }).map(function (q) { return q[0]; })), null)); });
      }
      out.homes.forEach(function (hm) { out.pave += hm.pave; });
      out.fit = Math.min.apply(null, out.homes.map(function (hm) { return hm.fit; }));
      out.ok = out.homes.every(function (hm) { return hm.ok; });
      return out;
    }
    function row(C, id, req, sec, need, have, status, why, quote) {
      C.rows.push({ id: id, req: req, sec: sec, need: need, have: have, status: status, why: why || "", quote: quote || "" });
      if (status === "fail") C.issues.push(why);
    }
    function rows(C) {
      var q = function (id) { return Q[id] ? "“" + Q[id].q + "”" : ""; }, src = function (r) { return r && Q[r.id] ? "“" + Q[r.id].q + "”" : ""; };
      var ok = function (b) { return b ? "pass" : "fail"; }, Rn = R(), d = RU.district;
      var tbl = function (r) { return d === "RR" ? "Sec. 6.2.1A table: " + src(r) : "Sec. 7.1.2B table, " + (d === "RU-5" || d === "RU-5(2)" ? "RU-5 and RU-5(2)" : d) + " column: " + src(r); };
      var secOf = function (r) { return r && r.section ? r.section : ""; };
      if (C.mode === "flag") {
        var Am = std.area, Wm = std.width;
        row(C, "fa", "Lot area, front lot", secOf(std.src.area), sf(Am) + " minimum", sf(C.frontArea), ok(ge(C.frontArea, Am)), "Front lot is " + sf(C.frontArea) + "; " + sf(Am) + " required", tbl(std.src.area));
        row(C, "ra", "Lot area, rear lot", secOf(std.src.area), sf(Am) + " minimum", sf(C.rearArea) + " (" + sf(C.flagArea) + " with the pole)", ok(ge(C.rearArea, Am)), "Rear lot is " + sf(C.rearArea) + "; " + sf(Am) + " required", tbl(std.src.area));
        row(C, "rw", "Lot width, rear lot", secOf(std.src.width), ft(Wm) + " minimum", f1(C.rearWidth) + " ft", ok(ge(C.rearWidth, Wm)), "Rear lot is " + f1(C.rearWidth) + " ft wide; " + ft(Wm) + " required", tbl(std.src.width));
        if (reduced()) row(C, "pr", "Flag pole width, reduced option", (Q.flag_pole_reduced || {}).s || "Sec. 6.12.5A.2", RU.poleRed + " ft minimum in the Urban Tier, or with RU or RS-M zoning in the Suburban Tier", S.poleW + " ft in the " + tierName(RU.tier) + " Tier", ok(RU.reducedOk), "A 12 ft pole is allowed only in the Urban Tier, or with RU or RS-M zoning in the Suburban Tier", q("flag_pole_reduced"));
        else row(C, "ps", "Flag pole width", (Q.flag_pole_standard || {}).s || "Sec. 6.12.5A.1", RU.poleStd + " ft minimum", S.poleW + " ft", ok(S.poleW >= RU.poleStd), "Pole is " + S.poleW + " ft; " + RU.poleStd + " ft required", q("flag_pole_standard"));
        var fw = reduced() ? RU.frontFlag : (std.flagFront != null ? std.flagFront : Wm);
        var fwSec = reduced() ? ((Q.flag_remaining_lot_width || {}).s || "Sec. 6.12.5A.2b") : std.flagFront != null ? "Sec. 7.1.2B, note 2" : secOf(std.src.width);
        row(C, "fw", "Lot width, front lot", fwSec, ft(fw) + " minimum", f1(C.frontWidth) + " ft at the street yard line", ok(ge(C.frontWidth, fw)), "Front lot is " + f1(C.frontWidth) + " ft wide; " + ft(fw) + " required",
          reduced() ? q("flag_remaining_lot_width") : std.flagFront != null ? src(std.src.flagFront) : tbl(std.src.width));
        row(C, "ry", "Rear yard, existing house", secOf(std.src.rear), ft(std.rear) + " minimum", f1(C.rearYard) + " ft", ok(ge(C.rearYard, std.rear)), "Rear yard is " + f1(C.rearYard) + " ft; " + ft(std.rear) + " required", tbl(std.src.rear));
        row(C, "sy", "Side yard, existing house to the pole", secOf(std.src.side), ft(std.side) + " minimum", C.gap > 0 ? f1(C.gap) + " ft" : "The pole runs into the house", ok(ge(C.gap, std.side)), C.gap > 0 ? "Side yard is " + f1(C.gap) + " ft; " + ft(std.side) + " required" : "The pole overlaps the existing house", tbl(std.src.side));
        row(C, "fs", "Yards on the flag lot (every line is a side yard)", (Q.flag_lot_side_yards || {}).s || "Sec. 6.12.5B", ft(std.side) + " minimum from every line", C.inRear ? f1(C.newSetback) + " ft to the nearest line" : "The new house is outside the rear lot", ok(C.inRear && ge(C.newSetback, std.side)),
          C.inRear ? "New house is " + f1(C.newSetback) + " ft from a lot line; " + ft(std.side) + " required" : "The new house must sit inside the rear lot", q("flag_lot_side_yards"));
        if (std.total != null) {
          row(C, "st1", "Side yards in total, existing house", secOf(std.src.total), ft(std.total) + " minimum", f1(C.exTotal) + " ft", ok(ge(C.exTotal, std.total)), "Existing house side yards total " + f1(C.exTotal) + " ft; " + ft(std.total) + " required", tbl(std.src.total));
          row(C, "st2", "Side yards in total, new house", secOf(std.src.total), ft(std.total) + " minimum", C.inRear ? f1(C.newTotal) + " ft" : "Outside the rear lot", ok(C.inRear && ge(C.newTotal, std.total)), "New house side yards total " + f1(C.newTotal) + " ft; " + ft(std.total) + " required", tbl(std.src.total));
        }
        if (reduced()) {
          row(C, "cap", "House size with a reduced pole", (Q.reduced_pole_house_cap || {}).s || "Sec. 6.12.5A.2a", f0(RU.cap) + " heated sf maximum; 2 stories or 32 ft, whichever is less", f0(S.heated) + " heated sf, " + S.stories + (S.stories === 1 ? " story, " : " stories, ") + S.height + " ft", "pass", "", q("reduced_pole_house_cap"));
          row(C, "plat", "House size note on the recorded plat", (Q.plat_note || {}).s || "Sec. 6.12.5A.2a(1)", "Required", "Added when the plat is recorded", "cond", "", q("plat_note"));
          row(C, "sus", "Sustainable feature", (Q.sustainable_feature || {}).s || "Sec. 6.12.5A.2c", "One approved feature, such as a ribbon driveway or solar panels", "Chosen during design", "cond", "", q("sustainable_feature").replace(/ [123],/g, ","));
        }
        row(C, "drv", "Shared driveway agreement", (Q.shared_driveway || {}).s || "Sec. 6.12.5D", "Recorded agreement if the driveway is shared", S.shared ? "Shared; the front lot's driveway must be new or relocated" : "Not shared; the front house parks outside the pole", "cond", "", q("shared_driveway"));
      } else {
        var sml = S.mode === "small", nA = EXc() ? "lot with the existing house" : "first lot", nB = EXc() ? "new lot" : "second lot", NA = cap1(nA), NB = cap1(nB);
        var srcS = function (k) { return sml ? q("small_lot_" + { area: "min_area", width: "min_width", street: "street_yard", side: "side_yard", rear: "rear_yard" }[k]) : tbl(std.src[k]); };
        var secS = function (k) { return sml ? "Sec. 7.1.2C.2" : secOf(std.src[k]); };
        row(C, "la", "Lot area, " + nA, secS("area"), sf(Rn.area) + " minimum", sf(C.lotA), ok(ge(C.lotA, Rn.area)), NA + " is " + sf(C.lotA) + "; " + sf(Rn.area) + " required", srcS("area"));
        row(C, "lb", "Lot area, " + nB, secS("area"), sf(Rn.area) + " minimum", sf(C.lotB), ok(ge(C.lotB, Rn.area)), NB + " is " + sf(C.lotB) + "; " + sf(Rn.area) + " required", srcS("area"));
        row(C, "wa", "Lot width, " + nA, secS("width"), ft(Rn.width) + " minimum", f1(C.widthA) + " ft", ok(ge(C.widthA, Rn.width)), NA + " is " + f1(C.widthA) + " ft wide; " + ft(Rn.width) + " required", srcS("width"));
        row(C, "wb", "Lot width, " + nB, secS("width"), ft(Rn.width) + " minimum", f1(C.widthB) + " ft", ok(ge(C.widthB, Rn.width)), NB + " is " + f1(C.widthB) + " ft wide; " + ft(Rn.width) + " required", srcS("width"));
        if (EXc()) row(C, "xs", "Side yard, existing house to the new line", secS("side"), ft(Rn.side) + " minimum", C.crosses ? "The new line runs through the house" : f1(C.exToSplit) + " ft", ok(!C.crosses && ge(C.exToSplit, Rn.side)), C.crosses ? "The new lot line runs through the existing house" : "Side yard is " + f1(C.exToSplit) + " ft; " + ft(Rn.side) + " required", srcS("side"));
        var yok = C.inNew && ge(C.nStreet, Rn.street) && ge(C.nSide, Rn.side) && ge(C.nRear, Rn.rear);
        row(C, "ns", "Yards, new house (street, side, rear)", secS("street"), Rn.street + ", " + Rn.side + " and " + Rn.rear + " ft minimum", C.inNew ? f1(C.nStreet) + ", " + f1(C.nSide) + " and " + f1(C.nRear) + " ft" : "The new house is outside the " + nB, ok(yok),
          !C.inNew ? "The new house must sit inside the " + nB : (C.nStreet < Rn.street ? "Street yard is " + f1(C.nStreet) + " ft; " + ft(Rn.street) + " required" : C.nSide < Rn.side ? "Side yard is " + f1(C.nSide) + " ft; " + ft(Rn.side) + " required" : "Rear yard is " + f1(C.nRear) + " ft; " + ft(Rn.rear) + " required"),
          sml ? q("small_lot_street_yard") + " " + q("small_lot_side_yard") + " " + q("small_lot_rear_yard") : tbl(std.src.street) + " " + src(std.src.side) + " " + src(std.src.rear));
        if (C.geo.house2) {
          var yok2 = C.inA && ge(C.aStreet, Rn.street) && ge(C.aSide, Rn.side) && ge(C.aRear, Rn.rear);
          row(C, "ns2", "Yards, new house on the " + nA + " (street, side, rear)", secS("street"), Rn.street + ", " + Rn.side + " and " + Rn.rear + " ft minimum", C.inA ? f1(C.aStreet) + ", " + f1(C.aSide) + " and " + f1(C.aRear) + " ft" : "No room on the " + nA, ok(yok2),
            !C.inA ? "A new house does not fit on the " + nA : "A yard on the " + nA + " is under the minimum", sml ? q("small_lot_street_yard") : tbl(std.src.street));
        }
        if (Rn.total != null) {
          if (C.exTotal != null) row(C, "st1", "Side yards in total, existing house", secOf(std.src.total), ft(Rn.total) + " minimum", f1(C.exTotal) + " ft", ok(ge(C.exTotal, Rn.total)), "Existing house side yards total " + f1(C.exTotal) + " ft; " + ft(Rn.total) + " required", tbl(std.src.total));
          row(C, "st2", "Side yards in total, new house", secOf(std.src.total), ft(Rn.total) + " minimum", C.inNew ? f1(C.newTotal) + " ft" : "Outside the " + nB, ok(C.inNew && ge(C.newTotal, Rn.total)), "New house side yards total " + f1(C.newTotal) + " ft; " + ft(Rn.total) + " required", tbl(std.src.total));
        }
        if (sml) {
          var fp = S.house.w * S.house.d;
          row(C, "smf", "House footprint, Small Lot Option", (Q.small_lot_footprint_cap || {}).s || "Sec. 7.1.2C.3", f0(sm.footprint) + " sf maximum", sf(fp), ok(fp <= sm.footprint), "Footprint is " + sf(fp) + "; " + f0(sm.footprint) + " sf allowed", q("small_lot_footprint_cap"));
          row(C, "smh", "Heated area and height, Small Lot Option", (Q.small_lot_house_cap || {}).s || "Sec. 7.1.2C.3", f0(sm.heated) + " heated sf maximum; 2 stories or 32 ft, whichever is less", f0(S.heated) + " heated sf, " + S.stories + (S.stories === 1 ? " story, " : " stories, ") + S.height + " ft", ok(S.heated <= sm.heated && S.stories <= 2 && S.height <= 32), "The house is larger than the Small Lot Option allows", q("small_lot_house_cap"));
          row(C, "smp", "Small Lot Option noted on the recorded plat", (Q.small_lot_plat || {}).s || "Sec. 7.1.2C.5", "Required", "Added when the plat is recorded", "cond", "", q("small_lot_plat"));
          row(C, "smt", "Trees and a sustainable feature", "Sec. 7.1.2C.4", "One canopy and one understory tree, plus one approved sustainable feature", "Chosen during design", "cond", "", q("small_lot_trees") + " " + q("sustainable_feature").replace(/ [123],/g, ","));
        }
      }
      if (C.site) {                                  // driveways and parking (Sec. 10.2 to 10.4; Sec. 6.8.4 on infill lots)
        var st = C.site, want = S.parking, homes = st.homes.length === 2 ? "each new house" : "the new house";
        var pkSec = PK.compact ? ((Q.parking_max_compact || {}).s || "Sec. 10.3.1B.6") : "Sec. 10.3.1A.4 and 10.3.1B.1";
        var pkNeed = "No minimum; up to " + PK.max + " per home" + (PK.compact ? "" : " (" + PK.pct + "% of " + PK.rate + ")");
        row(C, "pk", "Parking spaces", pkSec, pkNeed, st.fit >= want ? want + " per home, " + homes : "Only " + st.fit + " of " + want + " fit", want > PK.max || st.fit < want ? "fail" : "pass",
          want > PK.max ? "Up to " + PK.max + " spaces per home are allowed" : "Only " + st.fit + " of " + want + " parking spaces fit on the lot", (PK.compact ? q("parking_max_compact") : q("parking_rate") + " " + q("parking_max_tiers")) + " " + q("parking_fraction"));
        if (want > 0) row(C, "pks", "Parking space size", (Q.parking_space_size || {}).s || "Sec. 10.4.2A.1a(1)", "8 ft 6 in by 18 ft minimum", "Drawn 8 ft 6 in by 18 ft", "pass", "", q("parking_space_size"));
        row(C, "dw", "Driveway width", PK.infill ? (Q.infill_vua_width || {}).s || "Sec. 6.8.4A.2" : (Q.driveway_max_width || {}).s || "Sec. 10.2.3A.2",
          PK.infill ? PK.driveMax + " ft maximum (infill lot)" : PK.driveMax + " ft maximum in front of the house", "Drawn " + PK.drive + " ft wide", PK.drive <= PK.driveMax ? "pass" : "fail", "The driveway is wider than " + PK.driveMax + " ft",
          PK.infill ? q("infill_vua_width") + " " + q("infill_vua_extra") : q("driveway_max_width"));
        row(C, "dp", "Driveway, parking and walk placement", "Lotline drawing check", "On the home's own lot and clear of every building", st.ok ? "Inside the lot and clear of buildings" : "Runs into a building", st.ok ? "pass" : "fail", "The driveway runs into a building", q("driveway_parking"));
        var gapsS = st.homes.map(function (hm) { return hm.sideGap; }).filter(function (v) { return v != null; });
        row(C, "da", "Driveway at the street", (Q.driveway_reference || {}).s || "Sec. 10.2.1", "Verify with Durham's Reference Guide for Development (curb cut, corner and side line distances)",
          "Drawn " + PK.drive + " ft wide" + (gapsS.length ? "; " + f1(Math.min.apply(null, gapsS)) + " ft from the nearest side line" : "; down the flag pole") + (D.corner ? "; corner lot" : ""), "review", "", q("driveway_reference"));
        if (st.homes.some(function (hm) { return hm.inBuffer; })) row(C, "dbf", "Driveway in the stream buffer", "Sec. 8.5", "Crossings need Durham's approval", "The driveway crosses the buffer", "review", "", q("stream_buffer_measure"));
        if (PK.infill) {
          row(C, "isy", "Street yard on an infill lot", (Q.infill_street_yard || {}).s || "Sec. 6.8.2A.2a", "Within the range on the block face, 5 ft minimum", "Drawn at " + R().street + " ft; check the neighbors", "review", "", q("infill_street_yard"));
          row(C, "itr", "Tree on an infill lot", (Q.infill_tree || {}).s || "Sec. 6.8.2C", "One canopy or understory tree on each lot", "Chosen during design", "cond", "", q("infill_tree"));
        }
      }
      if (SETG && D.site.setback_on_lot > 1) {
        var hg = G.polygon(C.geo.newHouse), dd = hg.distance(SETG), inBuf = hg.intersects(SETG);
        var bw = D.site.buffer;
        row(C, "buf", "New house outside the stream buffer and setback", "Sec. 8.5.4 and 8.5.9C", bw.w + " ft buffer plus a 10 ft setback", inBuf ? "Inside the buffer or setback" : f1(dd) + " ft clear", inBuf ? "fail" : "pass", "The new house is inside the stream buffer or its 10 ft setback",
          q("stream_buffer_measure") + " " + q("buffer_setback"));
      }
      var wsc = D.site.watershed_code;
      if (wsc && /^(F\/J-B|E-B)/.test(wsc)) {
        var imp = C.impMax <= 24 ? "pass" : C.impMax <= 70 ? "review" : "fail";
        row(C, "imp", "Impervious surface, " + wsc + " watershed overlay", "Sec. 8.7.2B", "24% (low density) or 70% (high density)",
          C.mode === "flag" ? f1(C.impHouse) + "% for the house; up to " + f1(C.impMax) + "% with a paved pole" : f1(C.impHouse) + "% for the house",
          imp, "Impervious surface would be " + f1(C.impMax) + "%, over the 70% limit", q("watershed_impervious") + " " + q("watershed_fjb_eb_limits"));
      }
      if (C.newToLines <= 5.0 + 1e-9) C.fire.push("new house " + f1(C.newToLines) + " ft from a lot line");
      if (EXc() && C.exToNewLines <= 5.0 + 1e-9) C.fire.push("existing house " + f1(Math.max(0, C.exToNewLines)) + " ft from a new lot line");
      if (C.fire.length) row(C, "fire", "Fire separation (building code)", "NC Residential Code R302.1", "Walls within 5 ft of a lot line need a fire rating", cap1(C.fire.join("; ")), "review", "", "");
      if (C.shedsPole) C.notes.push("A shed or accessory building sits in the pole's path and would need to be removed.");
      if (C.site && C.mode !== "flag" && C.site.homes.some(function (hm) { return hm.drive.some(function (r) { return SHEDS.some(function (q) { return polyDist(q, r) === 0; }); }); })) C.notes.push("A shed or accessory building sits on the new driveway and would need to be removed.");
      if (C.shedsHouse) C.notes.push("A shed or accessory building overlaps the new house and would need to be removed.");
      if (C.shedsLine) C.notes.push("A shed or accessory building sits on the new lot line and would need to be removed.");
    }

    // ── map ────────────────────────────────────────────────────────────────────────────────────────────────────────
    var W2 = W + "/", EXPORT = "/MapServer/export?bboxSR=3857&imageSR=3857&format=png32&transparent=true&dpi=96&f=image&layers=show:";
    var mapEl = $("#lr-map");
    var map = new SvgMap(mapEl, {
      minZoom: 14, maxZoom: 22, base: UI.base,
      bases: { street: { url: null, attribution: "Street map: City of Durham" }, aerial: { url: W2 + "Rasters/Ortho2025/MapServer/tile/{z}/{y}/{x}", maxzoom: 20, attribution: "2025 aerial: City of Durham" } },
      overlays: [{ id: "base-imp", url: W2 + "CachedServices/Impervious_Surfaces" + EXPORT + "0", visible: UI.base !== "aerial", base: true },
                 { id: "base-roads", url: W2 + "CartographicServices/Roads" + EXPORT + "0", visible: UI.base !== "aerial", base: true }]
        .concat(MORE.map(function (L) { return { id: "r-" + L.id, url: W2 + L.svc + EXPORT + L.show, visible: false }; })),
      cursors: { move: "move", rot: "crosshair", line: "ns-resize", split: "ew-resize" },
      onDragStart: function (k, lngLat) { dragStart(k, lngLat); }, onDrag: function (lngLat) { dragMove(lngLat); }, onDragEnd: function () { drag = null; }
    });
    ACTIVE_MAP = { map: map, el: mapEl };
    function fc(list) { return { type: "FeatureCollection", features: list }; }
    function poly(r, props) { var c = r.map(ll); c.push(c[0]); return { type: "Feature", properties: props || {}, geometry: { type: "Polygon", coordinates: [c] } }; }
    function line(pts, props) { return { type: "Feature", properties: props || {}, geometry: { type: "LineString", coordinates: pts.map(ll) } }; }
    function pt(p, props) { return { type: "Feature", properties: props || {}, geometry: { type: "Point", coordinates: ll(p) } }; }
    [["parcels", "parcels", "line", { color: INK, width: 1, opacity: 0.5 }],
     ["water", "water", "fill", { color: WATER, opacity: 0.18, outline: WATER, width: 1.5 }],
     ["buffers", "buffers", "fill", { color: WATER, opacity: 0.07, outline: WATER, width: 2, dash: "8 5" }],
     ["setback", "setback", "line", { color: WATER, width: 1.4, dash: "2 4" }],
     ["streams", "streams", "line", { color: WATER, width: 3, casing: true }],
     ["bldgs", "bldgs", "line", { color: INK, width: 1, opacity: 0.45 }],
     ["yards", "yards", "fill", { color: YARD, opacity: 0.12 }],
     ["envelope", "envelope", "fill", { color: BLUE, opacity: 0.0, outline: BLUE, width: 1.6, dash: "5 3" }],
     ["drive", "drive", "fill", { color: PAVE, opacity: 0.42, outline: PAVE, width: 1 }],
     ["walk", "walk", "fill", { color: PAVE, opacity: 0.25, outline: PAVE, width: 0.8 }],
     ["spaces", "spaces", "line", { color: INK, width: 1.5 }],
     ["exist", "exist", "fill", { color: INK, opacity: 0.12, outline: INK, width: 2 }],
     ["gone", "gone", "line", { color: INK, width: 1.5, dash: "3 3" }],
     ["sheds", "sheds", "fill", { color: INK, opacity: 0.04, outline: INK, width: 1.5, dash: "5 3" }],
     ["pole", "pole", "fill", { color: BLUE, opacity: 0.06, outline: BLUE, width: 1.6, dash: "4 3" }],
     ["lot", "lot", "line", { color: INK, width: 3, casing: true }],
     ["fail", "fail", "line", { color: RED, width: 4, casing: true }],
     ["newline", "newline", "line", { color: BLUE, width: 3.5, dash: "10 6", casing: true }], ["newline-hit", "newline", "line", { color: "#000", width: 22, opacity: 0.001 }, true, "line"],
     ["split", "split", "line", { color: BLUE, width: 3.5, dash: "10 6", casing: true }], ["split-hit", "split", "line", { color: "#000", width: 22, opacity: 0.001 }, true, "split"],
     ["newhouse", "newhouse", "fill", { color: "prop", opacity: 0.15, outline: "prop", width: 2.5 }, true, "move"],
     ["house2", "house2", "fill", { color: "prop", opacity: 0.15, outline: "prop", width: 2.5 }],
     ["dims", "dims", "line", { color: INK, width: 1.4, casing: true }],
     ["handle", "handle", "circle", { color: BLUE, fill: "#fff", radius: 7, width: 3 }, true, "rot"]
    ].forEach(function (a) { map.addLayer({ id: a[0], source: a[1], type: a[2], paint: a[3], visible: true, drag: a[5] }); });
    function bboxLL(r, pd) {
      var b = bounds(r), c = [[b[0] - pd, b[1] - pd], [b[2] + pd, b[1] - pd], [b[2] + pd, b[3] + pd], [b[0] - pd, b[3] + pd]].map(ll);
      var xs = c.map(function (p) { return p[0]; }), ys = c.map(function (p) { return p[1]; });
      return [[Math.min.apply(null, xs), Math.min.apply(null, ys)], [Math.max.apply(null, xs), Math.max.apply(null, ys)]];
    }
    // Durham's parcel layer (as Durham's own server gave it, in lon/lat) vs the outline measured here
    (function () {
      map.setData("parcels", D.parcels);
      var el = $("#lr-parcel-badge"), me = (D.parcels.features || []).filter(function (f) { return f.properties.PIN === D.parcel.pin; })[0];
      if (!me) { if (el) el.remove(); return; }
      var pts = me.geometry.coordinates[0].map(fr);
      var d1 = Math.max.apply(null, pts.map(function (p) { return Math.min.apply(null, edges(LOT).map(function (e) { return ptSeg(p, e[0], e[1]); })); }));
      var d2 = Math.max.apply(null, LOT.map(function (p) { return Math.min.apply(null, edges(pts).map(function (e) { return ptSeg(p, e[0], e[1]); })); }));
      var dd = Math.max(d1, d2);
      el.className = "lr-mapnote " + (dd < 0.5 ? "ok" : "bad");
      el.textContent = dd < 0.5 ? "Lot outline matches Durham's parcel layer to " + (dd * 12).toFixed(2) + " in." : "Lot outline differs from Durham's parcel layer by " + f1(dd) + " ft. Do not rely on this drawing.";
    })();
    map.setData("streams", fc(D.streams.map(function (c) { return line(c); })));
    map.setData("water", fc(D.water.map(function (r) { return poly(r); })));
    map.setData("buffers", fc(D.buffers.map(function (r) { return poly(r); })));
    map.setData("setback", fc(D.setback.map(function (r) { var c = r.slice(); c.push(r[0]); return line(c); })));
    map.setData("lot", fc([poly(LOT)]));
    map.setData("exist", fc(EXc() ? [poly(EXc())] : []));
    map.setData("sheds", fc(SHEDS.map(function (r) { return poly(r); })));
    map.setData("bldgs", fc(D.bldgs.map(function (r) { return poly(r); })));
    function applyLayers() {
      GROUPS.forEach(function (g) { g.layers.forEach(function (id) { map.setVisible(id, !!UI[g.id]); }); });
      $$("[data-lr-layer]").forEach(function (b) { b.setAttribute("aria-pressed", String(!!UI[b.getAttribute("data-lr-layer")])); });
    }
    var drag = null;
    function bufferLabel() {             // the buffer width, written once on the buffer edge nearest the lot
      if (!D.buffers.length || !UI.stream || !D.site.buffer) return;
      var c = bounds(LOT), mid = [(c[0] + c[2]) / 2, (c[1] + c[3]) / 2], best = null;
      D.buffers.forEach(function (ring) { ring.forEach(function (p) { var dd = Math.hypot(p[0] - mid[0], p[1] - mid[1]); if (!best || dd < best[0]) best = [dd, p]; }); });
      if (best) map.label(ll(best[1]), D.site.buffer.w + " ft buffer", "water");
    }
    function topY(r, x) { var ys = []; edges(r).forEach(function (e) { var a = e[0], b = e[1]; if ((a[0] - x) * (b[0] - x) <= 0 && a[0] !== b[0]) ys.push(a[1] + (x - a[0]) * (b[1] - a[1]) / (b[0] - a[0])); }); return ys.length ? Math.max.apply(null, ys) : LB[3]; }
    function measure(C, dims, bad) {          // dimension lines and labels in feet, all measured on the frame (State Plane feet)
      var lab = function (p, t, cls) { map.label(ll(p), t, cls || "dim"); };
      var lots = C.mode === "flag" ? [["Front lot", C.geo.front[0], C.frontArea], ["Rear lot", C.geo.rear, C.rearArea]] :
        [[cap1(EXc() ? "lot with the existing house" : "first lot"), C.geo.lotA, C.lotA], [cap1(EXc() ? "new lot" : "second lot"), C.geo.lotB, C.lotB]];
      lots.forEach(function (lt) {
        if (!lt[1] || lt[1].length < 3) return;
        var b = bounds(lt[1]), y = b[1] + (b[3] - b[1]) * 0.93, sp = span(lt[1], y), x = sp ? sp[0] + (sp[1] - sp[0]) * 0.3 : (b[0] + b[2]) / 2;
        lab([x, y], lt[0] + ": " + sf(lt[2]), "lot");
      });
      var hs = [[C.geo.newHouse, C.mode === "flag" ? C.geo.rear : C.geo.lotB]];
      if (C.geo.house2) hs.push([C.geo.house2, C.geo.lotA]);
      hs.forEach(function (p) {
        var h = p[0], r = p[1], hb = bounds(h), cx = (hb[0] + hb[2]) / 2, cy = (hb[1] + hb[3]) / 2;
        lab([cx, cy], f0(hb[2] - hb[0]) + " x " + f0(hb[3] - hb[1]) + " ft", "house");
        var y0 = streetY(r, cx), y1 = topY(r, cx), sp = span(r, cy), xx = cx + (hb[2] - hb[0]) * 0.25;
        if (C.mode !== "flag" && y0 < hb[1]) { dims.push(line([[xx, y0], [xx, hb[1]]])); lab([xx, (y0 + hb[1]) / 2], f1(hb[1] - y0) + " ft"); }
        if (y1 > hb[3]) { dims.push(line([[cx, hb[3]], [cx, y1]])); lab([cx, (hb[3] + y1) / 2], f1(y1 - hb[3]) + " ft"); }
        if (sp) {
          if (sp[0] < hb[0]) { dims.push(line([[sp[0], cy], [hb[0], cy]])); lab([(sp[0] + hb[0]) / 2, cy], f1(hb[0] - sp[0]) + " ft"); }
          if (sp[1] > hb[2]) { dims.push(line([[hb[2], cy], [sp[1], cy]])); lab([(hb[2] + sp[1]) / 2, cy], f1(sp[1] - hb[2]) + " ft"); }
        }
      });
      (C.site ? C.site.homes : []).forEach(function (hm, i) {
        if (hm.spaces.length && i === 0) { var b = bounds(hm.spaces[0]); lab([(b[0] + b[2]) / 2, (b[1] + b[3]) / 2], "8.5 x 18", "pk"); }
      });
    }
    function draw() {
      var C = calc(); keep.C = C;
      map.clearLabels();
      var bad = function (id) { return C.rows.some(function (r) { return r.id === id && r.status === "fail"; }); };
      var set = function (s, f) { map.setData(s, f); };
      var fails = [], dims = [];
      set("envelope", fc((C.geo.envelope || []).map(function (r) { return poly(r); })));
      set("yards", fc((C.geo.yards || []).map(function (rr) { return { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: rr.map(function (r) { return r.map(ll); }) } }; })));
      var homes = C.site ? C.site.homes : [];
      set("drive", fc(homes.reduce(function (a, hm) { return a.concat(hm.drive.map(function (r) { return poly(r); })); }, [])));
      set("walk", fc(homes.reduce(function (a, hm) { return a.concat(hm.walk.map(function (r) { return poly(r); })); }, [])));
      set("spaces", fc(homes.reduce(function (a, hm) { return a.concat(hm.spaces.map(function (r) { var c = r.slice(); c.push(r[0]); return line(c); })); }, [])));
      set("exist", fc(EXc() ? [poly(EXIST)] : []));
      set("gone", fc(EXIST && !EXc() ? [line(EXIST.concat([EXIST[0]]))] : []));
      set("house2", fc(C.geo.house2 ? [poly(C.geo.house2, { c: C.rows.some(function (r) { return r.id === "ns2" && r.status === "fail"; }) ? RED : BLUE })] : []));
      if (S.mode === "none") {
        ["pole", "split", "newline", "newhouse", "handle"].forEach(function (k) { set(k, fc([])); });
      } else {
        var houseBad = C.rows.some(function (r) { return ["fs", "ns", "buf", "smf", "st2"].indexOf(r.id) >= 0 && r.status === "fail"; });
        set("newhouse", fc([poly(C.geo.newHouse, { c: houseBad ? RED : BLUE })]));
        var h = S.house, a = h.rot * Math.PI / 180, hp = [h.cx - Math.sin(a) * (h.d / 2 + 7), h.cy + Math.cos(a) * (h.d / 2 + 7)];
        set("handle", fc([pt(hp)]));
      }
      if (C.mode === "flag") {
        set("pole", fc(C.geo.pole.map(function (r) { return poly(r); }))); set("split", fc([])); set("newline", fc([line(C.geo.newLine)]));
        if (bad("fa") || bad("fw")) C.geo.front.forEach(function (r) { fails.push(poly(r)); }); if (bad("ra") || bad("rw")) fails.push(poly(C.geo.rear));
        if (bad("sy")) C.geo.pole.forEach(function (r) { fails.push(poly(r)); });
        if (UI.meas) {              // measurements only when asked for (Ash: no text on the plan by default)
          var exB = bounds(EXc()), mx = (exB[0] + exB[2]) / 2;
          dims.push(line([[mx, exB[3]], [mx, S.lineY]])); map.label(ll([mx, (exB[3] + S.lineY) / 2]), f1(C.rearYard) + " ft", bad("ry") ? "bad" : "");
          var py = Math.min(S.lineY * 0.42, S.lineY - 6), sx = sideX(py, S.poleSide), sg = S.poleSide === "left" ? 1 : -1;
          if (sx != null) { dims.push(line([[sx, py], [sx + sg * pole(S.poleW, S.poleSide, S.lineY).hAt(py), py]])); map.label(ll([sx + sg * S.poleW / 2, py - 5]), S.poleW + " ft", ""); }
          var gy = (exB[1] + exB[3]) / 2, ex2 = S.poleSide === "left" ? exB[0] : exB[2], gx = sideX(gy, S.poleSide);
          if (C.gap > 0 && gx != null) { var px = gx + sg * S.poleW; dims.push(line([[ex2, gy], [px, gy]])); map.label(ll([(ex2 + px) / 2, gy + 4]), f1(C.gap) + " ft", bad("sy") ? "bad" : ""); }
        }
      } else if (C.mode === "side" || C.mode === "small") {
        set("pole", fc([])); set("newline", fc([])); set("split", fc([line(C.geo.split)]));
        if (bad("la") || bad("wa")) fails.push(poly(C.geo.lotA)); if (bad("lb") || bad("wb")) fails.push(poly(C.geo.lotB));
        if (UI.meas && EXc()) { var eb = bounds(EXc()), gy2 = (eb[1] + eb[3]) / 2, ex3 = Math.abs(eb[0] - S.split) < Math.abs(eb[2] - S.split) ? eb[0] : eb[2];
          if (!C.crosses) { dims.push(line([[ex3, gy2], [S.split, gy2]])); map.label(ll([(ex3 + S.split) / 2, gy2 + 4]), f1(C.exToSplit) + " ft", bad("xs") ? "bad" : ""); } }
      }
      if (UI.meas && S.mode !== "none") measure(C, dims, bad);
      set("fail", fc(fails)); set("dims", fc(UI.meas ? dims : []));
      bufferLabel();
      applyLayers();
      map.render();
      panel(C); table(C); summaryLive(C);
    }

    // ── panels ─────────────────────────────────────────────────────────────────────────────────────────────────────
    function isProposed() { var p = D.proposed; return JSON.stringify([S.mode, S.poleW, S.poleSide, S.lineY, S.shared, S.house, S.heated, S.stories, S.height, S.split]) === JSON.stringify([p.mode, p.poleW, p.poleSide, p.lineY, p.shared, p.house, p.heated, p.stories, p.height, p.split]); }
    function table(C) {
      var tb = $("#lr-req tbody"); if (!tb) return;
      tb.innerHTML = C.rows.map(function (r) {
        return '<tr class="' + r.status + '"><td class="lr-req-name"><b>' + esc(r.req) + "</b>" +
          (r.quote ? '<details class="lr-udo"><summary><span class="lr-sec">' + esc(r.sec) + '</span><span class="lr-udo-l">UDO text</span></summary><p>' + esc(r.quote) + "</p></details>" : '<span class="lr-sec">' + esc(r.sec) + "</span>") +
          (r.status === "fail" ? '<span class="lr-why">' + esc(r.why) + ".</span>" : "") + "</td><td>" + esc(r.need) + "</td><td>" + esc(r.have) + '</td><td class="nw">' + pill(r.status) + "</td></tr>";
      }).join("");
      var n = C.rows.filter(function (r) { return r.status === "fail"; }).length, rv = C.rows.filter(function (r) { return r.status === "review"; }).length;
      $("#lr-req-state").innerHTML = isProposed() ? "Showing the proposed layout." : "Showing your changes. <button type='button' class='lr-lnk' data-lr-reset>Reset to the proposed layout</button>";
      $("#lr-req-count").innerHTML = n ? pill("fail", n + (n > 1 ? " rules not met" : " rule not met")) : rv ? pill("review", rv + " to review") : pill("pass", "All rules met");
    }
    function panel(C) {                     // the layout's status; every number is in the Requirements table below
      var box = $("#lr-live"); if (!box || S.mode === "none") return;
      var n = C.issues.length;
      box.innerHTML = '<div class="lr-live-h">' + (n ? pill("fail", n + (n > 1 ? " rules not met" : " rule not met")) : pill("pass", "Meets the screened rules")) +
        '<span class="lr-k">' + esc({ flag: "Flag lot", side: "Side by side split", small: "Small Lot Option split" }[S.mode]) + "</span></div>" +
        (n ? '<ul class="lr-iss">' + C.issues.map(function (i) { return "<li>" + esc(i) + ".</li>"; }).join("") + "</ul>" : "") +
        (C.fire.length ? '<p class="lr-note">Walls within 5 ft of a lot line need a fire rating (NC Residential Code R302.1). Confirm with the designer.</p>' : "") +
        C.notes.map(function (t) { return '<p class="lr-note">' + esc(t) + "</p>"; }).join("");
      sync();
    }
    function summaryLive(C) {                // the summary follows the proposed layout only
      if (!isProposed() || keep.summaryDone) return;
      keep.summaryDone = true; keep.C0 = C;
      var el = $("#lr-summary"); if (el) el.innerHTML = summaryHTML(D, C);
    }
    // ── controls ───────────────────────────────────────────────────────────────────────────────────────────────────
    function setv(sel, v) { var e = $(sel); if (e && document.activeElement !== e) e.value = Math.round(v * 10) / 10; }
    function sync() {
      $$("[data-lr-mode]").forEach(function (b) { b.setAttribute("aria-pressed", String(b.getAttribute("data-lr-mode") === S.mode)); });
      $$("[data-pw]").forEach(function (b) { b.setAttribute("aria-pressed", String(+b.dataset.pw === S.poleW)); });
      $$("[data-ps]").forEach(function (b) { b.setAttribute("aria-pressed", String(b.dataset.ps === S.poleSide)); b.textContent = compass(b.dataset.ps); });
      $$("[data-sh]").forEach(function (b) { b.setAttribute("aria-pressed", String((b.dataset.sh === "1") === S.shared)); });
      $$("[data-pk]").forEach(function (b) { b.setAttribute("aria-pressed", String(+b.dataset.pk === S.parking)); });
      $$("[data-rx]").forEach(function (b) { b.setAttribute("aria-pressed", String((b.dataset.rx === "1") === !!S.removeEx)); b.disabled = b.dataset.rx === "1" && S.mode === "flag"; b.title = b.disabled ? "A flag lot keeps the existing house on the front lot" : ""; });
      setv("#lr-in-line", S.lineY - LB[1]); setv("#lr-rg-line", S.lineY - LB[1]);
      setv("#lr-in-split", S.split - LB[0]); setv("#lr-rg-split", S.split - LB[0]);
      setv("#lr-in-w", S.house.w); setv("#lr-in-d", S.house.d); setv("#lr-in-rot", S.house.rot);
      setv("#lr-in-heated", S.heated); setv("#lr-in-stories", S.stories); setv("#lr-in-height", S.height);
      $$("[data-lr-flag]").forEach(function (e) { e.hidden = S.mode !== "flag"; });
      $$("[data-lr-side]").forEach(function (e) { e.hidden = S.mode !== "side" && S.mode !== "small"; });
      var cb = $("#lr-capbox"); if (cb) cb.hidden = !((S.mode === "flag" && reduced()) || S.mode === "small");
    }
    function capv(name, v) {
      var msg = $("#lr-cap-msg"), lim = null;
      if (S.mode === "flag" && reduced()) lim = { heated: RU.cap, stories: RU.capStories, height: RU.capHeight }[name];
      if (S.mode === "small") lim = { heated: sm.heated, stories: 2, height: 32 }[name];
      if (msg && lim != null && v > lim) { msg.textContent = "The maximum here is " + f0(lim) + { heated: " heated sf.", stories: " stories.", height: " ft." }[name]; msg.hidden = false; return lim; }
      if (msg) msg.hidden = true;
      return v;
    }
    function num(sel, fn) { var e = $(sel); if (e) e.addEventListener("input", function () { var v = parseFloat(this.value); if (!isNaN(v)) { fn(v); draw(); } }); }
    function bindControls() {
      $$("[data-lr-mode]").forEach(function (b) { b.addEventListener("click", function () { if (!b.disabled) switchMode(b.getAttribute("data-lr-mode")); }); });
      $$("[data-pw]").forEach(function (b) { b.addEventListener("click", function () { if (b.disabled) return; S.poleW = +b.dataset.pw; S.heated = capv("heated", S.heated); S.stories = capv("stories", S.stories); S.height = capv("height", S.height); draw(); }); });
      $$("[data-ps]").forEach(function (b) { b.addEventListener("click", function () { S.poleSide = b.dataset.ps; draw(); }); });
      $$("[data-sh]").forEach(function (b) { b.addEventListener("click", function () { S.shared = b.dataset.sh === "1"; draw(); }); });
      $$("[data-pk]").forEach(function (b) { b.addEventListener("click", function () { S.parking = +b.dataset.pk; sync(); draw(); }); });
      $$("[data-rx]").forEach(function (b) { b.addEventListener("click", function () { if (b.disabled) return; S.removeEx = b.dataset.rx === "1"; sync(); draw(); }); });
      var lineMin = EXIST ? Math.ceil(bounds(EXIST)[3] - LB[1]) : 20, lineMax = Math.floor(LB[3] - LB[1] - 20);
      ["#lr-in-line", "#lr-rg-line"].forEach(function (s) { var e = $(s); if (!e) return; e.min = lineMin; e.max = lineMax; num(s, function (v) { S.lineY = LB[1] + Math.max(lineMin, Math.min(lineMax, v)); }); });
      ["#lr-in-split", "#lr-rg-split"].forEach(function (s) { var e = $(s); if (!e) return; e.min = 5; e.max = Math.floor(LB[2] - LB[0] - 5); num(s, function (v) { S.split = LB[0] + v; }); });
      num("#lr-in-w", function (v) { S.house.w = Math.max(10, Math.min(80, v)); });
      num("#lr-in-d", function (v) { S.house.d = Math.max(10, Math.min(80, v)); });
      num("#lr-in-rot", function (v) { var m = ((v % 360) + 360) % 360; S.house.rot = m > 180 ? m - 360 : m; });
      [["#lr-in-heated", "heated"], ["#lr-in-stories", "stories"], ["#lr-in-height", "height"]].forEach(function (p) {
        var e = $(p[0]); if (!e) return;
        e.addEventListener("input", function () { var v = parseFloat(this.value); if (isNaN(v)) return; var c = capv(p[1], v); S[p[1]] = c; if (c !== v) this.value = c; draw(); });
      });
      $$("[data-lr-layer]").forEach(function (b) { b.addEventListener("click", function () { var k = b.getAttribute("data-lr-layer"); UI[k] = !UI[k]; saveUI(); draw(); }); });
      $$("[data-base]").forEach(function (b) { b.addEventListener("click", function () { base(b.dataset.base === "aerial"); }); });
      var mb = $("#lr-meas"); if (mb) mb.addEventListener("click", function () { UI.meas = !UI.meas; saveUI(); mb.setAttribute("aria-pressed", String(UI.meas)); draw(); });
      $$("[data-more]").forEach(function (c) { c.addEventListener("change", function () { map.setVisible("r-" + c.getAttribute("data-more"), c.checked); }); });
      root.addEventListener("click", function (e) {
        if (e.target.closest("[data-lr-reset]")) reset();
        if (e.target.closest("[data-lr-print]")) { root.querySelectorAll("details").forEach(function (d) { d.open = true; }); setTimeout(function () { window.print(); }, 50); }
      });
    }
    function base(aerial) {
      UI.base = aerial ? "aerial" : "street"; saveUI();
      map.setBase(UI.base);
      map.setVisible("base-imp", !aerial); map.setVisible("base-roads", !aerial);
      map.setPaint("exist", "opacity", aerial ? 0 : 0.12);
      map.setPaint("parcels", "color", aerial ? "#ffffff" : INK); map.setPaint("bldgs", "color", aerial ? "#ffffff" : INK);
      map.render();
      $$("[data-base]").forEach(function (b) { b.setAttribute("aria-pressed", String((b.dataset.base === "aerial") === aerial)); });
    }
    function switchMode(m) {
      if (m === S.mode) return;
      if (m === "flag" && !EXIST) return;
      if (m === "small" && !RU.smallOk) return;
      if (m === "side" || m === "small") {
        if (S.mode === "flag") {
          S._flagHouse = clone(S.house);
          if (!S.sideHouse) {
            var Rn = m === "small" ? sm : std, ex = EXIST ? bounds(EXIST) : [LB[2], 0, LB[2], 0], vacantLeft = (ex[0] + ex[2]) / 2 > S.split, lo = vacantLeft ? LB[0] : S.split, hi = vacantLeft ? S.split : LB[2];
            S.sideHouse = { cx: (lo + hi) / 2, cy: LB[1] + Rn.street + S.house.d / 2 + 2, w: S.house.w, d: S.house.d, rot: 0 };
          }
          S.house = clone(S.sideHouse);
        }
      } else { S.sideHouse = clone(S.house); S.house = clone(S._flagHouse || D.proposed.house); if (!S.lineY) S.lineY = Math.min(bounds(EXIST)[3] + std.rear, LB[3] - 20); }
      S.mode = m; draw();
    }
    function reset() { Object.keys(S).forEach(function (k) { delete S[k]; }); Object.assign(S, clone(D.proposed)); var cm = $("#lr-cap-msg"); if (cm) cm.hidden = true; draw(); }
    function dragStart(kind, lngLat) { drag = { kind: kind, p0: fr(lngLat), h0: clone(S.house), y0: S.lineY, s0: S.split }; }
    function dragMove(lngLat) {
      if (!drag) return;
      var p = fr(lngLat), dx = p[0] - drag.p0[0], dy = p[1] - drag.p0[1];
      if (drag.kind === "move") { S.house.cx = Math.round((drag.h0.cx + dx) * 10) / 10; S.house.cy = Math.round((drag.h0.cy + dy) * 10) / 10; }
      if (drag.kind === "rot") S.house.rot = Math.round(Math.atan2(-(p[0] - S.house.cx), p[1] - S.house.cy) * 180 / Math.PI);
      if (drag.kind === "line") { var lo = EXIST ? bounds(EXIST)[3] : 20, hi = LB[3] - 20; S.lineY = Math.round(Math.max(lo, Math.min(hi, drag.y0 + dy)) * 10) / 10; }
      if (drag.kind === "split") S.split = Math.round(Math.max(LB[0] + 5, Math.min(LB[2] - 5, drag.s0 + dx)) * 10) / 10;
      draw();
    }
    // ── layout options: presets and "describe what you want" (plain code; every option is checked by calc()) ──────
    function trial(st) {                      // calc() for a layout without touching the page
      var save = clone(S); Object.keys(S).forEach(function (k) { delete S[k]; }); Object.assign(S, clone(save), st);
      var C2; try { C2 = calc(); } finally { Object.keys(S).forEach(function (k) { delete S[k]; }); Object.assign(S, save); }
      return C2;
    }
    function rulesFor(m) { return m === "small" ? sm : std; }
    function flagYards() { return { street: std.side, side: std.side, rear: std.side }; }
    function yardsWith(base, y) { return !y ? base : { street: Math.max(base.street, y.street || 0), side: Math.max(base.side, y.side || 0), rear: Math.max(base.rear, y.rear || 0) }; }
    function houseFor(st, w, d, y) {          // where the new house goes for a candidate layout
      if (st.mode === "flag") { var fy = flagYards(), m = y ? Math.max(fy.side, y.street || 0, y.side || 0, y.rear || 0) : fy.side; return placeOn(clip(LOT, "y", st.lineY, true), { street: m, side: m, rear: m }, w, d); }
      var Lf = clip(LOT, "x", st.split, false), Rt = clip(LOT, "x", st.split, true);
      var exL = EXIST && !st.removeEx ? EXIST.reduce(function (a, p) { return a + p[0] / EXIST.length; }, 0) < st.split : true;
      return placeOn(exL ? Rt : Lf, yardsWith(rulesFor(st.mode), y), w, d);
    }
    function wishMet(C2, y) {                 // the buyer's own yard wishes (beyond the UDO minimums)
      if (!y) return true;
      if (C2.mode === "flag") return C2.newSetback >= Math.max(y.street || 0, y.side || 0, y.rear || 0) - 0.05;
      var ok1 = C2.nStreet >= (y.street || 0) - 0.05 && C2.nSide >= (y.side || 0) - 0.05 && C2.nRear >= (y.rear || 0) - 0.05;
      return ok1 && (!C2.geo.house2 || (C2.aStreet >= (y.street || 0) - 0.05 && C2.aSide >= (y.side || 0) - 0.05 && C2.aRear >= (y.rear || 0) - 0.05));
    }
    function margins(C2, st) {
      var Rn = rulesFor(st.mode), m = [];
      var add = function (t, v, u) { if (v != null && isFinite(v)) m.push({ t: t, v: v, u: u }); };
      if (C2.mode === "flag") {
        add("front lot area", C2.frontArea - std.area, "sf"); add("rear lot area", C2.rearArea - std.area, "sf"); add("rear lot width", C2.rearWidth - std.width, "ft");
        add("front lot width", C2.frontWidth - (st.poleW < RU.poleStd ? RU.frontFlag : (std.flagFront != null ? std.flagFront : std.width)), "ft");
        add("rear yard of the existing house", C2.rearYard - std.rear, "ft"); add("side yard to the pole", C2.gap - std.side, "ft"); add("new house to a lot line", C2.newSetback - std.side, "ft");
      } else {
        add("first lot area", C2.lotA - Rn.area, "sf"); add("second lot area", C2.lotB - Rn.area, "sf"); add("first lot width", C2.widthA - Rn.width, "ft"); add("second lot width", C2.widthB - Rn.width, "ft");
        if (!st.removeEx && EXIST) add("existing house to the new line", C2.exToSplit - Rn.side, "ft");
        add("new house street yard", C2.nStreet - Rn.street, "ft"); add("new house side yard", C2.nSide - Rn.side, "ft"); add("new house rear yard", C2.nRear - Rn.rear, "ft");
        if (C2.geo.house2) { add("first house street yard", C2.aStreet - Rn.street, "ft"); add("first house side yard", C2.aSide - Rn.side, "ft"); add("first house rear yard", C2.aRear - Rn.rear, "ft"); }
      }
      return m.filter(function (x) { return x.u === "sf" ? x.v < RU.margin.sf : x.v < RU.margin.ft; });
    }
    function metrics(C2, st) {
      var fp = st.w * st.d * (C2.geo.house2 ? 2 : 1), exFp = EXIST && !st.removeEx ? area(EXIST) : 0, pave = C2.site ? C2.site.pave : 0;
      if (C2.mode === "flag" && C2.site) pave = C2.site.pave;
      return { legal: C2.issues.length === 0, fails: C2.issues.length, issues: C2.issues, fp: fp, homes: (C2.geo.house2 ? 2 : 1) + (exFp ? 1 : 0), parking: C2.site ? C2.site.fit : 0,
               pave: pave, yard: C2.lotArea - fp - exFp - pave, close: margins(C2, st), minLot: C2.mode === "flag" ? Math.min(C2.frontArea, C2.rearArea) : Math.min(C2.lotA, C2.lotB) };
    }
    var SIZES = [[24, 30], [28, 36], [32, 40], [20, 40]];
    function pool(opts) {                      // every candidate layout this lot allows the screen to draw (two lots)
      var out = [], n = opts.parking;
      var modes = [];
      if (EXIST && opts.remove !== true && D.screened) modes.push(["flag", false]);
      ["side"].concat(RU.smallOk ? ["small"] : []).forEach(function (m) {
        if (opts.remove !== true) modes.push([m, false]);
        if (EXIST && opts.remove !== false) modes.push([m, true]);
      });
      modes.forEach(function (mr) {
        var m = mr[0], Rn = rulesFor(m);
        (opts.sizes || SIZES).forEach(function (wd) {
          if (m === "small" && wd[0] * wd[1] > sm.footprint) return;
          if (m !== "small" && wd[0] * wd[1] > 1280) return;
          if (m === "flag") {
            var lo = bounds(EXIST)[3] + std.rear, hi = LB[3] - (wd[1] + 2 * std.side);
            var poles = [RU.poleStd].concat(RU.reducedOk ? [RU.poleRed] : []);
            for (var y = lo; y <= hi + 0.01; y += 3) poles.forEach(function (pw) { ["left", "right"].forEach(function (sd) {
              out.push({ mode: "flag", removeEx: false, lineY: Math.round(y * 10) / 10, poleW: pw, poleSide: sd, w: wd[0], d: wd[1], parking: n, shared: false, heated: pw < RU.poleStd ? Math.min(RU.cap, 1200) : 1200 }); }); });
          } else {
            var a = LB[0] + Rn.width - 1, b = LB[2] - Rn.width + 1, step = Math.max(1, (b - a) / 30);
            if (b < a) { a = b = (LB[0] + LB[2]) / 2; }
            for (var x = a; x <= b + 0.01; x += step) out.push({ mode: m, removeEx: mr[1], split: Math.round(x * 10) / 10, w: wd[0], d: wd[1], parking: n, heated: m === "small" ? Math.min(sm.heated, 1200) : 1200 });
          }
        });
      });
      return out;
    }
    function evaluate(c) {
      var st = { mode: c.mode, removeEx: c.removeEx, parking: c.parking, heated: c.heated, stories: 2, height: 26 };
      if (c.mode === "flag") { st.lineY = c.lineY; st.poleW = c.poleW; st.poleSide = c.poleSide; st.shared = false; } else st.split = c.split;
      st.house = houseFor(st, c.w, c.d, c.yards);
      var C2 = trial(st); st.w = c.w; st.d = c.d;
      var m = metrics(C2, st);
      if (c.yards && !wishMet(C2, c.yards)) {
        var got = C2.mode === "flag" ? { street: C2.newSetback, side: C2.newSetback, rear: C2.newSetback } :
          { street: Math.min(C2.nStreet, C2.geo.house2 ? C2.aStreet : 1e9), side: Math.min(C2.nSide, C2.geo.house2 ? C2.aSide : 1e9), rear: Math.min(C2.nRear, C2.geo.house2 ? C2.aRear : 1e9) };
        var yn = { street: "front yard", side: "side yard", rear: "rear yard" };
        m.legal = false; m.wish = true; m.fails += 1;
        m.issues = Object.keys(c.yards).filter(function (k) { return got[k] < c.yards[k] - 0.05; }).map(function (k) {
          return "the " + yn[k] + " comes out at " + f1(got[k]) + " ft with this house and parking (you asked for " + c.yards[k] + " ft)"; }).concat(m.issues);
      }
      return { st: st, C: C2, m: m };
    }
    var PRESETS = [
      { id: "density", name: "Maximum Density", note: "The most legal lots, then the largest houses",
        score: function (e) { return [e.m.homes, e.m.fp, -e.m.close.length, e.st.removeEx ? 0 : 1]; } },
      { id: "balanced", name: "Balanced", note: "Even lots, a good house size and yard",
        score: function (e) { return [e.st.removeEx ? 0 : 1, -e.m.close.length, Math.round(e.m.minLot / 250) + Math.round(e.m.fp / 100) + Math.round(e.m.yard / 1000)]; } },
      { id: "green", name: "Maximum Green Space", note: "The most yard and the least pavement (one parking space)",
        score: function (e) { return [Math.round(e.m.yard), -Math.round(e.m.pave)]; }, parking: 1 },
      { id: "keep", name: "Keep Existing House", note: "A split that keeps the house standing", remove: false,
        score: function (e) { return [-e.m.close.length, Math.round(e.m.minLot / 250) + Math.round(e.m.fp / 100)]; } }
    ];
    function solve(pr, onDone) {               // the best legal layout for a preset, worked out in small steps so the page stays responsive
      if (pr.id === "keep" && !EXIST) { onDone({ none: "There is no existing house on this lot." }); return; }
      var list = pr.list || pool({ parking: pr.parking || S.parking || 2, remove: pr.remove }), i = 0, best = null, closest = null;
      (function step() {
        var t0 = Date.now();
        while (i < list.length && Date.now() - t0 < 40) {
          var e = evaluate(list[i++]);
          if (e.m.legal) { if (!best || better(pr.score(e), best.sc)) best = { e: e, sc: pr.score(e) }; }
          else if (!closest || e.m.fails < closest.m.fails) closest = e;
        }
        if (i < list.length) { setTimeout(step, 0); return; }
        onDone(best ? best.e : { none: closest ? closest.m.issues[0] : "No layout could be drawn on this lot.", closest: closest });
      })();
    }
    function apply(st) {
      Object.keys(S).forEach(function (k) { delete S[k]; }); Object.assign(S, clone(D.proposed), clone(st));
      delete S.w; delete S.d; sync(); draw();
    }
    var OPT = keep.OPT || (keep.OPT = { res: {}, active: null });
    function optRow(pr, e) {
      if (!e) return '<tr><th scope="row">' + esc(pr.name) + '</th><td colspan="6" class="lr-k">Working it out…</td></tr>';
      if (e.none) return '<tr class="fail"><th scope="row">' + esc(pr.name) + '</th><td colspan="6">' + pill("fail", "No legal layout") + " " + esc((pr.id === "keep" ? "With the house kept, the best try still fails: " + e.none.charAt(0).toLowerCase() + e.none.slice(1) : cap1(e.none)).replace(/\.$/, "")) + ".</td></tr>";
      var m = e.m, st = e.st, kind = { flag: "Flag lot, " + st.poleW + " ft pole", side: "Side by side", small: "Small Lot Option" }[st.mode] + (st.removeEx ? ", house removed" : "");
      var close = m.close.length ? m.close.map(function (c) { return c.t + " +" + (c.u === "sf" ? sf(c.v) : f1(c.v) + " ft"); }).join(", ") : "None";
      var same = PRESETS.filter(function (p2) { var r2 = OPT.res[p2.id]; return p2.id !== pr.id && PRESETS.indexOf(p2) < PRESETS.indexOf(pr) && r2 && !r2.none && JSON.stringify(r2.st) === JSON.stringify(st); })[0];
      if (same) kind += " (same as " + same.name + ")";
      return '<tr' + (OPT.active === pr.id ? ' class="on"' : "") + '><th scope="row"><button type="button" class="lr-btn sm" data-lr-preset="' + pr.id + '">' + esc(pr.name) + "</button></th><td>" + esc(kind) +
        "</td><td>2 lots; " + (m.homes === 3 ? "existing house plus 1 new" : m.homes === 2 && !st.removeEx ? "existing house plus 1 new" : m.homes + " new") + ", " + st.w + " x " + st.d + " ft</td><td>" + m.parking + " per home</td><td>" + sf(m.yard) + "</td><td>" + sf(m.pave) + '</td><td class="' + (m.close.length ? "lr-close" : "") + '">' + esc(close) + "</td></tr>";
    }
    function optTable() {
      var tb = $("#lr-cmp tbody"); if (!tb) return;
      tb.innerHTML = PRESETS.map(function (pr) { return optRow(pr, OPT.res[pr.id]); }).join("");
      var nt = $("#lr-opt-note"), d0 = OPT.res.density, kp = OPT.res.keep;
      if (nt) nt.textContent = d0 && !d0.none && d0.st.removeEx && (!kp || kp.none) ? "The summary above screens the lot with the existing house kept. With the house removed, the options here meet every rule screened on this page." : "";
    }
    function runPresets() {
      if (!D.screened || !$("#lr-cmp")) return;
      optTable();
      var k = 0;
      (function next() {
        if (k >= PRESETS.length) return;
        var pr = PRESETS[k++];
        if (OPT.res[pr.id]) { next(); return; }
        solve(pr, function (e) { OPT.res[pr.id] = e; optTable(); next(); });
      })();
    }
    // "Describe what you want": plain regular expressions, no AI. Each field becomes an editable chip.
    var WORDN = { one: 1, two: 2, three: 3, four: 4, five: 5, single: 1 };
    function nOf(t) { return /^\d/.test(t) ? parseFloat(t) : WORDN[t.toLowerCase()]; }
    function parseWish(txt) {
      var t = " " + String(txt || "").toLowerCase().replace(/[\u2013\u2014]/g, "-").replace(/(\d)\s*(?:'|feet|foot)/g, "$1 ft") + " ", w = {}, m, N = "(\\d+(?:\\.\\d+)?|one|two|three|four|five|single)";
      var re = function (src) { return new RegExp(src.replace("N", N)); };
      if ((m = re("N\\s*(?:new\\s+|separate\\s+|buildable\\s+)?lots?\\b").exec(t)) || (m = /split (?:it )?(?:in|into) (\d+|two|three|four)/.exec(t))) w.lots = nOf(m[1]);
      if (/\bflag\b/.test(t)) w.mode = "flag"; else if (/small[\s-]*lot/.test(t)) w.mode = "small"; else if (/side[\s-]*by[\s-]*side|side split/.test(t)) w.mode = "side";
      if (/\b(keep|save|preserve|leave)\b[^.]*\b(house|home)\b|\bexisting (house|home) stays\b/.test(t)) w.keep = "keep";
      if (/\b(tear|knock|demolish|remove|raze|scrape)\b[^.]*\b(house|home|down)\b|\bteardown\b/.test(t) && !/\bkeep\b/.test(t)) w.keep = "remove";
      if ((m = /(\d+(?:\.\d+)?)\s*(?:ft\s*)?(?:x|by)\s*(\d+(?:\.\d+)?)\s*(?:ft)?\s*(?:\w+\s+){0,2}(house|home|footprint|building)?/.exec(t))) { w.w = +m[1]; w.d = +m[2]; }
      if ((m = /(\d[\d,]*)\s*(?:sq\.?\s*ft|sf|square feet|square foot)(?:\s*(heated|footprint))?/.exec(t))) { var v = +m[1].replace(/,/g, ""); if (m[2] === "footprint") w.fp = v; else w.heated = v; }
      if ((m = re("N\\s*(?:-\\s*)?(?:car|parking|off-street)?\\s*(?:parking\\s+)?(?:spaces?|spots?|cars?|garage)\\b").exec(t))) w.parking = nOf(m[1]);
      if (/\bno (?:parking|driveway)\b/.test(t)) w.parking = 0;
      [["rear", "(?:rear|back)"], ["street", "(?:front|street)"], ["side", "side"]].forEach(function (y) {
        var a = new RegExp(y[1] + "\\s*(?:yard|setback)s?\\s*(?:of|at least|minimum|min|>=|:)?\\s*(?:at least\\s*)?(\\d+(?:\\.\\d+)?)\\s*ft").exec(t) || new RegExp("(\\d+(?:\\.\\d+)?)\\s*ft\\s*" + y[1] + "\\s*(?:yard|setback)").exec(t);
        if (a) w[y[0]] = +a[1];
      });
      if ((m = re("N\\s*(?:-\\s*)?stor(?:y|ies|ey)").exec(t))) w.stories = nOf(m[1]);
      if ((m = /(\d+)\s*ft\s*(?:wide\s*)?(?:flag\s*)?pole/.exec(t))) { w.pole = +m[1]; w.mode = "flag"; }
      return w;
    }
    var CHIPS = [["lots", "Lots", "number"], ["mode", "Split", ["", "flag", "side", "small"]], ["keep", "Existing house", ["", "keep", "remove"]], ["w", "House width, ft", "number"], ["d", "House depth, ft", "number"],
                 ["heated", "Heated sf", "number"], ["fp", "Footprint sf", "number"], ["parking", "Parking per home", "number"], ["street", "Front yard, ft", "number"], ["side", "Side yard, ft", "number"],
                 ["rear", "Rear yard, ft", "number"], ["stories", "Stories", "number"], ["pole", "Pole width, ft", "number"]];
    var MODEN = { flag: "Flag lot", side: "Side by side", small: "Small Lot Option", keep: "Keep it", remove: "Remove it", "": "Any" };
    function chipsHTML(w) {
      var on = CHIPS.filter(function (c) { return w[c[0]] != null && w[c[0]] !== ""; });
      return on.map(function (c) {
        var v = w[c[0]], inp = Array.isArray(c[2]) ? '<select data-chip="' + c[0] + '">' + c[2].map(function (o) { return '<option value="' + o + '"' + (o === v ? " selected" : "") + ">" + MODEN[o] + "</option>"; }).join("") + "</select>"
          : '<input data-chip="' + c[0] + '" type="number" step="1" min="0" value="' + esc(v) + '">';
        return '<label class="lr-chip">' + esc(c[1]) + inp + '<button type="button" data-chip-x="' + c[0] + '" aria-label="Remove ' + esc(c[1]) + '">\u00d7</button></label>';
      }).join("");
    }
    function describe(w, done) {               // turn the wishes into a layout: clamp to the UDO, search, explain
      var secOf = function (r) { return r && r.section ? r.section : "Sec. 7.1.2B"; };
      var msgs = [], bad = [], dist = RU.district || "this district";
      var mode = w.mode || null, Rn = rulesFor(mode === "small" ? "small" : "side"), src = mode === "small" ? sm.src || {} : std.src || {};
      var secY = function (k) { return mode === "small" ? "Sec. 7.1.2C.2" : secOf(src[k]); };
      if (w.lots != null && w.lots !== 2) {
        if (w.lots > 2) bad.push(w.lots + " lots: this screen draws two-lot splits. " + w.lots + " standard lots need " + sf(w.lots * std.area) + " here (" + sf(std.area) + " each, " + secOf(std.src.area) + "); this lot is " + sf(area(LOT)) + ". Showing the best two-lot layout instead");
        else bad.push("One lot is the lot as it is today; showing two-lot layouts");
      }
      if (mode === "small" && !RU.smallOk) { bad.push("The Small Lot Option is not allowed here: " + RU.smallWhy); mode = null; }
      if (mode === "flag" && (!EXIST || w.keep === "remove")) { bad.push("A flag lot here keeps the existing house in front (Sec. 6.12.5); " + (EXIST ? "with the house removed, showing side by side lots" : "there is no house") ); mode = null; }
      var yards = {};
      [["street", "Front yard"], ["side", "Side yard"], ["rear", "Rear yard"]].forEach(function (y) {
        if (w[y[0]] == null) return;
        var useSm = mode === "small" || (!mode && RU.smallOk && sm[y[0]] < std[y[0]]);
        var min = mode === "flag" ? std.side : useSm ? sm[y[0]] : std[y[0]], sec = mode === "flag" ? "Sec. 6.12.5B" : useSm ? "Sec. 7.1.2C.2" : secOf(std.src[y[0]]);
        if (w[y[0]] < min) msgs.push(y[1] + " must be " + min + " ft in " + dist + (useSm && mode !== "small" ? " even with the Small Lot Option" : "") + " (" + sec + "); here's the layout with " + min + " ft");
        else yards[y[0]] = w[y[0]];
      });
      var wd = null;
      if (w.w && w.d) wd = [w.w, w.d];
      else if (w.fp) { var sd = Math.sqrt(w.fp / 1.25); wd = [Math.round(sd), Math.round(sd * 1.25)]; }
      else if (w.heated) { var st = w.stories || 2, fp0 = w.heated / st, s2 = Math.sqrt(fp0 / 1.25); wd = [Math.max(16, Math.round(s2)), Math.max(20, Math.round(s2 * 1.25))]; }
      if (wd && (mode === "small") && wd[0] * wd[1] > sm.footprint) { msgs.push("Footprint must be " + f0(sm.footprint) + " sf or less with the Small Lot Option (Sec. 7.1.2C.3); here's the layout with a " + f0(sm.footprint) + " sf house"); var k2 = Math.sqrt(sm.footprint / (wd[0] * wd[1])); wd = [Math.floor(wd[0] * k2), Math.floor(wd[1] * k2)]; }
      var heated = w.heated || 1200;
      if (mode === "small" && heated > sm.heated) { msgs.push("Heated area must be " + f0(sm.heated) + " sf or less with the Small Lot Option (Sec. 7.1.2C.3); here's the layout with " + f0(sm.heated) + " sf"); heated = sm.heated; }
      if (w.stories && w.stories > 2 && (mode === "small" || w.pole < RU.poleStd)) { msgs.push("Houses are limited to 2 stories here (Sec. 7.1.2C.3 and 6.12.5A.2a); here's the layout with 2"); }
      var park = w.parking != null ? w.parking : 2;
      if (park > PK.max) { msgs.push("Parking is limited to " + PK.max + " spaces per home (" + (PK.compact ? "Sec. 10.3.1B.6" : "Sec. 10.3.1B.1, 175% of 2") + "); here's the layout with " + PK.max); park = PK.max; }
      if (w.pole != null && w.pole < RU.poleRed) { msgs.push("A flag pole must be at least " + RU.poleRed + " ft (Sec. 6.12.5A.2); here's the layout with " + RU.poleRed + " ft"); w = clone(w); w.pole = RU.poleRed; }
      if (w.pole != null && w.pole < RU.poleStd && !RU.reducedOk) { msgs.push("A flag pole must be " + RU.poleStd + " ft here; " + RU.poleRed + " ft poles are only allowed in the Urban Tier, or RU and RS-M in the Suburban Tier (Sec. 6.12.5A.1 and A.2); here's the layout with " + RU.poleStd + " ft"); w = clone(w); w.pole = RU.poleStd; }
      var remove = w.keep === "keep" ? false : w.keep === "remove" ? true : undefined;
      var build = function (o) {
        return pool({ parking: o.park, remove: o.remove, sizes: o.wd ? [o.wd] : null }).filter(function (c) {
          return (!o.mode || c.mode === o.mode) && (o.pole == null || c.mode !== "flag" || c.poleW === o.pole);
        }).map(function (c) { c.yards = Object.keys(o.yards).length ? o.yards : null; if (o.heated) c.heated = Math.min(c.heated === 1200 ? o.heated : c.heated, o.heated); return c; });
      };
      var want = { park: park, remove: remove, wd: wd, mode: mode, pole: w.pole, yards: yards, heated: heated };
      var tries = [["", want]];
      if (wd) tries.push(["a " + SIZES[0].join(" x ") + " ft house or another size that fits", dict(want, { wd: null })]);
      if (Object.keys(yards).length) tries.push(["the UDO minimum yards", dict(want, { yards: {} })]);
      if (mode) tries.push(["any split type", dict(want, { mode: null, pole: null })]);
      if (park > 1) tries.push(["1 parking space", dict(want, { park: 1 })]);
      if (remove !== undefined) tries.push([remove ? "keeping the house" : "removing the house", dict(want, { remove: undefined })]);
      tries.push(["the best layout this lot allows", { park: 1, remove: undefined, wd: null, mode: null, yards: {}, heated: 1200 }]);
      var k = 0, firstFail = null;
      (function next() {
        var tr = tries[k++];
        solve({ id: "wish", list: build(tr[1]), score: PRESETS[1].score }, function (e) {
          if (!e.none) { done({ e: e, msgs: msgs, bad: bad, relaxed: tr[0], firstFail: firstFail }); return; }
          if (!firstFail) firstFail = e.closest ? e.closest.m.issues.slice(0, 3) : [e.none];
          if (k < tries.length) next(); else done({ none: true, msgs: msgs, bad: bad, firstFail: firstFail });
        });
      })();
    }
    function dict(a, b) { var o = clone(a); Object.keys(b).forEach(function (k) { o[k] = b[k]; }); return o; }
    function bindDescribe() {
      var ta = $("#lr-wish"), box = $("#lr-chips"), go = $("#lr-wish-go"), out = $("#lr-opt-msg");
      if (!ta || !box || !go) return;
      var W = keep.W || (keep.W = {});
      var paint = function () { box.innerHTML = chipsHTML(W); box.hidden = !box.innerHTML; };
      ta.addEventListener("input", function () { var w = parseWish(ta.value); Object.keys(W).forEach(function (k) { delete W[k]; }); Object.assign(W, w); paint(); });
      box.addEventListener("input", function (e) { var c = e.target.getAttribute("data-chip"); if (!c) return; var v = e.target.value; W[c] = e.target.tagName === "SELECT" ? v : (v === "" ? null : +v); });
      box.addEventListener("click", function (e) { var x = e.target.getAttribute("data-chip-x"); if (x) { delete W[x]; paint(); } });
      paint();
      go.addEventListener("click", function () {
        var known = CHIPS.some(function (c) { return W[c[0]] != null && W[c[0]] !== ""; });
        if (!known) { out.innerHTML = pill("review", "Not understood") + ' <span>Lotline could not read that. Try words like "2 lots", "keep the house", "28 x 36 house", "2 parking spaces", "rear yard 30 ft" or "flag lot", or fill in: lots, split type, house width and depth, heated sf, parking, front, side and rear yard.</span>'; return; }
        out.innerHTML = '<span class="lr-k">Working it out…</span>'; go.disabled = true;
        describe(W, function (r) {
          go.disabled = false; OPT.active = null; optTable();
          var li = function (a, cls) { return a.length ? '<ul class="' + cls + '">' + a.map(function (x) { return "<li>" + esc(cap1(x)) + ".</li>"; }).join("") + "</ul>" : ""; };
          if (r.none) { out.innerHTML = pill("fail", "No legal layout") + li(r.bad.concat(r.firstFail || []), "lr-bad"); return; }
          var head = r.relaxed ? pill("fail", "Not possible as described") : pill("pass", "Drawn as described");
          var why = r.relaxed ? li(r.firstFail.map(function (x) { return "As described: " + x; }), "lr-bad") + '<p>Closest legal option, using ' + esc(r.relaxed) + ':</p><button type="button" class="lr-btn sm" data-lr-closest>Draw the closest legal option</button>' : "";
          keep.closest = r.e.st;
          out.innerHTML = head + li(r.bad, "lr-bad") + li(r.msgs, "lr-fix") + why;
          if (!r.relaxed) apply(r.e.st);
        });
      });
      root.addEventListener("click", function (e) { if (e.target.closest("[data-lr-closest]") && keep.closest) { apply(keep.closest); var b = $("[data-lr-closest]"); if (b) b.replaceWith(pill("pass", "Drawn")); } });
    }
    root.addEventListener("click", function (e) {
      var b = e.target.closest("[data-lr-preset]"); if (!b) return;
      var r = OPT.res[b.getAttribute("data-lr-preset")]; if (!r || r.none) return;
      OPT.active = b.getAttribute("data-lr-preset"); apply(r.st); optTable();
      var msg = $("#lr-opt-msg"); if (msg) msg.innerHTML = pill("pass", "Drawn: " + b.textContent) + ' <span class="lr-k">Every rule screened here is met. Drag anything to adjust.</span>';
    });

    bindControls();
    if (UI.base === "aerial") base(true);
    sync();
    var fitLot = function () { map.fit(bboxLL(LOT, 8), 16); };
    fitLot();
    draw();
    if (window.ResizeObserver) {                  // refit once the page has laid out, until the user moves the map
      var mEl = $("#lr-map"), touched = false, lastW = 0, lastH = 0;
      ["pointerdown", "wheel"].forEach(function (ev) { mEl.addEventListener(ev, function () { touched = true; }, { passive: true }); });
      new ResizeObserver(function () { if (touched || (mEl.clientWidth === lastW && mEl.clientHeight === lastH)) return; lastW = mEl.clientWidth; lastH = mEl.clientHeight; fitLot(); draw(); }).observe(mEl);
    }
    setTimeout(runPresets, 50);
    bindDescribe();
    return { calc: calc, state: S, data: D, ll: ll, fr: fr, map: map, draw: draw, presets: OPT, solve: solve, evaluate: evaluate, trial: trial, parse: parseWish, describe: describe };
  }

  // ── page HTML ────────────────────────────────────────────────────────────────────────────────────────────────────
  function addrLine(D) { return title(D.address) + ", Durham, NC" + (D.zip ? " " + D.zip : ""); }
  function pathName(D, C) {
    var m = C ? C.mode : D.proposed.mode, p = D.proposed;
    if (m === "flag") return "Flag lot" + (p.poleW < D.rules.poleStd ? ", " + p.poleW + " ft pole" : "");
    if (m === "small") return "Small Lot Option split";
    if (m === "side") return "Side by side split";
    return "";
  }
  function verdict(D, C) {
    var L = LS.labels, r = D.screen, d = D.rules.district;
    if (!D.screened) return { st: "na", head: "Not Screened", t: cap1((r.why || [])[0] || r.label) + "." };
    var live = C && C.mode !== "none" ? C.issues.length : 0, small = D.paths.small;
    if (D.proposed.mode === "small" && !live) return { st: "review", head: "Small Lot Option Only", t: "The standard " + d + " minimums do not allow a split, but the Small Lot Option appears to. Verification required." };
    if (r.label === L.MEETS && !live) return { st: "pass", head: "Appears Feasible", t: "This lot appears to meet the " + d + " dimensional standards for a " + pathName(D, C).toLowerCase() + ". Verification required." };
    if (r.label === L.UNCLEAR && !live) return { st: "review", head: "Needs Review", t: "This lot is close to a limit or has a constraint that needs professional review." };
    var tail = small && small.grade !== "fail" && D.proposed.mode !== "small" ? " The Small Lot Option may still work; see Subdivision Paths." : "";
    return { st: "fail", head: "Does Not Appear Feasible", t: "This lot does not appear to meet the " + d + " minimums for a split." + tail };
  }
  function plainWhy(t) {                   // the screen's short reasons, written out for the page
    var m = String(t).match(/^split: width (\S+) ft is under (\S+) ft$/);
    if (m) return "Side by side split: the lot is " + m[1] + " ft wide, and two lots need " + m[2] + " ft.";
    m = String(t).match(/^split: area (\S+) sf is under (\S+) sf$/);
    if (m) return "Side by side split: the lot is " + m[1] + " sf, and two lots need " + m[2] + " sf.";
    m = String(t).match(/^flag: (.*)$/);
    if (m) return "Flag lot: " + m[1].replace("plus a 5 ft yard", "plus the side yard") + ".";
    return cap1(t) + ".";
  }
  function summaryHTML(D, C) {
    var v = verdict(D, C), r = D.screen, RU = D.rules, reasons = [];
    if (D.screened && C) {
      if (C.issues.length) C.issues.slice(0, 3).forEach(function (t) { reasons.push(t + "."); });
      else if (C.mode === "flag") reasons.push("Front lot " + sf(C.frontArea) + " and rear lot " + sf(C.rearArea) + " (" + sf(RU.std.area) + " each required), with a " + D.proposed.poleW + " ft pole and a " + f0(C.rearYard) + " ft rear yard behind the existing house.");
      else if (C.mode === "side" || C.mode === "small") { var Rn = C.mode === "small" ? RU.small : RU.std; reasons.push("Lots of " + sf(C.lotA) + " and " + sf(C.lotB) + ", " + f0(C.widthA) + " and " + f0(C.widthB) + " ft wide (" + sf(Rn.area) + " and " + ft(Rn.width) + " required)."); }
    }
    if (D.screened && r.label === LS.labels.UNCLEAR) (r.why || []).slice(0, 2).forEach(function (t) { reasons.push(plainWhy(t)); });
    if (D.screened && r.label === LS.labels.FAILS && !(C && C.issues.length)) (r.why || []).slice(0, 2).forEach(function (t) { reasons.push(plainWhy(t)); });
    var s = D.site;
    if (s.buffer && s.buffer_on_lot > 1) reasons.push("A " + s.buffer.w + " ft stream buffer covers " + (s.buffer_on_lot >= 0.99 * D.parcel.lot_area ? "the whole lot." : sf(s.buffer_on_lot) + " of the lot."));
    if (s.flood_on_lot > 1) reasons.push("Part of the lot is in a regulated flood zone.");
    var tiles = [["District", RU.district + (RU.tier ? ", " + tierName(RU.tier) + " Tier" : "")], ["Lot Area", sf(D.parcel.lot_area)]];
    if (r.lot_width_ft != null) tiles.push(["Lot Width", ft(r.lot_width_ft)]);
    if (r.depth_ft != null) tiles.push(["Lot Depth", ft(r.depth_ft)]);
    if (r.frontage_ft != null) tiles.push(["Frontage", ft(r.frontage_ft)]);
    if (D.screened && pathName(D, C)) tiles.push(["Best Path", pathName(D, C)]);
    return '<div class="lr-verdict ' + v.st + '"><div class="lr-verdict-h">' + (v.st === "na" ? "" : ICON[v.st === "pass" ? "pass" : v.st === "fail" ? "fail" : "review"]) + "<span>" + esc(v.head) + '</span></div><p class="lr-verdict-t">' + esc(v.t) + "</p>" +
      (reasons.length ? '<ul class="lr-reasons">' + reasons.slice(0, 4).map(function (t) { return "<li>" + esc(t) + "</li>"; }).join("") + "</ul>" : "") + "</div>" +
      '<dl class="lr-tiles">' + tiles.map(function (t) { return "<div><dt>" + esc(t[0]) + "</dt><dd>" + esc(t[1]) + "</dd></div>"; }).join("") + "</dl>";
  }
  function pathsHTML(D) {
    var RU = D.rules, a = RU.std, b = RU.small, P = D.paths, ok = RU.smallOk;
    var res = function (gr) { return gr === "pass" ? pill("pass", "Feasible") : gr === "close" ? pill("review", "Close to a limit") : pill("fail", "Does not fit"); };
    var stdHow = P.std.kind === "flag lot" ? "Flag lot" + (P.std.pole ? ", " + P.std.pole + " ft pole" : "") : P.std.kind ? "Side by side split" : "";
    var smHow = P.small && P.small.lots ? "Lots of " + sf(P.small.lots.a) + " and " + sf(P.small.lots.b) : "";
    var rowsA = [["Lot area", sf(a.area), sf(b.area)], ["Lot width", ft(a.width), ft(b.width)],
      ["Yards (street, side, rear)", a.street + ", " + a.side + " and " + a.rear + " ft", b.street + ", " + b.side + " and " + b.rear + " ft"]];
    if (a.total != null) rowsA.push(["Side yards, total", ft(a.total), "No total required"]);
    rowsA.push(["House size", "No limit; " + f0(D.rules.cap) + " heated sf with a 12 ft pole", f0(b.footprint) + " sf footprint; " + f0(b.heated) + " heated sf"]);
    var stdSec = a.src && a.src.area ? a.src.area.section : "Sec. 7.1.2B";
    var head = '<tr><th></th><th>Standard<span class="lr-sec">' + esc(stdSec) + "</span></th>" + (ok ? '<th>Small Lot Option<span class="lr-sec">Sec. 7.1.2C</span></th>' : "") + "</tr>";
    var body = (D.screened ? '<tr class="lr-paths-res"><td>This lot</td><td>' + res(P.std.grade) + (stdHow ? '<span class="lr-k">' + esc(stdHow) + "</span>" : "") + "</td>" +
      (ok ? "<td>" + (P.small ? res(P.small.grade) + (smHow ? '<span class="lr-k">' + esc(smHow) + "</span>" : "") : "") + "</td>" : "") + "</tr>" : "") +
      rowsA.map(function (r) { return "<tr><td>" + esc(r[0]) + "</td><td>" + esc(r[1]) + "</td>" + (ok ? "<td>" + esc(r[2]) + "</td>" : "") + "</tr>"; }).join("");
    return '<table class="lr-t lr-paths"><thead>' + head + "</thead><tbody>" + body + "</tbody></table>" +
      (ok ? '<p class="lr-k">The Small Lot Option also needs a plat note, two trees and one sustainable feature (Sec. 7.1.2C.4 and C.5).</p>' : '<p class="lr-k">Small Lot Option: ' + esc(RU.smallWhy) + "</p>") +
      (P.clusterOk ? '<p class="lr-k">At two acres or more, a cluster subdivision with common open space is also possible (Sec. 6.7).</p>' : "");
  }
  function constraintsHTML(D) {
    var s = D.site, tiles = [];
    var add = function (st, name, text, sec) { tiles.push('<tr class="' + st + '"><td class="lr-req-name"><b>' + esc(name) + "</b>" + (sec ? '<span class="lr-sec">' + esc(sec) + "</span>" : "") + "</td><td>" + esc(text) + '</td><td class="nw">' + pill(st, { pass: "Clear", review: "Review", fail: "Limits the split" }[st]) + "</td></tr>"); };
    var bw = s.buffer;
    if (bw) {
      var nearest = [s.dist_stream, s.dist_water].filter(function (v) { return v != null; });
      var dmin = nearest.length ? Math.min.apply(null, nearest) : null;
      var width = bw.same ? bw.w + " ft buffer" : bw.w + " ft buffer (" + bw.i + " ft if the stream is intermittent)";
      var cover = function (a) { return a >= 0.99 * D.parcel.lot_area ? "the whole lot" : sf(a) + " of the lot"; };
      var how = " Drawn from the mapped stream line; the UDO measures from the top of the bank, a few feet farther out.";
      if (s.buffer_on_lot > 1) add("review", "Stream Buffer", "A " + width + " and its 10 ft building setback cover " + cover(s.setback_on_lot) + "." + how, "Sec. 8.5.4 and 8.5.9C");
      else if (s.setback_on_lot > 1) add("review", "Stream Buffer", "The 10 ft setback outside a " + width + " reaches " + cover(s.setback_on_lot) + "." + how, "Sec. 8.5.4 and 8.5.9C");
      else if (dmin != null) add("pass", "Stream Buffer", "The nearest mapped stream or pond is " + ft(dmin) + " away. Its " + bw.w + " ft buffer does not reach the lot.", "Sec. 8.5.4");
      else add("pass", "Stream Buffer", "No mapped stream or pond within 600 ft.", "Sec. 8.5.4");
    }
    if (s.flood_known) {
      if (s.flood_on_lot > 1) add("fail", "Flood Zone", "About " + sf(s.flood_on_lot) + " of the lot is in a regulated flood zone, where building is restricted.", "Sec. 8.4");
      else if (s.dist_flood != null && s.dist_flood < 150) add("review", "Flood Zone", "A regulated flood zone is " + ft(s.dist_flood) + " from the lot. A surveyor should confirm the line.", "Sec. 8.4");
      else add("pass", "Flood Zone", "No regulated flood zone on or near the lot.", "Sec. 8.4");
    }
    if (s.steep_known) {
      var fall = s.contours_on.length > 1 ? " About " + (s.contours_on[s.contours_on.length - 1] - s.contours_on[0]) + " ft of fall across the lot." : "";
      add(s.steep_on ? "review" : "pass", "Steep Slopes", (s.steep_on ? "Slopes of 25% or more are mapped on the lot and may limit where the house goes." : "No slopes of 25% or more on the lot.") + fall, "Sec. 8.8");
    }
    if (s.watershed_known) {
      if (s.watershed_code) add("review", "Watershed Overlay", s.watershed + " (" + s.watershed_code + "). " + (/^(F\/J-B|E-B)/.test(s.watershed_code) ? "Impervious surface is limited to 24%, or 70% with the high density option." : "Impervious limits depend on the tier; confirm with Planning."), "Sec. 8.7");
      else add("pass", "Watershed Overlay", "Not in a watershed protection overlay.", "Sec. 8.7");
    }
    add(s.historic_local ? "review" : "pass", "Historic District", s.historic_local ? "In a local historic district. A certificate of appropriateness is likely needed." : "Not in a local historic district.", "Sec. 4.10");
    add(s.npo ? "review" : "pass", "Neighborhood Protection", s.npo ? "In a Neighborhood Protection Overlay, which can change yards and lot sizes." : "Not in a Neighborhood Protection Overlay.", "Sec. 4.6");
    if (s.sw_known) add(s.sw_count ? "review" : "pass", "Public Stormwater", s.sw_count ? s.sw_count + " public " + (s.sw_count > 1 ? "pipes, structures or channels are" : "pipe, structure or channel is") + " within 200 ft. Easements may apply." : "No public stormwater pipes or channels within 200 ft.", "");
    if (s.split_zoning.length > 1) add("review", "Split Zoning", "The lot is zoned " + s.split_zoning.join(" and ") + ".", "");
    if (s.corner) add("review", "Corner Lot", "The lot has two street sides. Confirm with Planning which yard is the street yard.", "");
    return '<table class="lr-t lr-cons"><thead><tr><th>Constraint</th><th>Finding</th><th>Result</th></tr></thead><tbody>' + tiles.join("") + "</tbody></table>";
  }
  function moreHTML(D) {
    var steps = ["Visit the site to confirm the house outline, sheds and driveway.", "Compare the frontage and depth with the recorded plat at the Register of Deeds.",
      "Order a boundary survey showing the house, driveway and accessory buildings.", "Confirm sewer and water service for the new lot with Durham Water Management."];
    if (D.site.buffer && (D.site.buffer_on_lot > 1 || D.site.setback_on_lot > 1)) steps.push("Ask for a stream determination before relying on the buildable area.");
    if (D.site.flood_on_lot > 1 || (D.site.dist_flood != null && D.site.dist_flood < 150)) steps.push("Have a surveyor locate the flood zone line.");
    steps.push("Request a pre-submittal meeting with Durham Planning for a minor subdivision" + (D.proposed.mode === "flag" ? " with a flag lot" : "") + ".");
    var chk = D.checks.map(function (c) { return "<tr><td>" + esc(c.c) + "</td><td>" + esc(c.r) + '</td><td class="nw">' + pill(c.ok ? "pass" : "fail", c.ok ? "OK" : "Check") + "</td></tr>"; }).join("");
    return '<div class="lr-more-grid"><div><h3>Next Steps</h3><ol class="lr-plain">' + steps.map(function (t) { return "<li>" + esc(t) + "</li>"; }).join("") + "</ol></div>" +
      '<div><h3>Not Checked by This Screen</h3><ul class="lr-plain"><li>Recorded easements and deed restrictions.</li><li>Sewer and water service.</li><li>Tree preservation and tree coverage.</li>' +
      "<li>Lot area averaging and density limits.</li><li>Fire access and addressing for a house set back from the street.</li></ul></div>" +
      '<div><h3>Data Accuracy</h3><table class="lr-t lr-check"><tbody>' + chk + "</tbody></table></div></div>";
  }
  function pageHTML(D, opts) {
    var RU = D.rules, scr = D.screened, hasHouse = !!D.house;
    var chips = ["<span><b>PIN</b>" + esc(D.pin) + "</span>", "<span><b>District</b>" + esc(RU.district || "None") + "</span>"];
    if (RU.tier) chips.push("<span><b>Tier</b>" + esc(tierName(RU.tier)) + "</span>");
    chips.push("<span><b>Screened</b>" + esc(D.generated) + "</span>");
    var notes = [];
    if (scr && RU.draft) notes.push("Draft rules: the numbers are quoted from the Durham UDO (amended " + esc(RU.amended) + ") and are awaiting review.");
    if (opts.ruleFlags) notes.push("The weekly UDO check found changes to " + opts.ruleFlags + (opts.ruleFlags > 1 ? " rules" : " rule") + "; review before relying on this report.");
    var hasWater = D.streams.length || D.water.length || D.buffers.length;
    var keyItems = KEY.filter(function (k) {
      if (k[0] === "pole") return scr && hasHouse;
      if (k[0] === "house") return hasHouse;
      if (k[0] === "shed") return D.sheds.length > 0;
      if (k[0] === "stream") return D.streams.length + D.water.length > 0;
      if (k[0] === "buffer" || k[0] === "setback") return D.buffers.length > 0;
      if (k[0] === "split" || k[0] === "envelope" || k[0] === "fail" || k[0] === "drive") return scr;
      return true;
    });
    var groups = GROUPS.filter(function (g) { return (g.id !== "stream" || hasWater) && (scr || ["lot", "house", "stream"].indexOf(g.id) >= 0) && (g.id !== "house" || hasHouse || D.sheds.length); });
    var mapCard = '<section class="lr-card lr-site" id="lr-site"><div class="lr-card-h"><h2>Site Plan</h2><div class="lr-tools">' +
      '<div class="lr-seg" role="group" aria-label="Base map"><button type="button" data-base="street" aria-pressed="' + (UI.base !== "aerial") + '">Street Map</button><button type="button" data-base="aerial" aria-pressed="' + (UI.base === "aerial") + '">2025 Aerial</button></div>' +
      '<button type="button" class="lr-tog" id="lr-meas" aria-pressed="' + UI.meas + '"><span class="lr-switch"></span>Measurements</button>' +
      '<details class="lr-dd"><summary>More Layers</summary><div class="lr-dd-b">' + MORE.map(function (L) { return '<label class="lr-chk"><input type="checkbox" data-more="' + L.id + '"> ' + esc(L.name) + "</label>"; }).join("") +
      '<p class="lr-k">Drawn live by Durham in its own colors.</p></div></details></div></div>' +
      '<div class="lr-layers" role="group" aria-label="Map layers">' + groups.map(function (g) { return '<button type="button" class="lr-tog" data-lr-layer="' + g.id + '" aria-pressed="' + !!UI[g.id] + '"><span class="lr-switch"></span>' + swatch(g.sw) + esc(g.name) + "</button>"; }).join("") + "</div>" +
      '<div class="lr-mapbox"><div id="lr-map" role="application" aria-label="Interactive site plan"></div>' +
      '<div class="lr-north" title="North" aria-hidden="true"><svg viewBox="0 0 20 28"><path d="M10 0 L18 18 L10 13 L2 18 Z" fill="#fff"/><text x="10" y="27.5" text-anchor="middle" font-size="9" font-weight="700" fill="#fff" font-family="Arial">N</text></svg></div></div>' +
      '<div class="lr-legend">' + keyItems.map(function (k) { return "<span>" + swatch(k[2]) + esc(k[1]) + "</span>"; }).join("") + "</div>" +
      '<p class="lr-mapfoot"><span id="lr-parcel-badge" class="lr-mapnote">Checking the outline against Durham\'s parcel layer.</span> ' + (scr ? "Drag the blue house or the dashed line to try other layouts. " : "") + "Measured in NC State Plane feet. Map data: City and County of Durham GIS.</p></section>";
    var adjust = !scr ? "" : '<section class="lr-card"><div class="lr-card-h"><h2>Proposed Layout</h2><button type="button" class="lr-lnk" data-lr-reset>Reset</button></div><div id="lr-live"></div>' +
      '<div class="lr-ctl"><div class="lr-fld lr-fld-st lr-wide"><span>Split type</span><div class="lr-seg" role="group" aria-label="Split type">' +
      '<button type="button" data-lr-mode="flag"' + (hasHouse ? "" : ' disabled title="A flag lot needs an existing house in front"') + ">Flag Lot</button>" +
      '<button type="button" data-lr-mode="side">Side by Side</button>' +
      '<button type="button" data-lr-mode="small"' + (RU.smallOk ? "" : ' disabled title="' + esc(RU.smallWhy) + '"') + ">Small Lot</button></div></div>" +
      '<div data-lr-flag class="lr-ctl lr-wide">' +
      '<div class="lr-fld"><span>Pole width</span><div class="lr-seg" role="group" aria-label="Pole width"><button type="button" data-pw="' + RU.poleRed + '"' + (RU.reducedOk ? "" : ' disabled title="Allowed only in the Urban Tier, or with RU or RS-M zoning in the Suburban Tier"') + ">" + RU.poleRed + ' ft</button><button type="button" data-pw="' + RU.poleStd + '">' + RU.poleStd + " ft</button></div></div>" +
      '<div class="lr-fld"><span>Pole side</span><div class="lr-seg" role="group" aria-label="Pole side"><button type="button" data-ps="left">West</button><button type="button" data-ps="right">East</button></div></div>' +
      '<div class="lr-fld"><span>Shared driveway</span><div class="lr-seg" role="group" aria-label="Shared driveway"><button type="button" data-sh="1">Yes</button><button type="button" data-sh="0">No</button></div></div>' +
      '<div class="lr-fld lr-fld-r"><span>New lot line, ft from the street</span><input id="lr-in-line" type="number" step="0.5" aria-label="New lot line, feet from the street"><input id="lr-rg-line" type="range" step="0.5" aria-label="New lot line position"></div></div>' +
      '<div data-lr-side class="lr-wide" hidden><div class="lr-fld lr-fld-r"><span>New lot line, ft from the ' + (D.east_is_plus_x ? "west" : "east") + ' line</span><input id="lr-in-split" type="number" step="0.5" aria-label="New lot line position in feet"><input id="lr-rg-split" type="range" step="0.5" aria-label="New lot line position"></div></div>' +
      '<div class="lr-fld"><span>Parking per home</span><div class="lr-seg" role="group" aria-label="Parking spaces per home">' + [0, 1, 2, 3, 4].filter(function (n) { return n <= RU.park.max; }).map(function (n) { return '<button type="button" data-pk="' + n + '">' + n + "</button>"; }).join("") + "</div></div>" +
      (hasHouse ? '<div class="lr-fld"><span>Existing house</span><div class="lr-seg" role="group" aria-label="Existing house"><button type="button" data-rx="0">Keep</button><button type="button" data-rx="1">Remove</button></div></div>' : "") +
      '<div class="lr-fld lr-fld-3"><span>New house, ft</span><label>Width<input id="lr-in-w" type="number" min="10" max="80" step="1"></label><label>Depth<input id="lr-in-d" type="number" min="10" max="80" step="1"></label><label>Turn<input id="lr-in-rot" type="number" min="-180" max="180" step="1"></label></div>' +
      '<div id="lr-capbox" hidden><div class="lr-fld lr-fld-3"><span>House size limits</span><label>Heated sf<input id="lr-in-heated" type="number" min="300" step="10"></label><label>Stories<input id="lr-in-stories" type="number" min="1" step="1"></label><label>Height, ft<input id="lr-in-height" type="number" min="10" step="1"></label></div></div><p id="lr-cap-msg" class="lr-wide" hidden></p></div></section>';
    var paths = !D.isRes ? "" : '<section class="lr-card"><div class="lr-card-h"><h2>Subdivision Paths</h2></div>' + pathsHTML(D) + "</section>";
    var options = !scr ? "" : '<section class="lr-card" id="lr-options"><div class="lr-card-h"><h2>Layout Options</h2><span class="lr-k">Every option is checked against each rule on this page. Click one to draw it.</span></div>' +
      '<div class="lr-tscroll"><table id="lr-cmp" class="lr-t lr-cmp"><thead><tr><th>Option</th><th>Split</th><th>Homes and house size</th><th>Parking</th><th>Yard and open area</th><th>Pavement</th><th>Close margins (amount over the minimum, when within ' + RU.margin.ft + " ft or " + f0(RU.margin.sf) + " sf)</th></tr></thead><tbody></tbody></table></div>" +
      '<p id="lr-opt-note" class="lr-k"></p><div class="lr-wishbox"><label for="lr-wish"><b>Describe what you want</b> <span class="lr-k">For example: keep the house, 2 lots, 28 x 36 house, 2 parking spaces, rear yard 30 ft.</span></label>' +
      '<div class="lr-wishrow"><textarea id="lr-wish" rows="2" placeholder="Describe the layout in plain words"></textarea><button type="button" class="lr-btn lr-primary" id="lr-wish-go">Draw It</button></div>' +
      '<div id="lr-chips" class="lr-chips" hidden></div><div id="lr-opt-msg" class="lr-optmsg" aria-live="polite"></div></div></section>';
    var req = !scr ? "" : '<section class="lr-card" id="lr-requirements"><div class="lr-card-h"><h2>Requirements</h2><div class="lr-req-bar"><span id="lr-req-state" class="lr-k"></span><span id="lr-req-count"></span></div></div>' +
      '<div class="lr-tscroll"><table id="lr-req" class="lr-t lr-req"><thead><tr><th>Requirement</th><th>Required</th><th>This Layout</th><th>Result</th></tr></thead><tbody></tbody></table></div>' +
      '<p class="lr-k">Condition: met in the design, on the plat or by agreement. Review: depends on a decision or review outside this screen.</p></section>';
    return '<div class="lr"><header class="lr-top"><div><div class="lr-eyebrow">Subdivision Feasibility</div><h1>' + esc(addrLine(D)) + '</h1><div class="lr-meta">' + chips.join("") + "</div></div>" +
      '<div class="lr-acts"><a class="lr-btn" href="' + esc(opts.back || "#/sourcing") + '">Back to Sourcing</a><button type="button" class="lr-btn" data-lr-print>Print or Save PDF</button></div></header>' +
      (notes.length ? '<p class="lr-draft">' + notes.join(" ") + "</p>" : "") +
      '<section class="lr-card lr-summary" id="lr-summary">' + summaryHTML(D, null) + "</section>" +
      mapCard + options +
      ((paths + adjust) ? '<div class="lr-row2">' + paths + adjust + "</div>" : "") +
      req +
      '<section class="lr-card" id="lr-constraints"><div class="lr-card-h"><h2>Site Constraints</h2></div>' + constraintsHTML(D) + "</section>" +
      '<details class="lr-card lr-more"><summary><h2>Next Steps and Data Notes</h2></summary>' + moreHTML(D) + "</details>" +
      '<p class="lr-disc">Screen only; not an approval. Lot lines are county tax map lines, not a survey, and may differ by several feet. Confirm with a surveyor and Durham Planning.</p></div>';
  }

  // ── public: open a report in an element ──────────────────────────────────────────────────────────────────────────
  function open(el, opts) {
    var pin = String(opts.pin || "").replace(/\D/g, "");
    var keep = CACHE[pin] || (CACHE[pin] = { status: "new" });
    var show = function () {
      if (!document.body.contains(el)) return;
      keep.summaryDone = false;
      el.innerHTML = pageHTML(keep.D, { back: opts.back, ruleFlags: opts.ruleFlags });
      if (!keep.D.M) { el.querySelector("#lr-map").innerHTML = '<div class="lr-empty">The drawing could not be lined up because Durham\'s parcel layer did not answer. The numbers are unaffected.</div>'; }
      try { keep.api = keep.D.M ? mount(el.querySelector(".lr"), keep.D, keep) : null; }
      catch (e) { var lv = el.querySelector("#lr-live"); if (lv) lv.innerHTML = '<p class="lr-note">The site plan could not be drawn: ' + esc(e.message) + "</p>"; if (window.console) console.error(e); }
      window.LOTREPORT = keep;
    };
    if (keep.status === "ready") { show(); return Promise.resolve(keep); }
    var progress = function (t) { if (document.body.contains(el)) el.innerHTML = '<div class="lr-loading"><div class="lr-spin"></div><b>' + esc(t) + "</b><p>Reading Durham's live GIS and measuring in State Plane feet. This takes a few seconds.</p></div>"; };
    if (!/^\d{10}$/.test(pin)) { el.innerHTML = '<div class="lr-loading"><b>That is not a Durham County PIN.</b></div>'; return Promise.resolve(keep); }
    if (keep.status === "loading") return keep.promise.then(function () { show(); return keep; });
    keep.status = "loading";
    keep.promise = gather(pin, progress).then(function (Graw) {
      progress("Screening the lot…");
      return new Promise(function (ok) { setTimeout(ok, 30); }).then(function () { return opts.rules(); }).then(function (rd) {
        keep.G = Graw; keep.D = build(Graw, rd); keep.status = "ready"; show(); return keep;
      });
    }).catch(function (e) {
      keep.status = "new";
      if (document.body.contains(el)) el.innerHTML = '<div class="lr-loading err"><b>The report could not be built.</b><p>' + esc(e.message || e) + '</p><p><a class="lr-btn" href="' + esc(opts.back || "#/sourcing") + '">Back to Sourcing</a></p></div>';
      if (window.console) console.error(e);
      return keep;
    });
    return keep.promise;
  }

  window.LotReport = { open: open, search: search, gather: gather, build: build, cache: CACHE, ui: UI, _query: query };
})();
