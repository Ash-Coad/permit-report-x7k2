/* Lotline lot report (Sourcing › report): built entirely in the browser from Durham's own GIS (Ash chose instant
   in-browser reports, Dec 3 2026). Needs vendor/jsts.min.js + report/lotscreen.js (the screen) loaded first.

   ACCURACY RULES (from the 115 St Paul St sample, rounds 1 and 2):
   * Every measurement is made in NC State Plane feet (EPSG:2264) on the county's own parcel shape, in a
     street-aligned frame that is a rigid rotation + shift of State Plane (distances and areas unchanged).
   * Longitude/latitude is used only to DRAW, through an affine fitted to Durham's own server output for the parcels
     around the lot (the same server that makes the aerial), and the fit's error is reported.
   * Web Mercator is never measured. Owner names and mailing addresses are never requested. */
(function () {
  "use strict";
  var LS = window.LotScreen, G = LS.geo, J = window.jsts;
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
  var SAFE = "PIN,LOCATION_ADDR,ZONING,CITY,ACREAGE,CALCULATED_ACRES,DEEDED_ACRES,PLAT_BOOK,PLAT_PAGE,TOTAL_LAND_VALUE_ASSESSED," +
             "TOTAL_BLDG_VALUE_ASSESSED,TOTAL_OBLDG_VALUE,TOTAL_PROP_VALUE,HEATED_AREA,PHYADDR_ZIP";            // no owner fields, ever
  var BUFFER_FT = 100, STREAM_NEAR_FT = 150;
  var CACHE = {};

  // ── small helpers ────────────────────────────────────────────────────────────────────────────────────────────────
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function f1(v) { return (Math.round(v * 10) / 10).toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 }); }
  function f0(v) { return Math.round(v).toLocaleString("en-US"); }
  function money(v) { return v == null ? "Not available" : "$" + Math.round(v).toLocaleString("en-US"); }
  function cap1(s) { s = String(s || ""); return s.charAt(0).toUpperCase() + s.slice(1); }
  function title(s) { return String(s || "").toLowerCase().replace(/(^|[^a-z'])([a-z])/g, function (m, a, b) { return a + b.toUpperCase(); }); }
  function dq(q) { return String(q || "").replace(/\s+([,.;:)])/g, "$1"); }        // UDO page text puts a space before glossary punctuation
  function pyRound(x) { var f = Math.floor(x), d = x - f; return d > 0.5 ? f + 1 : d < 0.5 ? f : (f % 2 === 0 ? f : f + 1); }
  function today() { return new Date().toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" }); }

  // ── talking to Durham's map services ─────────────────────────────────────────────────────────────────────────────
  function post(url, params, ms) {
    var body = Object.keys(params).map(function (k) { return encodeURIComponent(k) + "=" + encodeURIComponent(params[k]); }).join("&");
    var ctl = window.AbortController ? new AbortController() : null, t = setTimeout(function () { if (ctl) ctl.abort(); }, ms || 30000);
    return fetch(url, { method: "POST", body: body, headers: { "Content-Type": "application/x-www-form-urlencoded" }, signal: ctl ? ctl.signal : undefined, credentials: "omit", referrerPolicy: "no-referrer" })
      .then(function (r) { if (!r.ok) throw new Error("Durham's map service answered " + r.status); return r.json(); })
      .then(function (j) { clearTimeout(t); if (j && j.error) throw new Error("map service error: " + (j.error.message || JSON.stringify(j.error))); return j; },
            function (e) { clearTimeout(t); throw e && e.name === "AbortError" ? new Error("Durham's map service did not answer in time") : e; });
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
        hydro_lines: [ENV + "0", "1=1", "OBJECTID", pad(b, 600)], hydro_polys: [ENV + "8", "1=1", "NAME", pad(b, 600)], flood_dev: [ENV + "6", "1=1", "ZoneCode", pad(b, 600)],
        steep: [ENV + "9", "1=1", "OBJECTID", pad(b, 200)], contours: [ENV + "3", "1=1", "ELEV", pad(b, 30)], soils: [ENV + "4", "1=1", "DSL_NAME", b],
        watershed: [PLAN + "3", "1=1", "NAME,WATERSHED", b], basins: [PLAN + "9", "1=1", "BASIN", b], nat_historic: [PLAN + "11", "1=1", "*", b],
        zoning: [PLAN + "12", "1=1", "UDO_LABEL", b], sw_pipes: [SWS + "6", "1=1", "OBJECTID", pad(b, 200)], sw_structs: [SWS + "2", "1=1", "OBJECTID", pad(b, 200)],
        sw_channels: [SWS + "4", "1=1", "OBJECTID", pad(b, 200)], sw_facilities: [SWS + "1", "1=1", "SCMID", pad(b, 200)]
      };
      var run = function (target, name, a) {
        return query(a[0], a[1], a[2], a[3], a[4]).then(function (f) { target[name] = f; }, function (e) { target[name] = null; out.errors[name] = e.message; });
      };
      var all = [];
      Object.keys(jobs).forEach(function (k) { all.push(run(out.surr, k, jobs[k])); });
      Object.keys(extra).forEach(function (k) { all.push(run(out, k, extra[k])); });
      return Promise.all(all).then(function () {
        ["buildings", "roads", "tiers"].forEach(function (k) { if (out.surr[k] === null) throw new Error("Durham's " + k + " layer could not be read (" + out.errors[k] + "). Try again in a minute."); });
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

  function build(Graw, rulesData) {
    var P = LS.params(rulesData), by = {}; rulesData.rules.forEach(function (r) { by[r.id] = r; });
    var feat = Graw.parcel[0], attrs = feat.attributes || {};
    var sc = LS.screen(attrs, feat.geometry, Graw.surr, P), res = sc.res, sk = sc.sketch, det = sc.detail;
    var g = sk.lot || LS.esriGeom(feat.geometry);
    if (g.getNumGeometries() > 1) { var big = null; G.parts(g).forEach(function (q) { if (!big || q.getArea() > big.getArea()) big = q; }); g = big; }
    // the frame: the screen's chosen street side, else its first street side, else the street nearest the lot
    var F = det.best ? det.best.F : det.frame0 || null;
    if (!F) {
      var rs = roadSegs(Graw.surr), fr0 = rs.segs.length ? LS.frontage(g, rs.segs, rs.names) : null;
      var main = null;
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
    var R = { min_area: P.min_area, min_width: P.min_width, street_yard: P.street_yard, side: P.side, rear: P.rear };
    var zoning = res.zoning, tier = res.tier || "";
    var reducedOk = tier === "URBAN" || (tier === "SUBURBAN" && (zoning.indexOf("RU") === 0 || zoning === "RS-M"));
    var screened = P.zones.indexOf(zoning) >= 0 && [LS.labels.OUTSIDE, LS.labels.NOT_RES, LS.labels.NOT_ZONED].indexOf(res.label) < 0;

    // streams and water: distances measured on the county shape; buffers drawn 100 ft from every mapped stream / water body
    var streams = (Graw.hydro_lines || []).map(esri).filter(Boolean), water = (Graw.hydro_polys || []).map(esri).filter(Boolean);
    var dStream = streams.length ? Math.min.apply(null, streams.map(function (s) { return s.distance(g); })) : null;
    var dWater = water.length ? Math.min.apply(null, water.map(function (s) { return s.distance(g); })) : null;
    var near = Math.min(dStream == null ? Infinity : dStream, dWater == null ? Infinity : dWater);
    var bufG = null;
    if (near <= STREAM_NEAR_FT) {
      bufG = G.union(streams.concat(water).filter(function (s) { return s.distance(g) <= STREAM_NEAR_FT + BUFFER_FT; }).map(function (s) { return G.buf(s, BUFFER_FT); }));
      bufG = bufG ? bufG.intersection(G.buf(g, 300)) : null;
    }
    var bufF = bufG ? F.to(bufG) : null;

    // the proposed layout: the screen's own best layout, with the test house placed where it fits nearest the middle
    var prop = { mode: "none", poleW: reducedOk ? P.pole_reduced : P.pole_std, poleSide: "right", lineY: 0, shared: false, split: (LB[0] + LB[2]) / 2,
                 house: { cx: (LB[0] + LB[2]) / 2, cy: LB[3] * 0.75, w: P.house_w, d: P.house_d, rot: 0 }, heated: 1200, stories: 2, height: 26 };
    var best = det.best;
    var clearOf = function (env) {
      if (!env || env.isEmpty()) return env;
      var c = env;
      var sheds = others.filter(function (o) { return o.intersects(env); });
      if (sheds.length) c = c.difference(G.buf(G.union(sheds), P.side));
      if (bufF) c = c.difference(bufF);
      return c;
    };
    if (screened && best && best.kind === "flag lot") {
      var cd = best.cand, rear = L.intersection(G.box(LB[0] - 5, cd.rear_y, LB[2] + 5, LB[3] + 5));
      prop.mode = "flag"; prop.poleW = cd.pole_ft; prop.poleSide = cd.side; prop.lineY = cd.rear_y;
      prop.house = placeHouse(clearOf(G.bufMitre(rear, -P.side)), P.house_w, P.house_d, G.centroidXY(rear));
    } else if (screened && best && best.kind === "side-by-side split") {
      var x = best.cand.x, cut = G.box(LB[0] - 5, -5, x, LB[3] + 5), left = L.intersection(cut), right = L.difference(cut);
      var newLot = house && left.intersects(house.getCentroid()) ? right : left;
      prop.mode = "side"; prop.split = x;
      prop.house = placeHouse(clearOf(LS.envelope(newLot, R, null)), P.house_w, P.house_d, G.centroidXY(newLot));
    } else if (screened && house) {
      var hb = G.bounds(house), ry = Math.min(hb[3] + P.rear, LB[3] - 20), rr = L.intersection(G.box(LB[0] - 5, ry, LB[2] + 5, LB[3] + 5));
      prop.mode = "flag"; prop.lineY = ry;
      prop.house = placeHouse(clearOf(G.bufMitre(rr, -P.side)), P.house_w, P.house_d, G.centroidXY(rr));
    } else if (screened) {
      prop.mode = "side";
      var lc = L.intersection(G.box(LB[0] - 5, -5, prop.split, LB[3] + 5));
      prop.house = placeHouse(clearOf(LS.envelope(lc, R, null)), P.house_w, P.house_d, G.centroidXY(lc));
    }

    // site constraints
    var pa = (Graw.prop && Graw.prop[0]) ? Graw.prop[0].attributes : {};
    var pg = (Graw.prop && Graw.prop[0]) ? LS.esriGeom(Graw.prop[0].geometry) : null;
    var named = function (list, key) { var o = []; (list || []).forEach(function (f) { var v = (f.attributes || {})[key]; v = v == null ? "" : String(v).trim(); if (v && o.indexOf(v) < 0) o.push(v); }); return o; };
    var onLot = function (list, key, min) {
      var o = {}; (list || []).forEach(function (f) { var q = esri(f); if (!q) return; var a = q.intersection(g).getArea(); if (a > (min || 1)) { var k = String((f.attributes || {})[key] || "").trim(); o[k] = (o[k] || 0) + a; } });
      return Object.keys(o).map(function (k) { return [k, Math.round(o[k])]; }).sort(function (a, b) { return b[1] - a[1]; });
    };
    var floodHere = onLot(Graw.flood_dev, "ZoneCode");
    var sfha = (Graw.flood_dev || []).filter(function (f) { var z = (f.attributes || {}).ZoneCode; return z && z !== "X" && z !== "0.2 PCT ANNUAL CHANCE FLOOD HAZARD"; }).map(esri).filter(Boolean);
    var steepOn = (Graw.steep || []).map(esri).filter(function (q) { return q && q.intersects(g); }).length;
    var contOn = [], contNear = [];
    (Graw.contours || []).forEach(function (f) { var q = esri(f), e = (f.attributes || {}).ELEV; if (!q || e == null) return; if (q.intersects(g)) { if (contOn.indexOf(e) < 0) contOn.push(e); } else if (q.distance(g) < 30 && contNear.indexOf(e) < 0) contNear.push(e); });
    contOn.sort(function (a, b) { return a - b; }); contNear.sort(function (a, b) { return a - b; });
    var ws = (Graw.watershed || [])[0], wsA = ws ? ws.attributes : null;
    var site = {
      dist_stream: dStream, dist_water: dWater, water_names: named(Graw.hydro_polys, "NAME"), near_water: near <= STREAM_NEAR_FT,
      flood_here: floodHere.map(function (z) { return z[0]; }), flood_sfha_area: floodHere.filter(function (z) { return z[0] !== "X" && z[0] !== "0.2 PCT ANNUAL CHANCE FLOOD HAZARD"; }).reduce(function (a, z) { return a + z[1]; }, 0),
      dist_sfha: sfha.length ? Math.min.apply(null, sfha.map(function (q) { return q.distance(g); })) : null,
      steep_on: steepOn, steep_near: (Graw.steep || []).length, contours_on: contOn, contours_near: contNear,
      watershed: wsA ? wsA.NAME : "", watershed_code: wsA ? String(wsA.WATERSHED || "").trim() : "", basin: named(Graw.basins, "BASIN").join(", "),
      historic_local: res.historic_district, historic_national: (Graw.nat_historic || []).map(esri).filter(function (q) { return q && q.intersects(g); }).length > 0,
      npo: res.npo, zoning: onLot(Graw.zoning, "UDO_LABEL"), soils: onLot(Graw.soils, "DSL_NAME"),
      sw_count: ["sw_pipes", "sw_structs", "sw_channels", "sw_facilities"].reduce(function (a, k) { return a + ((Graw[k] || []).length); }, 0),
      sw_known: ["sw_pipes", "sw_structs", "sw_channels", "sw_facilities"].every(function (k) { return Graw[k] !== null && Graw[k] !== undefined; }),
      errors: Graw.errors || {}
    };

    // accuracy checks (every one computed here, from the same county shape)
    var lotSf = g.getArea(), checks = [];
    var calcSf = pa.CALCULATED_ACRES != null ? pa.CALCULATED_ACRES * 43560 : attrs.CALCULATED_ACRES != null ? attrs.CALCULATED_ACRES * 43560 : null;
    var deedSf = pa.DEEDED_ACRES ? pa.DEEDED_ACRES * 43560 : null;
    var pct = function (a, b) { return Math.abs(a - b) / b * 100; };
    var acreNote = function (v) { return Math.abs(lotSf - v) <= 218; };          // county acres are rounded to 0.01 acre (±218 sf)
    if (calcSf) checks.push({ c: "Lot area vs the county's CALCULATED_ACRES (" + pa.CALCULATED_ACRES + " ac)", r: f0(lotSf) + " sf measured vs " + f0(calcSf) + " sf: " + f1(pct(lotSf, calcSf)) + "% apart" + (acreNote(calcSf) ? ", within the county's rounding to 0.01 acre" : ""), ok: pct(lotSf, calcSf) <= 2 || acreNote(calcSf) });
    if (deedSf) checks.push({ c: "Lot area vs the deeded acreage (" + pa.DEEDED_ACRES + " ac)", r: f1(pct(lotSf, deedSf)) + "% apart" + (acreNote(deedSf) ? ", within rounding" : ""), ok: pct(lotSf, deedSf) <= 2 || acreNote(deedSf) });
    else checks.push({ c: "Lot area vs the deeded acreage", r: "No deeded acreage in county records", ok: null });
    var hd = hausdorff(g, pg);
    checks.push({ c: "Durham's parcel layer vs the copy the screen measures", r: hd == null ? "Durham's parcel layer could not be read" : "Largest difference " + (hd * 12 < 0.01 ? "under 0.01 in" : f1(hd * 12) + " in"), ok: hd == null ? null : hd < 0.5 });
    checks.push({ c: "Drawing vs Durham's own map coordinates", r: af ? "Fitted to " + af.n + " corners of the parcels around the lot; largest error " + (af.worst_ft * 12).toFixed(2) + " in" : "Could not be fitted (Durham's parcel layer did not answer)", ok: af ? af.worst_ft < 0.5 : false });
    var lat = af ? af.cy[2] : 36, merc = (1 / Math.pow(Math.cos(lat * Math.PI / 180), 2) - 1) * 100;
    checks.push({ c: "Units", r: "Measured in NC State Plane feet. Web map units would read this lot " + f0(merc) + "% too large, so they are never used to measure.", ok: true });
    checks.push({ c: "Plat dimensions", r: pa.PLAT_BOOK ? "Plat Book " + String(pa.PLAT_BOOK).replace(/^0+/, "") + ", Page " + String(pa.PLAT_PAGE || "").replace(/^0+/, "") + ": dimensions are not in Durham's GIS; compare with the recorded plat" : "No plat reference in county records", ok: null });
    checks.push({ c: "House outline vs the 2025 aerial", r: house ? "County building outline " + f0(sk.house.getArea()) + " sf. Switch the Site plan to the 2025 aerial and look for decks, porches or additions the outline leaves out." : "No building outline on the lot", ok: null });

    // the parcels around the lot, as Durham's server gives them in lon/lat (for drawing and the live outline check)
    var parcelsLL = { type: "FeatureCollection", features: (Graw.around4326 || []).filter(function (f) { return f.geometry && f.geometry.rings; }).map(function (f) {
      return { type: "Feature", properties: { PIN: (f.attributes || {}).PIN }, geometry: { type: "Polygon", coordinates: f.geometry.rings } }; }) };

    var q = {}; rulesData.rules.forEach(function (r) { q[r.id] = { q: dq(r.quote), s: r.section }; });
    var capR = by.reduced_pole_house_cap || {};
    return {
      generated: today(), pin: res.pin, address: res.parcel_address || pa.LOCATION_ADDR || "", zip: pa.PHYADDR_ZIP || attrs.PHYADDR_ZIP || "",
      M: M, FA: FA, east_is_plus_x: FA.a > 0, screened: screened,
      lot: ringOf(L), house: house ? ringOf(house) : null, sheds: others.map(ringOf).filter(Boolean),
      bldgs: (Graw.surr.buildings || []).map(esri).filter(Boolean).map(function (b2) { return ringOf(F.to(b2)); }).filter(Boolean),
      buffers: bufF ? ringsOf(bufF) : [], streams: streams.filter(function (s) { return s.distance(g) < 600; }).map(function (s) { return linesOf(F.to(s)); }).reduce(function (a, b2) { return a.concat(b2); }, []),
      parcels: parcelsLL, proposed: prop,
      rules: { minArea: P.min_area, minWidth: P.min_width, street: P.street_yard, side: P.side, rear: P.rear, poleStd: P.pole_std, poleRed: P.pole_reduced,
               frontFlag: P.front_lot_width_flag, cap: capR.value || 1200, capStories: 2, capHeight: 32, reducedOk: reducedOk, tier: tier, zoning: zoning,
               draft: !Object.keys(by).filter(function (k) { return ["min_lot_area", "min_lot_width", "street_yard", "side_yard", "rear_yard", "flag_pole_standard", "flag_pole_reduced", "flag_remaining_lot_width"].indexOf(k) >= 0; }).every(function (k) { return by[k].approved === true; }),
               amended: (by.min_lot_area || {}).last_amended || "" },
      quotes: q, screen: res, corner: res.corner,
      parcel: { pin: pa.PIN || res.pin, calc_ac: pa.CALCULATED_ACRES, deeded_ac: pa.DEEDED_ACRES, plat_book: String(pa.PLAT_BOOK || "").replace(/^0+/, ""), plat_page: String(pa.PLAT_PAGE || "").replace(/^0+/, ""),
                land: pa.TOTAL_LAND_VALUE_ASSESSED, bldg: pa.TOTAL_BLDG_VALUE_ASSESSED, obldg: pa.TOTAL_OBLDG_VALUE, total: pa.TOTAL_PROP_VALUE, heated: pa.HEATED_AREA, lot_area: lotSf },
      site: site, checks: checks, affine: af, house_sf: sk.house ? sk.house.getArea() : null
    };
  }

  // ── the interactive report ───────────────────────────────────────────────────────────────────────────────────────
  // geometry in feet (frame coordinates)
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
  function clone(o) { return JSON.parse(JSON.stringify(o)); }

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
    zoomEl.innerHTML = '<button type="button" aria-label="Zoom in">+</button><button type="button" aria-label="Zoom out">−</button>';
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
    self.setVisible = function (id, v) {
      layers.forEach(function (L) { if (L.id === id) L.visible = v; });
      overlays.forEach(function (O) { if (O.id === id) O.visible = v; });
      self.render(); refreshOverlays();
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
          var drag = L.drag ? ' data-drag="' + L.drag + '"' : "";
          if (L.type === "circle") {
            var p = toPx(f.geometry.coordinates);
            out.push('<circle cx="' + p[0] + '" cy="' + p[1] + '" r="' + P.radius + '" fill="' + P.fill + '" stroke="' + col + '" stroke-width="' + P.width + '"' + drag + "/>");
            return;
          }
          var path = geomPath(f.geometry);
          if (L.type === "fill") out.push('<path d="' + path + '" fill="' + col + '" fill-opacity="' + P.opacity + '" fill-rule="evenodd"' + (P.outline ? ' stroke="' + (P.outline === "prop" ? col : P.outline) + '" stroke-width="' + (P.width || 1) + '"' + (P.dash ? ' stroke-dasharray="' + P.dash + '"' : "") : ' stroke="none"') + drag + "/>");
          else out.push('<path d="' + path + '" fill="none" stroke="' + col + '" stroke-opacity="' + (P.opacity == null ? 1 : P.opacity) + '" stroke-width="' + P.width + '"' + (P.dash ? ' stroke-dasharray="' + P.dash + '"' : "") + ' stroke-linejoin="round" stroke-linecap="round"' + drag + "/>");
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

  var LAYERS = [
    { id: "streams", name: "Streams and water bodies", svc: "PublicServices/Environmental", show: "0,8" },
    { id: "buffers", name: "Stream buffers (100 ft, drawn from mapped streams)", vector: true },
    { id: "flood", name: "Flood zones", svc: "PublicServices/Environmental", show: "6" },
    { id: "contours", name: "2 ft contours", svc: "PublicServices/Environmental", show: "3" },
    { id: "steep", name: "Steep slopes (25% or more)", svc: "PublicServices/Environmental", show: "9" },
    { id: "basins", name: "Stormwater regulatory basins", svc: "PublicServices/Planning", show: "9" },
    { id: "watershed", name: "Watershed protection overlay", svc: "PublicServices/Planning", show: "3" },
    { id: "historic", name: "Historic districts (local and national)", svc: "PublicServices/Planning", show: "10,11" },
    { id: "npo", name: "Neighborhood Protection Overlay", svc: "PublicServices/Planning", show: "0" },
    { id: "soils", name: "Soils", svc: "PublicServices/Environmental", show: "4" },
    { id: "zoning", name: "Zoning", svc: "PublicServices/Planning", show: "12" },
    { id: "tiers", name: "Development tiers", svc: "PublicServices/Planning", show: "5" },
    { id: "swinfra", name: "Public stormwater pipes, structures and channels", svc: "PublicWorksServices/StormwaterSystem", show: "1,2,4,5,6" },
    { id: "bldgs", name: "Building outlines (Durham impervious surfaces)", vector: true }
  ];
  var NA = ["Sanitary sewer lines", "Water lines"];
  var PILL = { yes: "Yes", no: "No", cond: "Condition", verify: "Verify", na: "Not used" };
  var KEY = [["lot", "Lot (county tax map)"], ["parcels", "Neighboring parcels (Durham)"], ["front", "Front lot (keeps the house)"], ["rear", "Rear lot"], ["pole", "Pole (driveway strip)"],
             ["newline", "New lot line (drag)"], ["exist", "Existing house (county outline)"], ["newhouse", "New house (drag; dot rotates)"], ["shed", "Shed or accessory building"],
             ["buffer", "Stream buffer (100 ft)"], ["fail", "Breaks a rule"]];

  function mount(root, D, keep) {
    var RU = D.rules, M = D.M, Q = D.quotes, EAST = D.east_is_plus_x;
    var $ = function (s) { return root.querySelector(s); }, $$ = function (s) { return Array.prototype.slice.call(root.querySelectorAll(s)); };
    var ll = function (p) { return [M.p0 * p[0] + M.p1 * p[1] + M.p2, M.q0 * p[0] + M.q1 * p[1] + M.q2]; };
    var DET = M.p0 * M.q1 - M.p1 * M.q0;
    var fr = function (lngLat) { var a = lngLat[0] - M.p2, b = lngLat[1] - M.q2; return [(M.q1 * a - M.p1 * b) / DET, (-M.q0 * a + M.p0 * b) / DET]; };
    var LOT = D.lot, LB = bounds(LOT), VYS = LOT.map(function (p) { return p[1]; });
    var EXIST = D.house, SHEDS = D.sheds, BUF = D.buffers;
    var S = keep.S || (keep.S = clone(D.proposed));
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

    // ── the calculation: every number on the report comes from here ─────────────────────────────────────────────
    function calc() {
      var C = { mode: S.mode, rows: [], issues: [], notes: [], fire: [], geo: {} };
      var ex = EXIST; C.geo.exist = ex;
      var nh = rect(S.house); C.geo.newHouse = nh;
      C.lotArea = area(LOT);
      if (S.mode === "flag") {
        var y1 = S.lineY, P = pole(S.poleW, S.poleSide, y1);
        var below = clip(LOT, "y", y1, false), rearR = clip(LOT, "y", y1, true);
        var jb = G.polygon(below).buffer(0), jp = G.polygon(P.ring).buffer(0).intersection(jb), jf = jb.difference(jp);   // the pole and front lot, kept inside the lot
        C.poleArea = jp.getArea(); C.frontArea = jf.getArea(); C.rearArea = area(rearR);
        C.flagArea = C.rearArea + C.poleArea; C.poleWidth = S.poleW; C.poleLen = y1 - LB[1];
        var sp10 = span(LOT, RU.street); C.frontWidth = sp10 ? sp10[1] - sp10[0] - P.hAt(RU.street) : 0;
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
        C.exToNewLines = Math.min(C.rearYard, C.gap);
        C.newLot = rearR;
        var fp = S.house.w * S.house.d; C.impHouse = fp / C.flagArea * 100; C.impMax = (fp + C.poleArea) / C.flagArea * 100;
      } else if (S.mode === "side") {
        var s = S.split, Lft = clip(LOT, "x", s, false), Rgt = clip(LOT, "x", s, true);
        var exOnLeft = ex ? ex.reduce(function (a, p) { return a + p[0] / ex.length; }, 0) < s : true;
        var exLot = exOnLeft ? Lft : Rgt, newLot = exOnLeft ? Rgt : Lft;
        C.lotA = area(exLot); C.lotB = area(newLot);
        var w10 = function (r) { var q = span(r, RU.street); return q ? q[1] - q[0] : 0; };
        C.widthA = w10(exLot); C.widthB = w10(newLot);
        if (ex) { var exB2 = bounds(ex); C.crosses = exB2[0] < s && exB2[2] > s; C.exToSplit = C.crosses ? 0 : Math.min.apply(null, ex.map(function (p) { return Math.abs(p[0] - s); })); }
        else { C.crosses = false; C.exToSplit = Infinity; }
        var nb = bounds(newLot), st = [], rr = [], sd = [];
        edges(newLot).forEach(function (e) {
          var my2 = (e[0][1] + e[1][1]) / 2, horiz = Math.abs(e[1][1] - e[0][1]) < Math.abs(e[1][0] - e[0][0]);
          if (horiz && my2 < nb[1] + 0.25 * (nb[3] - nb[1])) st.push(e); else if (horiz && my2 > nb[1] + 0.75 * (nb[3] - nb[1])) rr.push(e); else sd.push(e);
        });
        C.inNew = nh.every(function (p) { return inside(p, newLot); }) && edgesDist(edges(nh), edges(newLot)) > 0;
        C.nStreet = C.inNew ? edgesDist(edges(nh), st) : 0; C.nSide = C.inNew ? edgesDist(edges(nh), sd) : 0; C.nRear = C.inNew ? edgesDist(edges(nh), rr) : 0;
        C.newToLines = Math.min(C.nStreet, C.nSide, C.nRear);
        C.shedsHouse = SHEDS.some(function (q) { return polyDist(q, nh) === 0; });
        C.shedsLine = SHEDS.some(function (q) { var b = bounds(q); return b[0] < s && b[2] > s; });
        C.geo.lotA = exLot; C.geo.lotB = newLot; C.geo.split = [[s, LB[1] - 2], [s, LB[3] + 2]];
        C.exToNewLines = C.exToSplit; C.newLot = newLot;
        C.impHouse = S.house.w * S.house.d / C.lotB * 100; C.impMax = C.impHouse;
      }
      if (S.mode !== "none") rows(C);
      return C;
    }
    var T = "Sec. 7.1.2B dimensional table for single family detached houses. RU-5 column, as published: ";
    function row(C, id, req, sec, need, have, status, why, quote) {
      C.rows.push({ id: id, req: req, sec: sec, need: need, have: have, status: status, why: why || "", quote: quote || "" });
      if (status === "no") C.issues.push(why);
    }
    function rows(C) {
      var q = function (id) { return Q[id] ? "“" + Q[id].q + "”" : ""; }, s = function (id, d) { return (Q[id] || {}).s || d; };
      var Am = RU.minArea, Wm = RU.minWidth, tierName = cap1(String(RU.tier || "unknown").toLowerCase());
      if (C.mode === "flag") {
        row(C, "fa", "Lot area, front lot", "Sec. 7.1.2B", f0(Am) + " sf minimum", f0(C.frontArea) + " sf", ge(C.frontArea, Am) ? "yes" : "no", "Front lot " + f0(C.frontArea) + " sf, " + f0(Am) + " sf required", T + q("min_lot_area") + ". The RU-5 value is " + f0(Am) + ".");
        row(C, "ra", "Lot area, rear (flag) lot", "Sec. 7.1.2B", f0(Am) + " sf minimum", f0(C.rearArea) + " sf without the pole (" + f0(C.flagArea) + " sf with it)", ge(C.rearArea, Am) ? "yes" : "no", "Rear lot " + f0(C.rearArea) + " sf, " + f0(Am) + " sf required", T + q("min_lot_area") + ". The RU-5 value is " + f0(Am) + ".");
        row(C, "rw", "Lot width, rear lot", "Sec. 7.1.2B", Wm + " ft minimum", f1(C.rearWidth) + " ft", ge(C.rearWidth, Wm) ? "yes" : "no", "Rear lot width " + f1(C.rearWidth) + " ft, " + Wm + " ft required", T + q("min_lot_width") + ". The RU-5 value is " + Wm + " (the “2” after 100 is a footnote mark).");
        row(C, "ps", "Flag pole width, standard", s("flag_pole_standard"), RU.poleStd + " ft minimum", reduced() ? "Not used; the reduced pole option is selected" : S.poleW + " ft", reduced() ? "na" : "yes", "", q("flag_pole_standard"));
        row(C, "pr", "Flag pole width, reduced option", s("flag_pole_reduced"), RU.poleRed + " ft minimum; Urban Tier, or RU / RS-M zoning in the Suburban Tier", reduced() ? S.poleW + " ft; the lot is in the " + tierName + " Tier" : "Not used", reduced() ? (RU.reducedOk ? "yes" : "no") : "na", "The reduced pole is only allowed in the Urban Tier (or RU / RS-M in the Suburban Tier)", q("flag_pole_reduced"));
        var fw = reduced() ? RU.frontFlag : Wm;
        row(C, "fw", "Remaining front lot width", reduced() ? s("flag_remaining_lot_width") : "Sec. 7.1.2B", fw + " ft minimum", f1(C.frontWidth) + " ft, measured " + RU.street + " ft back from the street", ge(C.frontWidth, fw) ? "yes" : "no", "Front lot width " + f1(C.frontWidth) + " ft, " + fw + " ft required", reduced() ? q("flag_remaining_lot_width") : T + q("min_lot_width") + ".");
        row(C, "ry", "Rear yard behind the existing house", "Sec. 7.1.2B", RU.rear + " ft minimum", f1(C.rearYard) + " ft", ge(C.rearYard, RU.rear) ? "yes" : "no", "Rear yard " + f1(C.rearYard) + " ft, " + RU.rear + " ft required", T + q("rear_yard") + ". The RU-5 value is " + RU.rear + ".");
        row(C, "sy", "Side yard, existing house to the pole", "Sec. 7.1.2B", RU.side + " ft minimum", C.gap > 0 ? f1(C.gap) + " ft" : "The pole runs into the house", ge(C.gap, RU.side) ? "yes" : "no", C.gap > 0 ? "Side yard " + f1(C.gap) + " ft, " + RU.side + " ft required" : "The pole overlaps the existing house", T + q("side_yard") + ". The RU-5 value is " + RU.side + ".");
        row(C, "fs", "Side yards on the flag lot", s("flag_lot_side_yards"), "Every lot line is a side yard: " + RU.side + " ft minimum", C.inRear ? "New house " + f1(C.newSetback) + " ft from the nearest line" : "The new house is not inside the rear lot", C.inRear && ge(C.newSetback, RU.side) ? "yes" : "no", C.inRear ? "New house " + f1(C.newSetback) + " ft from a lot line, " + RU.side + " ft required" : "The new house must sit inside the rear lot", q("flag_lot_side_yards"));
        if (reduced()) {
          row(C, "cap", "House size cap with a reduced pole", s("reduced_pole_house_cap"), f0(RU.cap) + " heated sf maximum; lesser of " + RU.capStories + " stories or " + RU.capHeight + " ft", f0(S.heated) + " heated sf, " + S.stories + " " + (S.stories === 1 ? "story" : "stories") + ", " + S.height + " ft", "yes", "", q("reduced_pole_house_cap"));
          row(C, "plat", "Recorded plat note", s("plat_note"), "Plat must state the house size limit", "To be added when the plat is recorded", "cond", "", q("plat_note"));
          row(C, "sus", "Sustainable feature", s("sustainable_feature"), "One approved feature (for example a ribbon driveway, solar, spray foam insulation, WaterSense fixtures)", "Not chosen yet", "cond", "", q("sustainable_feature").replace(/ [123],/g, ","));
        } else {
          row(C, "cap", "House size cap with a reduced pole", s("reduced_pole_house_cap"), "Applies only to poles under " + RU.poleStd + " ft", "Not used with a " + S.poleW + " ft pole", "na", "", q("reduced_pole_house_cap"));
        }
        row(C, "drv", "Shared driveway agreement", s("shared_driveway"), "Recorded shared access agreement if a driveway is shared", S.shared ? "Shared: an agreement is required, and the front lot's driveway must be new or relocated" : "Not shared: the front house's parking must move out of the pole", "cond", "", q("shared_driveway"));
      } else {
        row(C, "la", "Lot area, lot with the existing house", "Sec. 7.1.2B", f0(Am) + " sf minimum", f0(C.lotA) + " sf", ge(C.lotA, Am) ? "yes" : "no", "Existing house lot " + f0(C.lotA) + " sf, " + f0(Am) + " sf required", T + q("min_lot_area") + ". The RU-5 value is " + f0(Am) + ".");
        row(C, "lb", "Lot area, new lot", "Sec. 7.1.2B", f0(Am) + " sf minimum", f0(C.lotB) + " sf", ge(C.lotB, Am) ? "yes" : "no", "New lot " + f0(C.lotB) + " sf, " + f0(Am) + " sf required", T + q("min_lot_area") + ". The RU-5 value is " + f0(Am) + ".");
        row(C, "wa", "Lot width, lot with the existing house", "Sec. 7.1.2B", Wm + " ft minimum", f1(C.widthA) + " ft", ge(C.widthA, Wm) ? "yes" : "no", "Existing house lot width " + f1(C.widthA) + " ft, " + Wm + " ft required", T + q("min_lot_width") + ". The RU-5 value is " + Wm + ".");
        row(C, "wb", "Lot width, new lot", "Sec. 7.1.2B", Wm + " ft minimum", f1(C.widthB) + " ft", ge(C.widthB, Wm) ? "yes" : "no", "New lot width " + f1(C.widthB) + " ft, " + Wm + " ft required", T + q("min_lot_width") + ". The RU-5 value is " + Wm + ".");
        if (EXIST) row(C, "xs", "Side yard, existing house to the new line", "Sec. 7.1.2B", RU.side + " ft minimum", C.crosses ? "The new line runs through the house" : f1(C.exToSplit) + " ft", !C.crosses && ge(C.exToSplit, RU.side) ? "yes" : "no", C.crosses ? "The new lot line runs through the existing house" : "Side yard " + f1(C.exToSplit) + " ft, " + RU.side + " ft required", T + q("side_yard") + ". The RU-5 value is " + RU.side + ".");
        var ok = C.inNew && ge(C.nStreet, RU.street) && ge(C.nSide, RU.side) && ge(C.nRear, RU.rear);
        row(C, "ns", "New house yards (street / side / rear)", "Sec. 7.1.2B", RU.street + " / " + RU.side + " / " + RU.rear + " ft minimum", C.inNew ? f1(C.nStreet) + " / " + f1(C.nSide) + " / " + f1(C.nRear) + " ft" : "The new house is not inside the new lot", ok ? "yes" : "no",
          !C.inNew ? "The new house must sit inside the new lot" : (C.nStreet < RU.street ? "Street yard " + f1(C.nStreet) + " ft, " + RU.street + " ft required" : C.nSide < RU.side ? "Side yard " + f1(C.nSide) + " ft, " + RU.side + " ft required" : "Rear yard " + f1(C.nRear) + " ft, " + RU.rear + " ft required"),
          T + q("street_yard") + " / " + q("side_yard") + " / " + q("rear_yard") + ".");
      }
      if (BUF.length) {
        var hit = BUF.some(function (b) { return polyDist(b, C.geo.newHouse) === 0; });
        row(C, "buf", "Stream buffer", "Sec. 8.5.4B", "No new house inside a stream buffer (" + BUFFER_FT + " ft drawn; plus a 10 ft setback)", hit ? "The new house is inside the drawn buffer" : "Outside the drawn buffer", hit ? "no" : "verify", "The new house is inside a mapped stream buffer", q("stream_buffer_table") + " " + q("stream_buffer_measure"));
      }
      var wsc = D.site.watershed_code;
      if (wsc) {
        var fjb = /^(F\/J-B|E-B)/.test(wsc);
        var imp = fjb ? (C.impMax <= 24 ? "yes" : C.impMax <= 70 ? "verify" : "no") : "verify";
        row(C, "imp", "Impervious surface (" + D.site.watershed + ")", "Sec. 8.7.2B", fjb ? "24% (low density option) or 70% (high density option)" : "See the Sec. 8.7.2B table for " + wsc,
          C.mode === "flag" ? f1(C.impHouse) + "% for the house alone; up to " + f1(C.impMax) + "% if the whole pole is paved" : f1(C.impHouse) + "% for the house alone (driveway not drawn)",
          imp, "Impervious " + f1(C.impMax) + "%, over the 70% limit", q("watershed_impervious") + (fjb ? " The table row: " + q("watershed_fjb_eb_limits") + " " + q("watershed_stormwater_exempt") : ""));
      }
      if (C.newToLines <= 5.0 + 1e-9) C.fire.push("New house " + f1(C.newToLines) + " ft from a lot line");
      if (EXIST && C.exToNewLines <= 5.0 + 1e-9) C.fire.push("Existing house " + f1(Math.max(0, C.exToNewLines)) + " ft from a new lot line");
      if (C.fire.length) row(C, "fire", "Fire separation (building code, not UDO)", "NC Residential Code R302.1", "Walls within 5 ft of a lot line", C.fire.join("; "), "verify", "", "Fire-rated wall required (NC Residential Code R302.1), verify with designer.");
      if (C.shedsPole) C.notes.push("A shed or accessory building sits in the pole's path and would need removal.");
      if (C.shedsHouse) C.notes.push("A shed or accessory building overlaps the new house and would need removal.");
      if (C.shedsLine) C.notes.push("A shed or accessory building sits on the new lot line and would need removal.");
      if (D.corner) C.notes.push("Corner lot: the site plan measures yards from " + "the street along the bottom of the plan; confirm the street yards with Planning.");
      if (S.heated > S.house.w * S.house.d * S.stories) C.notes.push("Heated area is larger than the footprint times the stories; check the design (verify with designer).");
    }

    // ── map ────────────────────────────────────────────────────────────────────────────────────────────────────────
    var W2 = W + "/", EXPORT = "/MapServer/export?bboxSR=3857&imageSR=3857&format=png32&transparent=true&dpi=96&f=image&layers=show:";
    var mapEl = $("#lr-map");
    var map = new SvgMap(mapEl, {
      minZoom: 14, maxZoom: 22, base: keep.base || "street",
      bases: { street: { url: null, attribution: "Street map: City of Durham buildings, pavement and roads" },
               aerial: { url: W2 + "Rasters/Ortho2025/MapServer/tile/{z}/{y}/{x}", maxzoom: 20, attribution: "2025 aerial: City of Durham" } },
      overlays: [{ id: "base-imp", url: W2 + "CachedServices/Impervious_Surfaces" + EXPORT + "0", visible: true, base: true },
                 { id: "base-roads", url: W2 + "CartographicServices/Roads" + EXPORT + "0", visible: true, base: true }]
        .concat(LAYERS.filter(function (L) { return !L.vector; }).map(function (L) { return { id: "r-" + L.id, url: W2 + L.svc + EXPORT + L.show, visible: false }; })),
      cursors: { move: "move", rot: "crosshair", line: "ns-resize", split: "ew-resize" },
      onDragStart: function (k, lngLat) { dragStart(k, lngLat); }, onDrag: function (lngLat) { dragMove(lngLat); }, onDragEnd: function () { drag = null; }
    });
    ACTIVE_MAP = { map: map, el: mapEl };
    function fc(list) { return { type: "FeatureCollection", features: list }; }
    function poly(r, props) { var c = r.map(ll); c.push(c[0]); return { type: "Feature", properties: props || {}, geometry: { type: "Polygon", coordinates: [c] } }; }
    function line(pts, props) { return { type: "Feature", properties: props || {}, geometry: { type: "LineString", coordinates: pts.map(ll) } }; }
    function pt(p, props) { return { type: "Feature", properties: props || {}, geometry: { type: "Point", coordinates: ll(p) } }; }
    [["buffers", "buffers", "fill", { color: "#0ea5e9", opacity: 0.18, outline: "#0284c7" }, true],
     ["bldgs", "bldgs", "line", { color: "#334155", width: 1.2, dash: "4 2" }, false],
     ["parcels", "parcels", "line", { color: "#7c2d12", width: 1.4, opacity: 0.9 }],
     ["front", "front", "fill", { color: "#3b82f6", opacity: 0.2 }], ["rear", "rear", "fill", { color: "#16a34a", opacity: 0.22 }],
     ["lots", "lots", "fill", { color: "prop", opacity: 0.2 }], ["pole", "pole", "fill", { color: "#f59e0b", opacity: 0.45, outline: "#d97706", width: 2 }],
     ["fail", "fail", "line", { color: "#dc2626", width: 4 }], ["lot", "lot", "line", { color: "#facc15", width: 3.5 }],
     ["exist", "exist", "fill", { color: "#334155", opacity: 0.12, outline: "#0f172a", width: 2 }],
     ["sheds", "sheds", "fill", { color: "#ef4444", opacity: 0.1, outline: "#ef4444", width: 2, dash: "5 3" }],
     ["newline", "newline", "line", { color: "#dc2626", width: 4, dash: "10 6" }], ["newline-hit", "newline", "line", { color: "#000", width: 22, opacity: 0.001 }, true, "line"],
     ["split", "split", "line", { color: "#dc2626", width: 4, dash: "10 6" }], ["split-hit", "split", "line", { color: "#000", width: 22, opacity: 0.001 }, true, "split"],
     ["newhouse", "newhouse", "fill", { color: "prop", opacity: 0.3, outline: "prop", width: 2.5 }, true, "move"],
     ["dims", "dims", "line", { color: "#0f172a", width: 1.6 }],
     ["handle", "handle", "circle", { color: "#7c3aed", fill: "#fff", radius: 8, width: 3 }, true, "rot"]
    ].forEach(function (a) { map.addLayer({ id: a[0], source: a[1], type: a[2], paint: a[3], visible: a[4] !== false, drag: a[5] }); });
    function bboxLL(r, pd) {
      var b = bounds(r), c = [[b[0] - pd, b[1] - pd], [b[2] + pd, b[1] - pd], [b[2] + pd, b[3] + pd], [b[0] - pd, b[3] + pd]].map(ll);
      var xs = c.map(function (p) { return p[0]; }), ys = c.map(function (p) { return p[1]; });
      return [[Math.min.apply(null, xs), Math.min.apply(null, ys)], [Math.max.apply(null, xs), Math.max.apply(null, ys)]];
    }
    // Durham's parcel layer (as Durham's own server gave it, in lon/lat) vs the outline we measure
    (function () {
      map.setData("parcels", D.parcels);
      var el = $("#lr-parcel-badge"), me = (D.parcels.features || []).filter(function (f) { return f.properties.PIN === D.parcel.pin; })[0];
      if (!me) { el.className = "lr-badge amber"; el.textContent = "Durham's parcel layer could not be checked against the lot outline."; return; }
      var pts = me.geometry.coordinates[0].map(fr);
      var d1 = Math.max.apply(null, pts.map(function (p) { return Math.min.apply(null, edges(LOT).map(function (e) { return ptSeg(p, e[0], e[1]); })); }));
      var d2 = Math.max.apply(null, LOT.map(function (p) { return Math.min.apply(null, edges(pts).map(function (e) { return ptSeg(p, e[0], e[1]); })); }));
      var dd = Math.max(d1, d2);
      el.className = "lr-badge " + (dd < 0.5 ? "green" : "red");
      el.textContent = dd < 0.5 ? "Lot outline matches Durham's live parcel layer (largest difference " + (dd * 12).toFixed(2) + " in)." : "Lot outline differs from Durham's live parcel layer by " + f1(dd) + " ft. Do not rely on this drawing.";
    })();

    var drag = null, MEAS = !!keep.meas;
    function draw() {
      var C = calc(); keep.C = C;
      map.clearLabels();
      var bad = function (id) { return C.rows.some(function (r) { return r.id === id && r.status === "no"; }); };
      var set = function (s, f) { map.setData(s, f); };
      set("lot", fc([poly(LOT)]));
      set("exist", fc(EXIST ? [poly(EXIST)] : []));
      set("sheds", fc(SHEDS.map(function (r) { return poly(r); })));
      set("bldgs", fc(D.bldgs.map(function (r) { return poly(r); })));
      set("buffers", fc(BUF.map(function (r) { return poly(r); })));
      var fails = [], dims = [];
      if (S.mode === "none") {
        ["front", "rear", "pole", "lots", "split", "newline", "newhouse", "handle"].forEach(function (k) { set(k, fc([])); });
      } else {
        var houseBad = C.mode === "flag" ? bad("fs") || bad("buf") : bad("ns") || bad("buf");
        set("newhouse", fc([poly(C.geo.newHouse, { c: houseBad ? "#dc2626" : "#7c3aed" })]));
        var h = S.house, a = h.rot * Math.PI / 180, hp = [h.cx - Math.sin(a) * (h.d / 2 + 7), h.cy + Math.cos(a) * (h.d / 2 + 7)];
        set("handle", fc([pt(hp)]));
      }
      if (C.mode === "flag") {
        set("front", fc(C.geo.front.map(function (r) { return poly(r); }))); set("rear", fc([poly(C.geo.rear)])); set("pole", fc(C.geo.pole.map(function (r) { return poly(r); })));
        set("lots", fc([])); set("split", fc([])); set("newline", fc([line(C.geo.newLine)]));
        if (bad("fa") || bad("fw")) C.geo.front.forEach(function (r) { fails.push(poly(r)); }); if (bad("ra") || bad("rw")) fails.push(poly(C.geo.rear));
        if (bad("sy")) C.geo.pole.forEach(function (r) { fails.push(poly(r)); });
        if (MEAS) {             // measurements only when asked for (Ash: no clutter on the plan; the numbers are in the panel)
          var exB = bounds(EXIST), mx = (exB[0] + exB[2]) / 2;
          dims.push(line([[mx, exB[3]], [mx, S.lineY]])); map.label(ll([mx, (exB[3] + S.lineY) / 2]), f1(C.rearYard) + " ft", bad("ry") ? "bad" : "");
          var py = Math.min(S.lineY * 0.42, S.lineY - 6), sx = sideX(py, S.poleSide), sg = S.poleSide === "left" ? 1 : -1;
          if (sx != null) { dims.push(line([[sx, py], [sx + sg * pole(S.poleW, S.poleSide, S.lineY).hAt(py), py]])); map.label(ll([sx + sg * S.poleW / 2, py - 5]), S.poleW + " ft", ""); }
          var gy = (exB[1] + exB[3]) / 2, ex2 = S.poleSide === "left" ? exB[0] : exB[2], gx = sideX(gy, S.poleSide);
          if (C.gap > 0 && gx != null) { var px = gx + sg * S.poleW; dims.push(line([[ex2, gy], [px, gy]])); map.label(ll([(ex2 + px) / 2, gy + 4]), f1(C.gap) + " ft", bad("sy") ? "bad" : ""); }
        }
      } else if (C.mode === "side") {
        set("front", fc([])); set("rear", fc([])); set("pole", fc([])); set("newline", fc([]));
        set("lots", fc([poly(C.geo.lotA, { c: "#3b82f6" }), poly(C.geo.lotB, { c: "#16a34a" })]));
        set("split", fc([line(C.geo.split)]));
        if (bad("la") || bad("wa")) fails.push(poly(C.geo.lotA)); if (bad("lb") || bad("wb")) fails.push(poly(C.geo.lotB));
        if (MEAS && EXIST) { var eb = bounds(EXIST), gy2 = (eb[1] + eb[3]) / 2, ex3 = Math.abs(eb[0] - S.split) < Math.abs(eb[2] - S.split) ? eb[0] : eb[2];
          if (!C.crosses) { dims.push(line([[ex3, gy2], [S.split, gy2]])); map.label(ll([(ex3 + S.split) / 2, gy2 + 4]), f1(C.exToSplit) + " ft", bad("xs") ? "bad" : ""); } }
      }
      set("fail", fc(fails)); set("dims", fc(dims));
      map.render();
      panel(C); table(C); summaryLive(C);
    }

    // ── panels ─────────────────────────────────────────────────────────────────────────────────────────────────────
    function isProposed() { var p = D.proposed; return JSON.stringify([S.mode, S.poleW, S.poleSide, S.lineY, S.shared, S.house, S.heated, S.stories, S.height, S.split]) === JSON.stringify([p.mode, p.poleW, p.poleSide, p.lineY, p.shared, p.house, p.heated, p.stories, p.height, p.split]); }
    function table(C) {
      var tb = $("#lr-req tbody"); if (!tb) return;
      tb.innerHTML = C.rows.map(function (r) {
        return '<tr class="' + (r.status === "no" ? "bad" : "") + '"><td><b>' + esc(r.req) + "</b>" + (r.status === "no" ? '<div class="lr-why">' + esc(r.why) + "</div>" : "") +
          (r.quote ? "<details><summary>UDO text</summary><p>" + esc(r.quote) + "</p></details>" : "") + '</td><td class="nw">' + esc(r.sec) + "</td><td>" + esc(r.need) + "</td><td>" + esc(r.have) +
          '</td><td class="nw"><span class="lr-pill ' + r.status + '">' + PILL[r.status] + "</span></td></tr>";
      }).join("");
      var n = C.rows.filter(function (r) { return r.status === "no"; }).length;
      $("#lr-req-state").innerHTML = isProposed() ? "Showing the <b>proposed layout</b>." : "Showing <b>your changes</b> from the Site plan. <button type='button' class='lr-lnk' data-lr-reset>Reset to proposed layout</button>";
      var cnt = $("#lr-req-count"); cnt.textContent = n ? n + " rule" + (n > 1 ? "s" : "") + " not met" : "No dimensional rule broken"; cnt.className = "lr-badge " + (n ? "red" : "green");
    }
    function panel(C) {
      var box = $("#lr-live"); if (!box) return;
      if (S.mode === "none") { box.innerHTML = '<div class="lr-live-h na">Not screened</div><p class="lr-note">' + esc(cap1((D.screen.why || []).join("; ") || "This lot is outside what Lotline screens.")) + "</p>"; return; }
      var n = C.issues.length;
      var kv = C.mode === "flag"
        ? [["Front lot", f0(C.frontArea) + " sf"], ["Rear lot", f0(C.rearArea) + " sf"], ["Rear lot width", f1(C.rearWidth) + " ft"], ["Front lot width", f1(C.frontWidth) + " ft"],
           ["Pole", S.poleW + " ft × " + f1(C.poleLen) + " ft"], ["Rear yard", f1(C.rearYard) + " ft"], ["House to pole", C.gap > 0 ? f1(C.gap) + " ft" : "overlaps"], ["New house to lines", C.inRear ? f1(C.newSetback) + " ft" : "outside"],
           ["New house", S.house.w + " × " + S.house.d + " ft"]]
        : [["Lot with house", f0(C.lotA) + " sf"], ["New lot", f0(C.lotB) + " sf"], ["Widths", f1(C.widthA) + " / " + f1(C.widthB) + " ft"], ["House to new line", !EXIST ? "no house" : C.crosses ? "crosses" : f1(C.exToSplit) + " ft"],
           ["New house", S.house.w + " × " + S.house.d + " ft"]];
      box.innerHTML = '<div class="lr-live-h ' + (n ? "bad" : "ok") + '">' + (n ? n + " rule" + (n > 1 ? "s" : "") + " not met" : "Meets the screened dimensional rules") + "</div>" +
        (n ? '<ul class="lr-iss">' + C.issues.map(function (i) { return "<li>" + esc(i) + "</li>"; }).join("") + "</ul>" : "") +
        '<dl class="lr-kv">' + kv.map(function (k) { return "<dt>" + k[0] + "</dt><dd>" + k[1] + "</dd>"; }).join("") + "</dl>" +
        (C.fire.length ? '<p class="lr-note warn">Fire-rated wall required (NC Residential Code R302.1), verify with designer. (' + esc(C.fire.join("; ")) + ")</p>" : "") +
        C.notes.map(function (t) { return '<p class="lr-note">' + esc(t) + "</p>"; }).join("");
      var cn = $("#lr-cap-note"); if (cn) cn.hidden = !(S.mode === "flag" && reduced());
      $$("[data-lr-flag]").forEach(function (e) { e.hidden = S.mode !== "flag"; });
      $$("[data-lr-side]").forEach(function (e) { e.hidden = S.mode !== "side"; });
      var fire = $("#lr-fire-note"); if (fire) fire.hidden = !C.fire.length;
      sync();
    }
    function summaryLive(C) {                // the summary's numbers follow the proposed layout only
      if (!isProposed() || keep.summaryDone) return;
      keep.summaryDone = true; keep.C0 = C;
      var el = $("#lr-summary-body"); if (el) el.innerHTML = summaryHTML(D, C);
      var ld = $("#lr-proposed-lots"); if (ld) ld.innerHTML = proposedLotsHTML(D, C);
      var cs = $("#lr-cons-imp"); if (cs) cs.innerHTML = impText(D, C);
    }
    // ── controls ───────────────────────────────────────────────────────────────────────────────────────────────────
    function setv(sel, v) { var e = $(sel); if (e && document.activeElement !== e) e.value = Math.round(v * 10) / 10; }
    function sync() {
      $$("input[name=lr-mode]").forEach(function (i) { i.checked = i.value === S.mode; });
      $$("[data-pw]").forEach(function (b) { b.setAttribute("aria-pressed", String(+b.dataset.pw === S.poleW)); });
      $$("[data-ps]").forEach(function (b) { b.setAttribute("aria-pressed", String(b.dataset.ps === S.poleSide)); b.textContent = compass(b.dataset.ps) + " side"; });
      $$("[data-sh]").forEach(function (b) { b.setAttribute("aria-pressed", String((b.dataset.sh === "1") === S.shared)); });
      setv("#lr-in-line", S.lineY - LB[1]); setv("#lr-rg-line", S.lineY - LB[1]);
      setv("#lr-in-split", S.split - LB[0]); setv("#lr-rg-split", S.split - LB[0]);
      setv("#lr-in-w", S.house.w); setv("#lr-in-d", S.house.d); setv("#lr-in-rot", S.house.rot); setv("#lr-rg-rot", S.house.rot);
      setv("#lr-in-heated", S.heated); setv("#lr-in-stories", S.stories); setv("#lr-in-height", S.height);
      var r = reduced() && S.mode === "flag";
      $("#lr-in-heated").max = r ? RU.cap : 6000; $("#lr-in-stories").max = r ? RU.capStories : 4; $("#lr-in-height").max = r ? RU.capHeight : 60;
    }
    function capv(name, v) {
      var msg = $("#lr-cap-msg");
      if (S.mode === "flag" && reduced()) {
        var lim = { heated: RU.cap, stories: RU.capStories, height: RU.capHeight }[name];
        if (v > lim) { msg.textContent = "Blocked: " + { heated: f0(RU.cap) + " heated sf", stories: RU.capStories + " stories", height: RU.capHeight + " ft" }[name] + " is the maximum with a pole under " + RU.poleStd + " ft (" + ((Q.reduced_pole_house_cap || {}).s || "Sec. 6.12.5A.2a") + ")."; msg.hidden = false; return lim; }
      }
      msg.hidden = true; return v;
    }
    function num(sel, fn) { var e = $(sel); if (e) e.addEventListener("input", function () { var v = parseFloat(this.value); if (!isNaN(v)) { fn(v); draw(); } }); }
    function bindControls() {
      $$("input[name=lr-mode]").forEach(function (i) { i.addEventListener("change", function () { if (this.disabled) return; switchMode(this.value); }); });
      $$("[data-pw]").forEach(function (b) { b.addEventListener("click", function () { S.poleW = +b.dataset.pw; S.heated = capv("heated", S.heated); S.stories = capv("stories", S.stories); S.height = capv("height", S.height); $("#lr-cap-msg").hidden = true; draw(); }); });
      $$("[data-ps]").forEach(function (b) { b.addEventListener("click", function () { S.poleSide = b.dataset.ps; draw(); }); });
      $$("[data-sh]").forEach(function (b) { b.addEventListener("click", function () { S.shared = b.dataset.sh === "1"; draw(); }); });
      var lineMin = EXIST ? Math.ceil(bounds(EXIST)[3] - LB[1]) : 20, lineMax = Math.floor(LB[3] - LB[1] - 20);
      ["#lr-in-line", "#lr-rg-line"].forEach(function (s) { var e = $(s); if (!e) return; e.min = lineMin; e.max = lineMax; num(s, function (v) { S.lineY = LB[1] + Math.max(lineMin, Math.min(lineMax, v)); }); });
      ["#lr-in-split", "#lr-rg-split"].forEach(function (s) { var e = $(s); if (!e) return; e.min = 5; e.max = Math.floor(LB[2] - LB[0] - 5); num(s, function (v) { S.split = LB[0] + v; }); });
      num("#lr-in-w", function (v) { S.house.w = Math.max(10, Math.min(80, v)); });
      num("#lr-in-d", function (v) { S.house.d = Math.max(10, Math.min(80, v)); });
      ["#lr-in-rot", "#lr-rg-rot"].forEach(function (s) { num(s, function (v) { var m = ((v % 360) + 360) % 360; S.house.rot = m > 180 ? m - 360 : m; }); });
      [["#lr-in-heated", "heated"], ["#lr-in-stories", "stories"], ["#lr-in-height", "height"]].forEach(function (p) {
        $(p[0]).addEventListener("input", function () { var v = parseFloat(this.value); if (isNaN(v)) return; var c = capv(p[1], v); S[p[1]] = c; if (c !== v) this.value = c; draw(); });
      });
      root.addEventListener("click", function (e) {
        if (e.target.closest("[data-lr-reset]")) reset();
        var sb = e.target.closest(".lr-sec-h button"); if (sb) { var s = sb.closest("section"), c = s.classList.toggle("collapsed"); sb.setAttribute("aria-expanded", String(!c)); if (!c && s.id === "lr-site") map.resize(); }
        var ta = e.target.closest(".lr-toc a"); if (ta) { e.preventDefault(); var t = root.querySelector(ta.getAttribute("data-to")); if (t) { if (t.classList.contains("collapsed")) t.querySelector(".lr-sec-h button").click(); t.scrollIntoView({ behavior: "smooth", block: "start" }); } }
        if (e.target.closest("[data-lr-print]")) { root.querySelectorAll("section.collapsed .lr-sec-h button").forEach(function (b) { b.click(); }); root.querySelectorAll("details").forEach(function (d) { d.open = true; }); setTimeout(function () { window.print(); }, 50); }
      });
      $$("[data-base]").forEach(function (b) { b.addEventListener("click", function () { base(b.dataset.base === "aerial"); }); });
      var mb = $("#lr-meas"); if (mb) mb.addEventListener("click", function () { MEAS = keep.meas = !MEAS; mb.setAttribute("aria-pressed", String(MEAS)); draw(); });
      $("#lr-layers").innerHTML = '<label class="lr-chk"><input type="checkbox" checked disabled> Parcels (Durham parcel layer)</label>' +
        LAYERS.map(function (L) { return '<label class="lr-chk"><input type="checkbox" data-layer="' + L.id + '"' + (L.id === "buffers" && BUF.length ? " checked" : "") + "> " + esc(L.name) + "</label>"; }).join("") +
        NA.map(function (n) { return '<div class="lr-chk na">' + n + ": not available, verify</div>"; }).join("");
      $$("[data-layer]").forEach(function (c) { c.addEventListener("change", function () {
        var L = LAYERS.filter(function (x) { return x.id === c.dataset.layer; })[0]; map.setVisible(L.vector ? L.id : "r-" + L.id, c.checked);
      }); });
    }
    function base(aerial) {
      keep.base = aerial ? "aerial" : "street";
      map.setBase(keep.base);
      map.setVisible("base-imp", !aerial); map.setVisible("base-roads", !aerial);
      map.setPaint("exist", "outline", aerial ? "#fff" : "#0f172a"); map.setPaint("exist", "opacity", aerial ? 0 : 0.12);
      map.setPaint("front", "opacity", aerial ? 0.1 : 0.2); map.setPaint("rear", "opacity", aerial ? 0.1 : 0.22);
      map.setPaint("parcels", "color", aerial ? "#fde68a" : "#7c2d12");
      map.render();
      $$("[data-base]").forEach(function (b) { b.setAttribute("aria-pressed", String((b.dataset.base === "aerial") === aerial)); });
    }
    function switchMode(m) {
      if (m === S.mode) return;
      if (m === "flag" && !EXIST) return;
      if (m === "side") {
        S._flagHouse = clone(S.house);
        if (!S.sideHouse) {
          var ex = EXIST ? bounds(EXIST) : [LB[2], 0, LB[2], 0], vacantLeft = (ex[0] + ex[2]) / 2 > S.split, lo = vacantLeft ? LB[0] : S.split, hi = vacantLeft ? S.split : LB[2];
          S.sideHouse = { cx: (lo + hi) / 2, cy: LB[1] + RU.street + 16, w: S.house.w, d: S.house.d, rot: 0 };
        }
        S.house = clone(S.sideHouse);
      } else { S.sideHouse = clone(S.house); S.house = clone(S._flagHouse || D.proposed.house); if (!S.lineY) S.lineY = Math.min(bounds(EXIST)[3] + RU.rear, LB[3] - 20); }
      S.mode = m; draw();
    }
    function reset() { Object.keys(S).forEach(function (k) { delete S[k]; }); Object.assign(S, clone(D.proposed)); $("#lr-cap-msg").hidden = true; draw(); }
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
    // section menu highlight
    var links = $$(".lr-toc a");
    if (window.IntersectionObserver) {
      var io = new IntersectionObserver(function (es) { es.forEach(function (e) { if (e.isIntersecting) links.forEach(function (a) { a.classList.toggle("on", a.getAttribute("data-to") === "#" + e.target.id); }); }); }, { rootMargin: "-20% 0px -70% 0px" });
      $$("section").forEach(function (s) { io.observe(s); });
    }
    bindControls();
    if (keep.base === "aerial") base(true);
    sync();
    map.fit(bboxLL(LOT, 25), 30);
    draw();
    return { calc: calc, state: S, data: D, ll: ll, fr: fr, map: map, draw: draw };
  }

  // ── report HTML ──────────────────────────────────────────────────────────────────────────────────────────────────
  function addrLine(D) { return title(D.address) + ", Durham, NC" + (D.zip ? " " + D.zip : ""); }
  function splitWords(D) {
    var p = D.proposed;
    return p.mode === "flag" ? "flag lot subdivision" + (p.poleW < D.rules.poleStd ? ", using the reduced " + p.poleW + " ft pole" : "") : "side-by-side split";
  }
  function verdict(D) {
    var L = LS.labels, r = D.screen;
    if (r.label === L.MEETS) return { cls: "ok", t: "Preliminary finding: This lot appears to meet the basic dimensional standards for a " + splitWords(D) + " under the Durham UDO. Verification required." };
    if (r.label === L.UNCLEAR) return { cls: "warn", t: "Preliminary finding: Inconclusive; professional review needed." };
    if (r.label === L.FAILS) return { cls: "bad", t: "Preliminary finding: This lot does not appear to meet the minimum standards for subdivision under current " + (r.zoning || "zoning") + " rules." };
    return { cls: "na", t: "Not screened: " + cap1(r.label) + "." };
  }
  function summaryHTML(D, C) {
    var v = verdict(D), r = D.screen, RU = D.rules, reasons = [], p = D.proposed;
    if (D.screened) {
      var w = r.lot_width_ft;
      if (w != null) reasons.push("The lot is " + f0(w) + " ft wide, " + (w >= 2 * RU.minWidth ? "wide enough" : "too narrow") + " for a side-by-side split (" + 2 * RU.minWidth + " ft needed for two " + RU.minWidth + " ft lots).");
      if (C && C.mode === "flag") {
        reasons.push("It is " + f0(r.depth_ft) + " ft deep. With a new lot line " + f0(C.rearYard) + " ft behind the existing house, the rear lot is about " + f0(C.rearArea) + " sf and " + f0(C.rearWidth) + " ft wide (" + f0(RU.minArea) + " sf and " + RU.minWidth + " ft needed)" +
          (C.inRear ? ", and a " + p.house.w + " × " + p.house.d + " ft house fits with " + f1(C.newSetback) + " ft to the nearest line (" + RU.side + " ft needed)." : "."));
        reasons.push("A " + p.poleW + " ft pole " + (p.poleW < RU.poleStd ? (RU.reducedOk ? "is allowed in the " + cap1(String(RU.tier).toLowerCase()) + " Tier and " : "is NOT allowed in this tier, and ") : "") + "leaves " + (C.gap > 0 ? f1(C.gap) + " ft" : "no room") + " beside the house (" + RU.side + " ft needed).");
      } else if (C && C.mode === "side") {
        reasons.push("A new lot line down the middle gives lots of about " + f0(C.lotA) + " and " + f0(C.lotB) + " sf, " + f0(C.widthA) + " and " + f0(C.widthB) + " ft wide (" + f0(RU.minArea) + " sf and " + RU.minWidth + " ft needed each).");
      }
    }
    (r.why || []).forEach(function (t) { reasons.push(cap1(t) + "."); });
    (r.notes || []).filter(function (t) { return /flood|historic|shed|corner|Neighborhood|piece|cities/.test(t); }).forEach(function (t) { reasons.push(cap1(t) + "."); });
    if (D.site.near_water) reasons.push("A mapped stream or water body is within " + STREAM_NEAR_FT + " ft; a buffer is drawn and kept clear of the new house. Mapped streams are approximate; a stream determination may be required.");
    var cards = [["Existing lot", f0(D.parcel.lot_area) + " sf"], ["Frontage × depth", r.frontage_ft != null ? f0(r.frontage_ft) + " × " + f0(r.depth_ft) + " ft" : "Not found"]];
    if (C && C.mode === "flag") cards = cards.concat([["Front lot", f0(C.frontArea) + " sf"], ["Rear lot", f0(C.rearArea) + " sf"], ["Pole", p.poleW + " ft"], ["House to new line", f0(C.rearYard) + " ft"]]);
    else if (C && C.mode === "side") cards = cards.concat([["Lot with house", f0(C.lotA) + " sf"], ["New lot", f0(C.lotB) + " sf"], ["Widths", f0(C.widthA) + " / " + f0(C.widthB) + " ft"]]);
    var cardHTML = cards.map(function (c) { return '<div class="lr-card"><div class="l">' + esc(c[0]) + '</div><div class="v">' + esc(c[1]) + "</div></div>"; }).join("");
    var ok = D.checks.filter(function (c) { return c.ok === false; }).length;
    return '<div class="lr-verdict ' + v.cls + '"><p class="f">' + esc(v.t) + "</p>" + (reasons.length ? "<ol>" + reasons.slice(0, 6).map(function (t) { return "<li>" + esc(t) + "</li>"; }).join("") + "</ol>" : "") + "</div>" +
      '<div class="lr-cards">' + cardHTML + "</div>" +
      '<p class="lr-k">Lot lines are from county tax maps and may differ from a survey by several feet. ' + (ok ? "<b>" + ok + " accuracy check" + (ok > 1 ? "s" : "") + " need attention (see Lot data).</b>" : "Every accuracy check in Lot data passed.") + "</p>";
  }
  function proposedLotsHTML(D, C) {
    if (!C || C.mode === "none") return "<tr><td colspan=2>No layout: this lot was not screened.</td></tr>";
    if (C.mode === "flag") return "<tr><td>Front lot (keeps the existing house)</td><td class='num'>" + f0(C.frontArea) + " sf, " + f0(C.frontWidth) + " ft wide</td></tr>" +
      "<tr><td>Rear lot, without the pole</td><td class='num'>" + f0(C.rearArea) + " sf, " + f0(C.rearWidth) + " ft wide</td></tr>" +
      "<tr><td>Rear lot with the pole</td><td class='num'>" + f0(C.flagArea) + " sf</td></tr><tr><td>Pole</td><td class='num'>" + D.proposed.poleW + " ft × " + f0(C.poleLen) + " ft, " + f0(C.poleArea) + " sf</td></tr>";
    return "<tr><td>Lot with the existing house</td><td class='num'>" + f0(C.lotA) + " sf, " + f0(C.widthA) + " ft wide</td></tr><tr><td>New lot</td><td class='num'>" + f0(C.lotB) + " sf, " + f0(C.widthB) + " ft wide</td></tr>";
  }
  function impText(D, C) {
    var s = D.site;
    if (!s.watershed_code) return "Not in a watershed protection overlay.";
    var fjb = /^(F\/J-B|E-B)/.test(s.watershed_code);
    var t = fjb ? "Lot sizes follow the zoning district's rules. Impervious surface is limited to 24% (low density option) or 70% (high density option)." : "Impervious limits for " + s.watershed_code + " depend on the tier and distance to the reservoir (Sec. 8.7.2B table); verify with Planning.";
    if (C && C.mode !== "none") t += " The new house alone is about " + f1(C.impHouse) + "% of the new lot" + (C.mode === "flag" ? "; with the whole pole paved it is about " + f1(C.impMax) + "%." : ".");
    return esc(t + " Verify with Planning which option applies.");
  }
  function sec(id, letter, name, body) {
    return '<section id="lr-' + id + '"><div class="lr-sec-h"><h2><small>' + letter + "</small>" + name + '</h2><button type="button" aria-expanded="true" aria-label="Collapse">▾</button></div><div class="lr-sec-b">' + body + "</div></section>";
  }
  function constraintsHTML(D) {
    var s = D.site, Q = D.quotes, q = function (id) { return Q[id] ? "“" + Q[id].q + "”" : ""; }, rows = [];
    var err = function (k) { return s.errors[k] ? "Could not be checked (" + esc(s.errors[k]) + "). Verify." : null; };
    var water = s.dist_stream == null && s.dist_water == null ? "No mapped stream or water body within 600 ft." :
      [s.dist_stream != null ? "Nearest mapped stream " + f0(s.dist_stream) + " ft" : "", s.dist_water != null ? "nearest mapped water body" + (s.water_names.length ? " (" + s.water_names.join(", ") + ")" : "") + " " + f0(s.dist_water) + " ft" : ""].filter(Boolean).join("; ") + ".";
    rows.push(["Streams and buffers", "<details><summary>UDO text</summary><p>Sec. 8.5.4B.1: " + esc(q("stream_buffer_table")) + " Sec. 8.5.4C.1: " + esc(q("stream_buffer_measure")) + "</p></details>",
      err("hydro_lines") || esc(water),
      esc(s.near_water ? "A mapped stream or water body is within " + STREAM_NEAR_FT + " ft. Buffer widths depend on the stream type, tier and watershed (Sec. 8.5.4B table), plus a 10 ft setback. This report draws " + BUFFER_FT + " ft and keeps it out of the buildable area. Mapped streams are approximate; a stream determination may be required."
        : "No mapped stream is within " + STREAM_NEAR_FT + " ft, so no buffer reaches the lot and the buildable area is unchanged. Mapped streams are approximate; a stream determination may be required.")]);
    var fz = s.flood_here.length ? "Flood zone" + (s.flood_here.length > 1 ? "s" : "") + " on the lot: " + s.flood_here.join(", ") + "." : "No flood zone mapped on the lot.";
    rows.push(["Flood zones", "", err("flood_dev") || esc(fz + (s.dist_sfha != null ? " The nearest regulated flood zone is " + (s.dist_sfha < 1 ? "on the lot" : f0(s.dist_sfha) + " ft away") + "." : " No regulated flood zone within 600 ft.")),
      esc(s.flood_sfha_area > 1 ? "Part of the lot is in a regulated flood zone: building there is restricted. Verify with Durham Stormwater and a surveyor." : s.dist_sfha != null && s.dist_sfha < 150 ? "No floodplain on the lot, but close enough that a surveyor should confirm the flood zone line." : "No floodplain limits on the lot.")]);
    var cont = s.contours_on.length ? (s.contours_on.length === 1 ? "Only the " + s.contours_on[0] + " ft contour crosses the lot." : "Contours from " + s.contours_on[0] + " to " + s.contours_on[s.contours_on.length - 1] + " ft cross the lot.") : "No 2 ft contour crosses the lot.";
    rows.push(["Slopes and contours", "", err("steep") || esc((s.steep_on ? "Steep slopes (25% or more) are mapped on the lot." : s.steep_near ? "Steep slopes within 200 ft, not on the lot." : "No steep slopes (25% or more) within 200 ft.") + " " + cont),
      esc(s.steep_on ? "Steep slope rules may limit where the house can go; verify." : s.contours_on.length > 1 ? "About " + (s.contours_on[s.contours_on.length - 1] - s.contours_on[0]) + " ft of fall across the lot." : "A nearly flat lot.")]);
    rows.push(["Watershed protection overlay", "<details><summary>UDO text</summary><p>Sec. 8.7.2B.1: " + esc(q("watershed_impervious")) + " Table row: " + esc(q("watershed_fjb_eb_limits")) + ". Sec. 8.7.2A.2: " + esc(q("watershed_fjb_eb_lots")) + " Sec. 8.7.3C: " + esc(q("watershed_stormwater_exempt")) + "</p></details>",
      err("watershed") || esc(s.watershed ? s.watershed + " (" + s.watershed_code + ")." : "Not in a watershed protection overlay."), '<span id="lr-cons-imp">' + impText(D, null) + "</span>"]);
    rows.push(["Stormwater regulatory basin", "", err("basins") || esc(s.basin ? s.basin + "." : "None mapped."), esc(s.basin ? s.basin + " rules may apply to new development; verify stormwater requirements with Durham Stormwater." : "Verify stormwater requirements with Durham Stormwater.")]);
    rows.push(["Public stormwater infrastructure", "", s.sw_known ? esc(s.sw_count ? s.sw_count + " public pipe, structure, channel or control facilit" + (s.sw_count === 1 ? "y" : "ies") + " within 200 ft." : "No public pipes, structures, channels or control facilities within 200 ft.") : "Could not be checked. Verify.",
      esc(s.sw_count ? "Turn on the stormwater layer in the Site plan to see where they run; easements may apply." : "None to work around on the map.")]);
    rows.push(["Historic districts", "", esc(s.historic_local ? "In a local historic district." : s.historic_national ? "In a National Register historic district." : "Not in a local or national historic district."),
      esc(s.historic_local ? "Local historic district review (a certificate of appropriateness) is likely." : s.historic_national ? "National Register listing alone does not add local review; verify." : "No historic review expected.")]);
    rows.push(["Neighborhood Protection Overlay", "", esc(s.npo ? "In a Neighborhood Protection Overlay." : "Not in an NPO."), esc(s.npo ? "The overlay can change yards and lot sizes; verify with Planning." : "No overlay changes to yards or lot sizes.")]);
    var zl = s.zoning.map(function (z) { return z[0]; }).join(", ");
    rows.push(["Zoning and tier", "", esc((zl || D.rules.zoning) + (s.zoning.length > 1 ? " (split zoning)" : " over the whole lot") + "; " + cap1(String(D.rules.tier || "unknown").toLowerCase()) + " Tier."),
      esc(D.screened ? "The rules in this report apply" + (D.rules.reducedOk ? "; the reduced pole option is available." : "; the reduced pole option is not available in this tier.") : "Lotline screens " + "RU-5 and RU-5(2) lots only for now.")]);
    rows.push(["Soils", "", esc(s.soils.length ? "Map unit" + (s.soils.length > 1 ? "s " : " ") + s.soils.map(function (z) { return z[0]; }).join(", ") + " (Durham soils layer)." : "No soils data."), "Not a limit by itself; verify suitability with a soils report if needed."]);
    rows.push(["Sewer and water lines", "", "Not available, verify. Durham does not publish these lines.", "Confirm public sewer and water can serve the new lot."]);
    return "<table class='lr-t'><thead><tr><th>Constraint</th><th>What the map shows</th><th>What it means for this lot</th></tr></thead><tbody>" +
      rows.map(function (r) { return "<tr><td><b>" + r[0] + "</b>" + r[1] + "</td><td>" + r[2] + "</td><td>" + r[3] + "</td></tr>"; }).join("") + "</tbody></table>";
  }
  function lotDataHTML(D) {
    var r = D.screen, p = D.parcel;
    var chk = D.checks.map(function (c) { return "<tr><td>" + esc(c.c) + "</td><td>" + esc(c.r) + '</td><td class="nw">' + (c.ok === true ? '<span class="lr-pill yes">OK</span>' : c.ok === false ? '<span class="lr-pill no">Check</span>' : '<span class="lr-pill na">Note</span>') + "</td></tr>"; }).join("");
    return '<div class="lr-grid2"><div><h4>Existing lot</h4><table class="lr-t"><tbody>' +
      "<tr><td>Area (measured, State Plane feet)</td><td class='num'>" + f0(p.lot_area) + " sf (" + (p.lot_area / 43560).toFixed(3) + " acres)</td></tr>" +
      "<tr><td>Street frontage</td><td class='num'>" + (r.frontage_ft != null ? f0(r.frontage_ft) + " ft" : "Not found") + "</td></tr>" +
      "<tr><td>Width at the street yard line</td><td class='num'>" + (r.lot_width_ft != null ? f0(r.lot_width_ft) + " ft" : "Not measured") + "</td></tr>" +
      "<tr><td>Depth</td><td class='num'>" + (r.depth_ft != null ? f0(r.depth_ft) + " ft" : "Not measured") + "</td></tr>" +
      "<tr><td>Recorded plat</td><td class='num'>" + (p.plat_book ? "Book " + esc(p.plat_book) + ", Page " + esc(p.plat_page) : "Not in county records") + "</td></tr></tbody></table>" +
      '<h4>Proposed lots (proposed layout)</h4><table class="lr-t"><tbody id="lr-proposed-lots"></tbody></table>' +
      '<h4>Buildings</h4><table class="lr-t"><tbody>' +
      "<tr><td>Existing house footprint (county outline)</td><td class='num'>" + (D.house_sf ? f0(D.house_sf) + " sf" : "None found") + "</td></tr>" +
      "<tr><td>Existing house heated area (county records)</td><td class='num'>" + (p.heated ? f0(p.heated) + " sf" : "Not available") + "</td></tr>" +
      "<tr><td>Other buildings on the lot (sheds, garages)</td><td class='num'>" + D.sheds.length + "</td></tr></tbody></table>" +
      '<h4>Assessed values (Durham County)</h4><table class="lr-t"><tbody>' +
      "<tr><td>Land</td><td class='num'>" + money(p.land) + "</td></tr><tr><td>Building</td><td class='num'>" + money(p.bldg) + "</td></tr>" +
      "<tr><td>Other buildings</td><td class='num'>" + money(p.obldg) + "</td></tr><tr><td><b>Total</b></td><td class='num'><b>" + money(p.total) + "</b></td></tr></tbody></table></div>" +
      '<div><h4>Accuracy checks</h4><p class="lr-k" style="margin-top:0"><b>Lot lines are from county tax maps and may differ from a survey by several feet.</b></p>' +
      '<table class="lr-t lr-check"><thead><tr><th>Check</th><th>Result</th><th></th></tr></thead><tbody>' + chk + "</tbody></table></div></div>";
  }
  function nextHTML(D) {
    var Q = D.quotes, p = D.parcel, r = D.screen, steps = [];
    steps.push("Visit the site: confirm the house outline (decks, porches, additions), any sheds, and where the driveway runs.");
    if (p.plat_book) steps.push("Pull the recorded plat (Book " + p.plat_book + ", Page " + p.plat_page + ") from the Durham County Register of Deeds and compare frontage and depth.");
    steps.push("Order a boundary survey with the house, driveway and any accessory buildings located.");
    steps.push("Confirm sewer and water service for the new lot with Durham Water Management.");
    if (D.site.near_water) steps.push("Ask for a stream determination before relying on the buildable area.");
    if (r.flood || D.site.flood_sfha_area > 1) steps.push("Have a surveyor locate the flood zone line.");
    steps.push("Ask Durham Planning for a pre-submittal meeting on a minor subdivision" + (D.proposed.mode === "flag" ? " with a flag lot" + (D.proposed.poleW < D.rules.poleStd ? " (reduced pole)" : "") + ", including the driveway sharing rule" : "") + (D.site.watershed_code ? " and the watershed impervious limit" : "") + ".");
    return '<div class="lr-grid2"><div><h4>Not checked by this screen</h4><ul class="lr-plain">' +
      "<li><b>Sewer and water:</b> whether the new lot can be served, and whether a lateral or easement is needed.</li>" +
      "<li><b>Easements:</b> recorded utility, drainage or access easements are not on the tax map.</li>" +
      "<li><b>Deed restrictions:</b> covenants or private restrictions on further subdivision.</li>" +
      "<li><b>Survey:</b> lot lines are county tax map lines; a boundary survey may show different dimensions.</li>" +
      "<li><b>Trees:</b> tree preservation and tree coverage rules.</li>" +
      "<li><b>House outline:</b> the county's building outline can leave out decks, porches and recent additions.</li>" +
      (Q.alley_access ? "<li><b>Alley access:</b> “" + esc(Q.alley_access.q) + "” (" + esc(Q.alley_access.s) + "). No alley was checked.</li>" : "") +
      "<li><b>Fire access and addressing</b> for a house set back from the street.</li>" +
      "<li><b>Building code:</b> anything beyond the R302.1 note, verify with designer.</li></ul></div>" +
      '<div><h4>Next steps</h4><ol class="lr-plain">' + steps.map(function (t) { return "<li>" + esc(t) + "</li>"; }).join("") + "</ol></div></div>";
  }
  function pageHTML(D, opts) {
    var r = D.screen, RU = D.rules, scr = D.screened, hasHouse = !!D.house;
    var draft = RU.draft ? '<div class="lr-draft"><b>Draft rules.</b> The rule values are taken word for word from the Durham UDO (pages last amended ' + esc(RU.amended) + ") but have not yet been reviewed and approved for use in screening.</div>" : "";
    var flags = opts.ruleFlags ? '<div class="lr-draft"><b>Rules may be out of date, review.</b> The weekly UDO check found changes to ' + opts.ruleFlags + " rule" + (opts.ruleFlags > 1 ? "s" : "") + ".</div>" : "";
    var key = KEY.filter(function (k) { return (k[0] !== "buffer" || D.buffers.length) && (k[0] !== "exist" || hasHouse) && (k[0] !== "shed" || D.sheds.length) && (scr || ["lot", "parcels", "exist", "shed", "buffer"].indexOf(k[0]) >= 0); })
      .map(function (k) { return '<li><i class="lr-sw ' + k[0] + '"></i>' + esc(k[1]) + "</li>"; }).join("");
    var plan = '<div class="lr-plan"><div class="lr-mapcol"><div class="lr-mapwrap">' +
      '<div class="lr-map-top"><div class="lr-seg"><button type="button" data-base="street" aria-pressed="true">Street map</button><button type="button" data-base="aerial" aria-pressed="false">2025 aerial</button></div>' +
      '<div class="lr-seg"><button type="button" id="lr-meas" aria-pressed="' + (opts.keep.meas ? "true" : "false") + '">Measurements</button></div></div>' +
      '<div class="lr-north" title="North"><svg viewBox="0 0 20 28"><path d="M10 0 L18 18 L10 13 L2 18 Z" fill="#fff"/><text x="10" y="27.5" text-anchor="middle" font-size="9" font-weight="700" fill="#fff" font-family="Arial">N</text></svg></div>' +
      '<div id="lr-map" role="application" aria-label="Interactive site plan"></div>' +
      '<div class="lr-key" aria-label="Key"><h3>Key</h3><ul>' + key + "</ul></div></div>" +
      '<div id="lr-parcel-badge" class="lr-badge amber">Checking against Durham\'s parcel layer…</div>' +
      '<p class="lr-k" style="margin:6px 0 0">' + (scr ? "Drag the purple house to move it and the white dot to rotate it; drag the red dashed line to move the new lot line. " : "") + "Every measurement is made in NC State Plane feet (EPSG:2264), never in web map coordinates. Street map, 2025 aerial and all layers: City and County of Durham GIS.</p></div>" +
      '<div class="lr-side"><div class="lr-box" id="lr-live"></div>' +
      (scr ? '<div class="lr-box"><h3>Customize</h3>' +
        '<div class="lr-radio" role="radiogroup" aria-label="Split type">' +
        '<label' + (hasHouse ? "" : ' class="off"') + '><input type="radio" name="lr-mode" value="flag"' + (hasHouse ? "" : " disabled") + "> Flag lot" + (hasHouse ? "" : ' <span class="lr-off-tag">needs an existing house</span>') + "</label>" +
        '<label><input type="radio" name="lr-mode" value="side"> Side-by-side split</label>' +
        '<label class="off"><input type="radio" name="lr-mode" value="small" disabled> Small Lot Option <span class="lr-off-tag">off until approved</span></label></div>' +
        "<div data-lr-flag>" +
        '<div class="lr-fld"><span>Pole width</span><div class="lr-seg"><button type="button" data-pw="' + RU.poleRed + '">' + RU.poleRed + ' ft reduced</button><button type="button" data-pw="' + RU.poleStd + '">' + RU.poleStd + " ft standard</button></div></div>" +
        '<p class="lr-hint cap" id="lr-cap-note">A ' + RU.poleRed + " ft pole caps the rear house at " + f0(RU.cap) + " heated sf and the lesser of " + RU.capStories + " stories or " + RU.capHeight + " ft, and needs a plat note and one sustainable feature (Sec. 6.12.5A.2).</p>" +
        '<div class="lr-fld"><span>Pole side</span><div class="lr-seg"><button type="button" data-ps="left">left</button><button type="button" data-ps="right">right</button></div></div>' +
        '<div class="lr-fld"><span>Shared driveway</span><div class="lr-seg"><button type="button" data-sh="1">Yes</button><button type="button" data-sh="0">No</button></div></div>' +
        '<div class="lr-fld"><span>New lot line, ft from the street</span><input id="lr-in-line" type="number" step="0.5"><input id="lr-rg-line" type="range" step="0.5"></div></div>' +
        '<div data-lr-side hidden><div class="lr-fld"><span>New lot line, ft from the ' + (D.east_is_plus_x ? "west" : "east") + ' line</span><input id="lr-in-split" type="number" step="0.5"><input id="lr-rg-split" type="range" step="0.5"></div></div>' +
        '<h3 style="margin-top:12px">New house</h3>' +
        '<div class="lr-fld"><span>Footprint width, ft</span><input id="lr-in-w" type="number" min="10" max="80" step="1"></div>' +
        '<div class="lr-fld"><span>Footprint depth, ft</span><input id="lr-in-d" type="number" min="10" max="80" step="1"></div>' +
        '<div class="lr-fld"><span>Rotation, degrees</span><input id="lr-in-rot" type="number" min="-180" max="180" step="1"><input id="lr-rg-rot" type="range" min="-180" max="180" step="1"></div>' +
        '<div class="lr-fld"><span>Heated square feet</span><input id="lr-in-heated" type="number" min="300" step="10"></div>' +
        '<div class="lr-fld"><span>Stories</span><input id="lr-in-stories" type="number" min="1" step="1"></div>' +
        '<div class="lr-fld"><span>Height, ft</span><input id="lr-in-height" type="number" min="10" step="1"></div>' +
        '<div id="lr-cap-msg" hidden></div>' +
        '<p class="lr-hint lr-note warn" id="lr-fire-note" hidden>Fire-rated wall required (NC Residential Code R302.1), verify with designer.</p>' +
        '<p class="lr-hint">Other building code items: verify with designer.</p>' +
        '<div class="lr-reset-row" style="margin-top:12px"><button type="button" class="lr-btn pri" data-lr-reset>Reset to proposed layout</button></div></div>' +
        '<div class="lr-box"><h3>Fixed by the UDO (not editable)</h3><div class="lr-locked">' +
        [["Street yard", RU.street + " ft", "Sec. 7.1.2B, RU-5"], ["Side yard", RU.side + " ft", "Sec. 7.1.2B, RU-5; every flag lot line is a side yard (Sec. 6.12.5B)"], ["Rear yard", RU.rear + " ft", "Sec. 7.1.2B, RU-5"],
         ["Minimum lot area", f0(RU.minArea) + " sf", "Sec. 7.1.2B, RU-5"], ["Minimum lot width", RU.minWidth + " ft", "Sec. 7.1.2B, RU-5"], ["Front lot width, reduced pole", RU.frontFlag + " ft", "Sec. 6.12.5A.2b"],
         ["Pole width", RU.poleRed + " or " + RU.poleStd + " ft", "Sec. 6.12.5A.1 and A.2"]].map(function (x) { return "<span>" + x[0] + "</span><span>" + x[1] + '</span><span class="s">' + x[2] + "</span>"; }).join("") +
        "</div></div>" : "") +
      '<div class="lr-box" id="lr-layers-box"><h3>GIS layers</h3><div id="lr-layers"></div><p class="lr-hint">Layers are drawn live from Durham\'s map services with Durham\'s own colors. Mapped streams are approximate; a stream determination may be required.</p></div></div></div>';
    var req = scr ? '<div class="lr-req-bar"><span id="lr-req-state"></span><span id="lr-req-count" class="lr-badge"></span></div>' +
      '<table id="lr-req" class="lr-t"><thead><tr><th>Requirement</th><th>Section</th><th>Required</th><th>This proposal</th><th>Meets?</th></tr></thead><tbody></tbody></table>' +
      '<p class="lr-k">“Condition” means the item is not a measurement the screen can pass or fail; it is met in the design, on the plat or by agreement. “Verify” means the answer depends on a choice or a review this screen cannot make.</p>'
      : '<p class="lr-k">No requirements table: ' + esc(cap1((r.why || []).join("; ") || r.label)) + ".</p>";
    var toc = [["summary", "Summary"], ["site", "Site plan"], ["requirements", "Requirements"], ["constraints", "Site constraints"], ["lotdata", "Lot data"], ["next", "Unknowns and next steps"], ["disclaimer", "Disclaimer"]];
    return '<div class="lr"><nav class="lr-toc" aria-label="Report sections"><ol>' + toc.map(function (t, i) { return '<li><a href="#" data-to="#lr-' + t[0] + '"><span>' + "abcdefg"[i] + "</span>" + t[1] + "</a></li>"; }).join("") + "</ol>" +
      '<div class="lr-prev">Built ' + esc(D.generated) + " from Durham's live GIS.</div></nav><div class=\"lr-main\">" +
      '<div class="lr-top"><div><div class="lr-eyebrow">Preliminary subdivision screen</div><h1>' + esc(addrLine(D)) + "</h1>" +
      '<div class="lr-meta"><span><b>PIN</b>' + esc(D.pin) + "</span><span><b>Zoning</b>" + esc(r.zoning || "Unknown") + "</span><span><b>Development tier</b>" + esc(cap1(String(r.tier || "unknown").toLowerCase())) + "</span>" +
      "<span><b>Date screened</b>" + esc(D.generated) + "</span>" + (D.parcel.plat_book ? "<span><b>Plat</b>Book " + esc(D.parcel.plat_book) + ", Page " + esc(D.parcel.plat_page) + "</span>" : "") + "</div></div>" +
      '<div class="lr-acts"><a class="lr-btn" href="' + esc(opts.back || "#/sourcing") + '">Back to Sourcing</a><button type="button" class="lr-btn" data-lr-print>Print or save as PDF</button></div></div>' + draft + flags +
      sec("summary", "a", "Summary", '<div id="lr-summary-body">' + summaryHTML(D, null) + "</div>") +
      sec("site", "b", "Site plan", plan) + sec("requirements", "c", "Requirements", req) + sec("constraints", "d", "Site constraints", constraintsHTML(D)) +
      sec("lotdata", "e", "Lot data", lotDataHTML(D)) + sec("next", "f", "Unknowns and next steps", nextHTML(D)) +
      sec("disclaimer", "g", "Disclaimer", '<p class="lr-disc"><b>Screen only. Not an approval. Lot lines are tax map lines, not a survey. Confirm with a surveyor and Durham Planning.</b></p>' +
        '<p class="lr-k">Lot lines are from county tax maps and may differ from a survey by several feet. Map data: City and County of Durham GIS (parcels, buildings, streets, streams, flood zones, contours, slopes, overlays, soils, zoning, tiers, stormwater, 2025 aerial), read live when this report was built. Rules: Durham UDO' + (RU.amended ? ", pages last amended " + esc(RU.amended) : "") + ". No owner names or mailing addresses are used.</p>") +
      "</div></div>";
  }

  // ── public: open a report in an element ──────────────────────────────────────────────────────────────────────────
  function open(el, opts) {
    var pin = String(opts.pin || "").replace(/\D/g, "");
    var keep = CACHE[pin] || (CACHE[pin] = { status: "new" });
    keep.meas = keep.meas || false;
    var show = function () {
      if (!document.body.contains(el)) return;
      el.innerHTML = pageHTML(keep.D, { back: opts.back, ruleFlags: opts.ruleFlags, keep: keep });
      if (!keep.D.M) { el.querySelector("#lr-map").innerHTML = '<div class="lr-empty">The map could not be drawn: Durham\'s parcel layer did not answer, so the drawing could not be lined up. The numbers below are unaffected.</div>'; }
      try { keep.api = keep.D.M ? mount(el.querySelector(".lr"), keep.D, keep) : null; } catch (e) { el.querySelector("#lr-live").innerHTML = '<div class="lr-live-h bad">The site plan hit an error</div><p class="lr-note">' + esc(e.message) + "</p>"; }
      window.LOTREPORT = keep;
    };
    if (keep.status === "ready") { show(); return Promise.resolve(keep); }
    var progress = function (t) { if (document.body.contains(el)) el.innerHTML = '<div class="lr-loading"><div class="lr-spin"></div><b>' + esc(t) + "</b><p>Reading Durham's live GIS and measuring in State Plane feet. This takes a few seconds.</p></div>"; };
    if (!/^\d{10}$/.test(pin)) { el.innerHTML = '<div class="lr-loading"><b>That doesn\'t look like a Durham County PIN.</b></div>'; return Promise.resolve(keep); }
    if (keep.status === "loading") return keep.promise.then(function () { show(); return keep; });
    keep.status = "loading";
    keep.promise = gather(pin, progress).then(function (Graw) {
      progress("Screening the lot…");
      return new Promise(function (ok) { setTimeout(ok, 30); }).then(function () { return opts.rules(); }).then(function (rd) {
        keep.G = Graw; keep.D = build(Graw, rd); keep.status = "ready"; show(); return keep;
      });
    }).catch(function (e) {
      keep.status = "new";
      if (document.body.contains(el)) el.innerHTML = '<div class="lr-loading err"><b>The report couldn\'t be built.</b><p>' + esc(e.message || e) + '</p><p><a class="lr-btn" href="' + esc(opts.back || "#/sourcing") + '">Back to Sourcing</a></p></div>';
      return keep;
    });
    return keep.promise;
  }

  window.LotReport = { open: open, search: search, gather: gather, build: build, cache: CACHE, _query: query };
})();
