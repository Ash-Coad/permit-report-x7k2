/* Lotline subdivision screen, browser copy (Ash chose instant in-browser reports, Dec 3 2026).
   A LINE-FOR-LINE port of tracker/sourcing/screen.py using JSTS (the JavaScript port of JTS, the same geometry engine
   family as Python's shapely/GEOS). tests/test_lot_report.py runs BOTH screens on the same saved Durham data and fails
   if they disagree, so change the two together. All geometry is NC State Plane (EPSG:2264): every number is in feet.
   Labels are ONLY the ones in screen.py. Never "approved". */
(function () {
  "use strict";
  var J = window.jsts;
  var GF = new J.geom.GeometryFactory();
  var BP = J.operation.buffer.BufferParameters, BO = J.operation.buffer.BufferOp;

  var MEETS = "meets basic standards, verify", UNCLEAR = "unclear, needs review", FAILS = "does not meet";
  var NOT_ZONED = "zoning not screened yet", OUTSIDE = "outside Durham, not screened", NOT_RES = "not a residential lot";
  var SHED = "shed or accessory building {where}, would need removal";
  var DISTRICTS = ["RR", "RS-20", "RS-10", "RS-8", "RS-M", "RU-5", "RU-5(2)", "RU-M", "RC"];
  var NONRES = { CI: "Commercial Infill", CN: "Commercial Neighborhood", OI: "Office and Institutional", CG: "Commercial General",
                 SRP: "Science Research Park", "SRP-C": "Science Research Park-Center", IL: "Industrial Light", I: "Industrial",
                 UC: "University and College", "UC-2": "University and College-2", "UC-3": "University and College-3",
                 CC: "Commercial Center", IP: "Industrial Park", MU: "Mixed Use" };
  var DESIGN = ["CD-", "CSD-", "DD-"];

  // ── Python-compatible helpers ────────────────────────────────────────────────────────────────────────────────────
  function pyRound(x, n) {            // Python round(): ties to even
    var k = Math.pow(10, n || 0), s = x * k, f = Math.floor(s), d = s - f;
    var r = d > 0.5 ? f + 1 : d < 0.5 ? f : (f % 2 === 0 ? f : f + 1);
    return n ? r / k : r;
  }
  function fixed0(x) { return String(pyRound(x, 0)); }      // f"{x:.0f}"
  function commas(n) { return Math.round(n).toLocaleString("en-US"); }
  function title(s) { return String(s || "").toLowerCase().replace(/(^|[^a-z])([a-z])/g, function (m, a, b) { return a + b.toUpperCase(); }); }
  function mod(a, b) { return ((a % b) + b) % b; }

  // ── geometry building blocks ─────────────────────────────────────────────────────────────────────────────────────
  function C(x, y) { return new J.geom.Coordinate(x, y); }
  function ringCoords(pts) {
    var c = pts.map(function (p) { return C(p[0], p[1]); });
    var a = c[0], b = c[c.length - 1];
    if (a.x !== b.x || a.y !== b.y) c.push(C(a.x, a.y));
    return c;
  }
  function polygon(shell, holes) {
    return GF.createPolygon(GF.createLinearRing(ringCoords(shell)), (holes || []).map(function (h) { return GF.createLinearRing(ringCoords(h)); }));
  }
  function box(x0, y0, x1, y1) { return polygon([[x1, y0], [x1, y1], [x0, y1], [x0, y0]]); }   // shapely box(): same order
  function line(pts) { return GF.createLineString(pts.map(function (p) { return C(p[0], p[1]); })); }
  function bounds(g) { var e = g.getEnvelopeInternal(); return [e.getMinX(), e.getMinY(), e.getMaxX(), e.getMaxY()]; }
  function parts(g) { var out = []; for (var i = 0; i < g.getNumGeometries(); i++) out.push(g.getGeometryN(i)); return out; }
  function buf(g, d) { return g.buffer(d, 16); }                              // shapely default: round joins, 16 segments
  function bufMitre(g, d) {                                                     // shapely buffer(d, join_style=2)
    var p = new BP(); p.setQuadrantSegments(16); p.setJoinStyle(BP.JOIN_MITRE); p.setMitreLimit(5.0);
    return BO.bufferOp(g, d, p);
  }
  function union(list) {
    var u = null;
    list.forEach(function (g) { u = u === null ? g : u.union(g); });
    return u;
  }
  function signedArea(ring) { var s = 0; for (var i = 0; i < ring.length - 1; i++) s += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1]; return s / 2; }
  function centroidXY(g) { var c = g.getCentroid(); return [c.getX(), c.getY()]; }

  // ── geometry helpers (from screen.py) ────────────────────────────────────────────────────────────────────────────
  function esriGeom(g) {
    if (!g) return null;
    if (g.rings) {
      var outers = [], holes = [];
      g.rings.forEach(function (ring) {
        if (ring.length < 4) return;
        (signedArea(ring) > 0 ? holes : outers).push(ring);          // Esri: outer rings clockwise
      });
      var polys = outers.map(function (o) { return { shell: o, holes: [] }; });
      holes.forEach(function (h) {
        var hp = polygon(h).getInteriorPoint();
        for (var k = 0; k < polys.length; k++) {
          if (polygon(polys[k].shell, polys[k].holes).contains(hp)) { polys[k].holes.push(h); break; }
        }
      });
      var gs = polys.map(function (p) { return buf(polygon(p.shell, p.holes), 0); });
      if (!gs.length) return null;
      if (gs.length === 1) return gs[0];
      var flat = []; gs.forEach(function (p) { parts(p).forEach(function (q) { flat.push(q); }); });
      return GF.createMultiPolygon(flat);
    }
    if (g.paths) return GF.createMultiLineString(g.paths.map(line));
    return null;
  }
  function coordsOf(g) { return g.getCoordinates().map(function (c) { return [c.x, c.y]; }); }
  function segs(poly) {
    var c = coordsOf(poly.getExteriorRing()), out = [];
    for (var i = 0; i < c.length - 1; i++) {
      if (Math.hypot(c[i + 1][0] - c[i][0], c[i + 1][1] - c[i][1]) > 0.5) out.push(line([c[i], c[i + 1]]));
    }
    return out;
  }
  function ang(l) {
    var c = l.getCoordinates(), a = c[0], b = c[c.length - 1];
    return mod(Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI, 180);
  }
  function adiff(a, b) { var d = mod(Math.abs(a - b), 180); return Math.min(d, 180 - d); }
  function widthAt(poly, y) {
    if (poly.isEmpty()) return 0.0;
    var b = bounds(poly), cut = poly.intersection(line([[b[0] - 10, y], [b[2] + 10, y]]));
    var m = 0.0; parts(cut).forEach(function (p) { var L = p.getLength(); if (L > 0 && L > m) m = L; });
    return m;
  }
  function spanAt(poly, y) {
    var b = bounds(poly), cut = poly.intersection(line([[b[0] - 10, y], [b[2] + 10, y]]));
    var xs = cut.getCoordinates().map(function (c) { return c.x; });
    return xs.length ? [Math.min.apply(null, xs), Math.max.apply(null, xs)] : null;
  }
  function fits(env, w, d, step) {
    step = step || 2.0;
    if (env === null || env.isEmpty() || env.getArea() < w * d) return false;
    var b = bounds(env), dims = [[w, d], [d, w]];
    for (var k = 0; k < 2; k++) {
      var a = dims[k][0], bb = dims[k][1];
      for (var y = b[1]; y + bb <= b[3] + 1e-6; y += step) {
        for (var x = b[0]; x + a <= b[2] + 1e-6; x += step) {
          if (env.contains(box(x, y, x + a, y + bb))) return true;
        }
      }
    }
    return false;
  }
  function grade(margins, P) {
    var worst = "pass";
    for (var i = 0; i < margins.length; i++) {
      var v = margins[i][0], tol = margins[i][1] === "ft" ? P.margin_ft : P.margin_sf;
      if (v < -tol) return "fail";
      if (v < tol) worst = "close";
    }
    return worst;
  }
  function score(m, P) {
    var k = P.margin_sf / P.margin_ft;
    return Math.min.apply(null, m.map(function (x) { return x[1] === "sf" ? x[0] / k : x[0]; }));
  }
  var RANK = { pass: 2, close: 1, fail: 0 };
  function cmp(a, b) { for (var i = 0; i < a.length; i++) { if (a[i] > b[i]) return 1; if (a[i] < b[i]) return -1; } return 0; }

  // ── the screen ───────────────────────────────────────────────────────────────────────────────────────────────────
  function frontage(g, rsegs, rnames) {
    var front = [];
    segs(g).forEach(function (s) {
      var cc = s.getCoordinates(), m = GF.createPoint(C((cc[0].x + cc[1].x) / 2, (cc[0].y + cc[1].y) / 2));
      var d = rsegs.map(function (r) { return m.distance(r); }), best = Math.min.apply(null, d), idx = -1, bestA = Infinity;
      for (var i = 0; i < rsegs.length; i++) {          // ties: the street most nearly parallel to this edge, then the first (screen.py _nearest_road)
        if (d[i] <= best + 1e-6) { var a = adiff(ang(s), ang(rsegs[i])); if (a < bestA) { bestA = a; idx = i; } }
      }
      if (best <= 55 && adiff(ang(s), ang(rsegs[idx])) <= 35 && s.getLength() >= 3) front.push([s, rnames[idx]]);
    });
    var groups = [];
    front.forEach(function (f) {
      var s = f[0], nm = f[1];
      for (var i = 0; i < groups.length; i++) {
        var gr = groups[i];
        if (adiff(gr.ang, ang(s)) <= 45) { gr.len += s.getLength(); gr.segs.push(s); if (gr.names.indexOf(nm) < 0) gr.names.push(nm); return; }
      }
      groups.push({ ang: ang(s), len: s.getLength(), segs: [s], names: [nm] });
    });
    var big = groups.filter(function (gr) { return gr.len >= 20; });
    return { front: front, groups: big.length ? big : groups.slice(0, 1) };
  }

  // Rotate so one street frontage is the x axis and the lot extends toward +y from y = 0.
  function Frame(g, main) {
    var th = ang(main), cc = main.getCentroid();
    var t = th * Math.PI / 180, c = Math.cos(t), s = Math.sin(t), ox = cc.getX(), oy = cc.getY();
    if (Math.abs(c) < 2.5e-16) c = 0; if (Math.abs(s) < 2.5e-16) s = 0;
    this.th = th; this.org = [ox, oy];
    var m = [c, s, -c * ox - s * oy, -s, c, s * ox - c * oy];               // rotate by -th about org, then shift by -org
    var L = this._apply(m, g);
    this.flip = L.getCentroid().getY() < 0;
    if (this.flip) m = m.map(function (v) { return -v; });
    var L2 = this._apply(m, g);
    this.shift = -bounds(L2)[1];
    m[5] += this.shift;
    this.m = m;
    var det = m[0] * m[4] - m[1] * m[3];
    this.inv = [m[4] / det, -m[1] / det, (m[1] * m[5] - m[4] * m[2]) / det, -m[3] / det, m[0] / det, (m[3] * m[2] - m[0] * m[5]) / det];
    this.L = this.to(g);
  }
  Frame.prototype._apply = function (m, g) { return new J.geom.util.AffineTransformation(m[0], m[1], m[2], m[3], m[4], m[5]).transform(g); };
  Frame.prototype.to = function (g) { return this._apply(this.m, g); };
  Frame.prototype.back = function (g) { return this._apply(this.inv, g); };
  Frame.prototype.toXY = function (p) { var m = this.m; return [m[0] * p[0] + m[1] * p[1] + m[2], m[3] * p[0] + m[4] * p[1] + m[5]]; };
  Frame.prototype.backXY = function (p) { var m = this.inv; return [m[0] * p[0] + m[1] * p[1] + m[2], m[3] * p[0] + m[4] * p[1] + m[5]]; };

  function envelope(lot, R, otherStreet) {
    if (lot.isEmpty()) return lot;
    var b = bounds(lot);
    var env = bufMitre(lot, -R.side).intersection(box(b[0] - 5, R.street_yard, b[2] + 5, b[3] - R.rear));
    if (otherStreet) env = env.difference(buf(otherStreet, R.street_yard));
    return env;
  }

  function sideBySide(F, H, O, R, P, otherStreet) {
    var L = F.L, b = bounds(L), minx = b[0], maxx = b[2], depth = b[3], cands = [];
    for (var x = minx + 20; x <= maxx - 20; x += 1.0) {
      var cut = box(minx - 5, -5, x, depth + 5), left = L.intersection(cut), right = L.difference(cut);
      var m = [[left.getArea() - R.min_area, "sf"], [right.getArea() - R.min_area, "sf"],
               [widthAt(left, R.street_yard) - R.min_width, "ft"], [widthAt(right, R.street_yard) - R.min_width, "ft"]];
      var ln = line([[x, -5], [x, depth + 5]]);
      if (H) m.push([(H.intersects(ln) ? -H.distance(ln) : H.distance(ln)) - R.side, "ft"]);
      cands.push({ sc: score(m, P), x: x, m: m, left: left, right: right });
    }
    if (!cands.length) return null;
    cands.sort(function (a, c) { return c.sc - a.sc; });                      // stable, like Python's sort
    var best = null;
    for (var i = 0; i < Math.min(6, cands.length); i++) {
      var cd = cands[i];
      var newLots = !H ? [cd.left, cd.right] : [cd.left, cd.right].filter(function (p) { return !buf(p, 0.01).intersects(H.getCentroid()); });
      var fit = true, shedBlock = false;
      for (var k = 0; k < newLots.length; k++) {
        var env = envelope(newLots[k], R, otherStreet);
        if (!fits(env, R.house_w, R.house_d)) { fit = false; break; }
        var sheds = O.filter(function (o) { return o.intersects(env); });
        if (sheds.length && !fits(env.difference(buf(union(sheds), R.side)), R.house_w, R.house_d)) shedBlock = true;
      }
      var mm = cd.m.concat([[fit ? 99.0 : -99.0, "ft"]]);
      var cand = { grade: grade(mm, P), score: score(mm, P), x: cd.x, m: mm, shed_block: shedBlock };
      if (best === null || cmp([cand.grade !== "fail" ? 1 : 0, cand.score], [best.grade !== "fail" ? 1 : 0, best.score]) > 0) best = cand;
      if (cand.grade === "pass") break;
    }
    var bl = line([[best.x, -5], [best.x, depth + 5]]);
    best.sheds_on_line = O.some(function (o) { return o.intersects(buf(bl, 1.0)); });
    best.line = F.back(line([[best.x, 0], [best.x, depth]]).intersection(buf(L, 0.01)));
    best.lot_w = widthAt(L, R.street_yard);
    return best;
  }

  function flag(F, H, O, R, P, tier, zoning, otherStreet) {
    if (!H) return null;
    var L = F.L, b = bounds(L), minx = b[0], maxx = b[2], depth = b[3];
    var hb = bounds(H), rearY = hb[3] + R.rear;
    var rear = L.intersection(box(minx - 5, rearY, maxx + 5, depth + 5));
    var reducedOk = tier === "URBAN" || (tier === "SUBURBAN" && (zoning.indexOf("RU") === 0 || zoning === "RS-M"));
    var best = null, widths = (reducedOk ? [R.pole_reduced] : []).concat([R.pole_std]);
    widths.forEach(function (w) {
      ["left", "right"].forEach(function (side) {
        var ptsA = [], ptsB = [], gapMin = 1e9, y = 0.5;
        while (y <= rearY + 0.01) {
          var sp = spanAt(L, y);
          if (sp === null) { y += 2.0; continue; }
          var xa = sp[0], xb = sp[1];
          if (side === "left") { ptsA.push([xa, y]); ptsB.push([xa + w, y]); } else { ptsA.push([xb, y]); ptsB.push([xb - w, y]); }
          var hs = (hb[1] - R.side <= y && y <= hb[3] + R.side) ? spanAt(H, y) : null;
          if (hs) gapMin = Math.min(gapMin, side === "left" ? hs[0] - xa : xb - hs[1]);
          y += 2.0;
        }
        if (ptsA.length < 2) return;
        var pole = buf(polygon(ptsA.concat(ptsB.slice().reverse())), 0).intersection(L);
        var frontLot = L.intersection(box(minx - 5, -5, maxx + 5, rearY)).difference(pole);
        var fw = widthAt(frontLot, R.street_yard);
        var ys = []; for (var k = 5; k < Math.trunc(Math.max(6, depth - rearY)); k += 5) ys.push(rearY + k);
        var rearW = 0.0; ys.forEach(function (yy) { rearW = Math.max(rearW, widthAt(rear, yy)); });
        var env = bufMitre(rear, -R.side);
        if (otherStreet) env = env.difference(buf(otherStreet, R.street_yard));
        var fit = fits(env, R.house_w, R.house_d);
        var shedsRear = O.filter(function (o) { return o.intersects(env); });
        var shedBlock = !!(fit && shedsRear.length && !fits(env.difference(buf(union(shedsRear), R.side)), R.house_w, R.house_d));
        var m = [[gapMin - (w + R.side), "ft"],
                 [fw - (w < R.pole_std ? R.front_lot_width_flag : (R.front_lot_width_std != null ? R.front_lot_width_std : R.min_width)), "ft"],   // RS-20: 80 ft (7.1.2B note 2)
                 [frontLot.getArea() - R.min_area, "sf"], [rear.getArea() - R.min_area, "sf"],
                 [rearW - R.min_width, "ft"], [fit ? 99.0 : -99.0, "ft"]];
        var gr = grade(m, P);
        var cand = { grade: gr, score: score(m, P), pole_ft: w, m: m, shed_block: shedBlock,
                     sheds_on_pole: O.some(function (o) { return o.intersects(pole); }),
                     geo: { pole: F.back(pole), front: F.back(frontLot), rear: F.back(rear) },
                     side: side, rear_y: rearY };
        if (best === null || cmp([RANK[gr], cand.score], [RANK[best.grade], best.score]) > 0) best = cand;
      });
    });
    return best;
  }

  var FLAG_WHY = ["side gap next to the house too narrow for the pole plus a 5 ft yard", "front lot too narrow",
                  "front lot under the minimum area", "rear lot under the minimum area", "rear lot too narrow",
                  "the test house will not fit on the rear lot"];
  function flagReason(cand, P) {
    var m = cand.m, k = P.margin_sf / P.margin_ft, worst = 0, wv = Infinity;
    for (var i = 0; i < m.length; i++) { var v = m[i][1] === "sf" ? m[i][0] / k : m[i][0]; if (v < wv) { wv = v; worst = i; } }
    return FLAG_WHY[worst];
  }

  function attrsOf(f) { return f.attributes || {}; }

  // ── zoning: same as screen.py resolve_zoning / zoning_reason ─────────────────────────────────────────────────────
  function zparts(label) {
    var out = [];
    String(label == null ? "" : label).toUpperCase().replace(/\r/g, "").replace(/\n/g, "").split(",").forEach(function (p) {
      p = p.trim(); if (!p) return;
      var dplan = p.replace(/ /g, "").indexOf("(D)") >= 0;
      var base = p.split(" (D)").join("").split("(D)").join("").trim();
      out.push([base.indexOf("PDR") === 0 ? "PDR" : base, dplan]);
    });
    return out;
  }
  function resolveZoning(raw, zoningFeats, g) {
    var parts = zparts(raw).filter(function (p) { return p[0] !== "COUNTY"; });
    var area = {}, order = [], key = function (k) { return k[0] + "|" + k[1]; };
    (zoningFeats || []).forEach(function (f) {
      var zg = esriGeom(f.geometry); if (zg === null) return;
      var a = buf(zg, 0).intersection(g).getArea(), zp = zparts(attrsOf(f).UDO_LABEL);
      if (a > 1 && zp.length) { var k = key(zp[0]); if (!(k in area)) { area[k] = 0; order.push(zp[0]); } area[k] += a; }
    });
    var best = null;
    order.forEach(function (k) { if (best === null || area[key(k)] > area[key(best)]) best = k; });
    if (!parts.length) {
      if (best === null) return ["", false, ""];
      return [best[0], best[1], "the county record has no zoning; Durham's zoning map shows " + best[0]];
    }
    var bases = [];
    parts.forEach(function (p) { if (bases.indexOf(p[0]) < 0) bases.push(p[0]); });
    if (bases.length === 1) return [bases[0], parts.some(function (p) { return p[1]; }), ""];
    if (best !== null && bases.indexOf(best[0]) >= 0) return [best[0], best[1], "split zoning (" + bases.join(", ") + "); " + best[0] + " covers most of the lot"];
    var res_ = bases.filter(function (b) { return DISTRICTS.indexOf(b) >= 0; }), b0 = res_.length ? res_[0] : bases[0];
    return [b0, parts.some(function (p) { return p[0] === b0 && p[1]; }), "split zoning (" + bases.join(", ") + "); checked as " + b0 + ", confirm on Durham's zoning map"];
  }
  function zoningReason(district) {
    if (!district) return "no zoning found on the county record or Durham's zoning map; check the address with Durham Planning";
    if (district === "PDR") return "zoned PDR (Planned Development Residential): it follows its own approved development plan (Sec. 6.11), so it needs its own plan review and is not screened";
    if (NONRES.hasOwnProperty(district)) return "zoned " + district + " (" + NONRES[district] + "), a nonresidential district; new house lots are not screened there";
    if (DESIGN.some(function (d) { return district.indexOf(d) === 0; })) return "zoned " + district + ", a design district with its own form standards (Article 16); not screened";
    return "zoned " + district + " under another town's or older county code, not the Durham UDO; this screen covers the nine Durham residential districts";
  }
  function districtWhere(district, tier, inWs) {
    if (district !== "RR") return "";
    return String(tier || "").toUpperCase() === "RURAL" ? (inWs ? "rural_ws" : "rural") : "other";
  }

  // Screen one parcel. Same inputs as screen.py screen_parcel (Esri JSON in feet, gis.surroundings() shape, rules params).
  // Returns {res (same fields as Python), sketch (JSTS geometries, feet), detail (the chosen layout, for the report)}.
  function screenParcel(attrs, geometry, surr, P) {
    var city = String(attrs.CITY || "").toUpperCase();
    var landClass = String(attrs.LAND_CLASS || "").toUpperCase();
    var g = esriGeom(geometry);
    var res = { pin: attrs.PIN, parcel_address: attrs.LOCATION_ADDR, zoning: String(attrs.ZONING || "").toUpperCase().trim(), land_class: landClass, tier: null,
                area_sf: null, frontage_ft: null, lot_width_ft: null, depth_ft: null, house_footprint_sf: null, corner: false,
                side_by_side: null, flag_lot: null, flag_pole_ft: null, split_type: "", label: UNCLEAR, why: [], notes: [],
                historic_district: false, npo: false, flood: false };
    var sketch = {}, detail = {};
    var out = function () { return { res: res, sketch: sketch, detail: detail }; };
    if (g === null || g.isEmpty()) { res.why.push("the parcel has no usable shape in the county map"); return out(); }
    if (g.getGeometryType() === "MultiPolygon") {
      res.notes.push("parcel in more than one piece");
      var ps = parts(g), mx = ps[0];
      ps.forEach(function (p) { if (p.getArea() > mx.getArea()) mx = p; });
      g = mx;
    }
    sketch.lot = g;
    res.area_sf = pyRound(g.getArea(), 0);
    if (city.split(",").indexOf("DURHAM") < 0) {
      res.label = OUTSIDE;
      res.why.push("county records place it in " + (title(city) || "no city") + " (not the City of Durham)");
      return out();
    }
    if (city !== "DURHAM") res.notes.push("parcel split between cities (" + title(city) + ")");
    var rz = resolveZoning(attrs.ZONING, surr.zoning, g), zoning = rz[0];
    res.zoning = zoning;
    if (rz[2]) res.notes.push(rz[2]);
    var dists = P.districts || {};
    if (P.zones.indexOf(zoning) < 0 && !dists.hasOwnProperty(zoning)) {
      res.label = NOT_ZONED;
      res.why.push(zoningReason(zoning));
      return out();
    }
    if (rz[1]) res.notes.push("rezoned with a development plan (D): its commitments can be stricter than the district minimums, verify");
    if (!(landClass.indexOf("RES/") === 0 || landClass.indexOf("VAC RES") === 0 || landClass.indexOf("VACRES") === 0)) {
      res.label = NOT_RES;
      res.why.push("land class " + (landClass || "blank"));
      return out();
    }

    var c = g.getInteriorPoint();
    var tiers = (surr.tiers || []).map(function (f) { return [esriGeom(f.geometry), String(attrsOf(f).TYPE || "").trim().toUpperCase()]; });
    for (var ti = 0; ti < tiers.length; ti++) if (tiers[ti][0] !== null && tiers[ti][0].contains(c)) { res.tier = tiers[ti][1]; break; }
    if (P.zones.indexOf(zoning) < 0) {               // this district's own numbers (Sec. 7.1.2B; RR: Sec. 6.2.1A)
      var inWs = (surr.watershed || []).some(function (f) { var x = esriGeom(f.geometry); return x !== null && x.intersects(g); });
      var dv = dists[zoning], v = dv[districtWhere(zoning, res.tier, inWs)];
      if (v == null) v = dv[Object.keys(dv).sort()[0]];
      var P2 = {}; Object.keys(P).forEach(function (k) { P2[k] = P[k]; }); Object.keys(v).forEach(function (k) { P2[k] = v[k]; });
      P = P2;
    }
    var lhd = (surr.historic || []).map(function (f) { return esriGeom(f.geometry); });
    var npo = (surr.npo || []).map(function (f) { return esriGeom(f.geometry); });
    var flood = (surr.flood || []).filter(function (f) { var z = attrsOf(f).ZoneCode; return z !== "X" && z !== "0.2 PCT ANNUAL CHANCE FLOOD HAZARD"; })
      .map(function (f) { return esriGeom(f.geometry); });
    res.historic_district = lhd.some(function (x) { return x !== null && x.intersects(g); });
    res.npo = npo.some(function (x) { return x !== null && x.intersects(g); });
    var fl = flood.length ? union(flood.filter(function (x) { return x !== null; }).map(function (x) { return buf(x, 0); })) : null;
    res.flood = !!(fl !== null && fl.intersection(g).getArea() > 0.02 * g.getArea());
    if (res.historic_district) res.notes.push("local historic district (extra review)");
    if (res.npo) res.notes.push("Neighborhood Protection Overlay (yard changes possible)");
    if (res.flood) res.notes.push("part of the lot is in a flood zone");

    var rsegs = [], rnames = [];
    (surr.roads || []).forEach(function (f) {
      var rg = esriGeom(f.geometry);
      if (rg === null) return;
      var a = attrsOf(f), nm = a.ROAD_NAME || a.STRNAME || a.FULLNAME || a.STREET_NAME || "?";
      parts(rg).forEach(function (ln) {
        var cc = coordsOf(ln);
        for (var i = 0; i < cc.length - 1; i++) { rsegs.push(line([cc[i], cc[i + 1]])); rnames.push(nm); }
      });
    });
    if (!rsegs.length) { res.why.push("no street centerlines found near the lot"); return out(); }
    var fr = frontage(g, rsegs, rnames), groups = fr.groups;
    res.frontage_ft = pyRound(fr.front.reduce(function (a, f) { return a + f[0].getLength(); }, 0), 1);
    if (res.frontage_ft < 5) { res.why.push("no street frontage found (landlocked, alley only, or a map mismatch)"); return out(); }
    res.corner = groups.length >= 2;
    if (res.corner) res.notes.push("corner lot: checked from each street side");

    var bpolys = (surr.buildings || []).map(function (f) { return esriGeom(f.geometry); }).filter(function (b) { return b !== null && !b.isEmpty(); });
    var on = bpolys.filter(function (b) { return b.intersection(g).getArea() >= 0.5 * b.getArea(); });
    var house = null;
    on.forEach(function (p) { if (house === null || p.getArea() > house.getArea()) house = p; });
    var others = on.filter(function (p) { return p !== house; });
    if (house !== null) { res.house_footprint_sf = pyRound(house.getArea(), 0); sketch.house = house; }
    else res.notes.push("no building found (vacant, or already torn down)");
    if (others.length) res.notes.push(others.length + " other building(s) on the lot");
    detail.others = others;

    var sets = [["standard", P]];
    if (P.small) { var Ps = {}; Object.keys(P).forEach(function (k) { Ps[k] = P[k]; }); Object.keys(P.small).forEach(function (k) { Ps[k] = P.small[k]; }); sets.push(["Small Lot Option", Ps]); }
    var best = null;            // {key, kind, cand, F, option, gr}
    groups.forEach(function (gr, gi) {
      var main = gr.segs[0];
      gr.segs.forEach(function (s) { if (s.getLength() > main.getLength()) main = s; });
      var F = new Frame(g, main);
      var other = []; groups.forEach(function (og) { if (og !== gr) og.segs.forEach(function (s) { other.push(F.to(s)); }); });
      var otherStreet = other.length ? union(other) : null;
      var H = house !== null ? F.to(house) : null;
      var O = others.map(function (p) { return F.to(p); });
      if (gi === 0) {
        res.lot_width_ft = pyRound(widthAt(F.L, P.street_yard), 1);
        res.depth_ft = pyRound(bounds(F.L)[3], 1);
        detail.frame0 = F;
      }
      sets.forEach(function (st) {
        var option = st[0], R = st[1];
        [["side-by-side split", sideBySide(F, H, O, R, P, otherStreet)], ["flag lot", flag(F, H, O, R, P, res.tier || "", zoning, otherStreet)]].forEach(function (kc) {
          var kind = kc[0], cand = kc[1];
          if (cand === null) return;
          var key = [RANK[cand.grade], option === "standard" ? 1 : 0, cand.score];
          if (best === null || cmp(key, best.key) > 0) best = { key: key, kind: kind, cand: cand, F: F, option: option, gr: gr, R: R };
          if (kind === "side-by-side split" && gi === 0 && option === "standard") { res.side_by_side = cand.grade; detail.side0 = cand; }
          if (kind === "flag lot" && gi === 0 && option === "standard") { res.flag_lot = cand.grade; res.flag_pole_ft = cand.pole_ft; detail.flag0 = cand; }
        });
      });
    });
    if (house === null && res.flag_lot === null) res.flag_lot = "n/a (no house)";
    if (best === null) { res.label = FAILS; res.why.push("no split or flag lot layout could be drawn on this lot"); return out(); }

    var kind = best.kind, cand = best.cand, option = best.option, grp = best.gr;
    detail.best = best;
    if (res.corner) {
      var nms = grp.names.filter(function (n) { return n !== "?"; }).map(title).sort();
      res.notes.push("best result measured from " + (nms.length ? nms : ["the main street"]).join(" / "));
    }
    if (cand.grade === "fail") {
      res.label = FAILS;
      var lotW = res.lot_width_ft || 0;
      if (lotW < 2 * P.min_width - P.margin_ft) res.why.push("split: width " + fixed0(lotW) + " ft is under " + fixed0(2 * P.min_width) + " ft");
      else if (res.area_sf < 2 * P.min_area - P.margin_sf) res.why.push("split: area " + commas(res.area_sf) + " sf is under " + commas(pyRound(2 * P.min_area, 0)) + " sf");
      if (kind === "flag lot" || house !== null) {
        var fc = kind === "flag lot" ? flagReason(cand, P) : null;
        if (fc) res.why.push("flag: " + fc);
      }
      if (!res.why.length) res.why.push("the new lots fall short of the minimums once the house and yards are placed");
      return out();
    }
    res.split_type = kind + (kind === "flag lot" ? " (" + Math.trunc(cand.pole_ft) + " ft pole)" : "") + (option !== "standard" ? " using the Small Lot Option" : "");
    res.label = cand.grade === "pass" ? MEETS : UNCLEAR;
    if (cand.grade === "close") res.why.push("within " + fixed0(P.margin_ft) + " ft / " + fixed0(P.margin_sf) + " sf of a minimum: too close to call");
    if (kind === "side-by-side split") {
      sketch.split = cand.line;
      if (cand.sheds_on_line) res.notes.push(SHED.replace("{where}", "on the new lot line"));
    } else {
      sketch.pole = cand.geo.pole; sketch.front = cand.geo.front; sketch.rear = cand.geo.rear;
      if (cand.sheds_on_pole) res.notes.push(SHED.replace("{where}", "in the flag pole's path"));
      if (cand.pole_ft < P.pole_std) res.notes.push("reduced pole: the rear house is capped at 1,200 heated sf and 2 stories / 32 ft");
    }
    if (cand.shed_block) res.notes.push(SHED.replace("{where}", "where the new house would go"));
    if (res.label === MEETS && (res.flood || res.historic_district)) {
      res.label = UNCLEAR;
      res.why.push("passes the numbers, but the " + (res.flood ? "flood zone" : "local historic district") + " needs review");
    }
    if (res.label === MEETS && res.corner) res.notes.push("corner lot: confirm which yard is the street yard with Planning");
    return out();
  }

  // rules.params() from screener_rules.json
  var DKEYS = [["min_area", "min_lot_area"], ["min_width", "min_lot_width"], ["street_yard", "street_yard"], ["side", "side_yard"], ["rear", "rear_yard"]];
  function districtsOf(by) {          // same as rules.py _districts
    var out = {};
    DISTRICTS.forEach(function (d) {
      var col = d === "RU-5(2)" ? "RU-5" : d;
      (d === "RR" ? ["rural_ws", "rural", "other"] : [""]).forEach(function (where) {
        var vals = {};
        for (var i = 0; i < DKEYS.length; i++) {
          var r = by["d:" + col + ":" + DKEYS[i][1] + (where ? ":" + where : "")];
          if (!r || r.value == null) { vals = null; break; }
          vals[DKEYS[i][0]] = parseFloat(r.value) * (r.unit === "ac" ? 43560 : 1);
        }
        if (!vals) return;
        var ff = by["d:" + col + ":flag_front_width"];
        if (ff && ff.value != null) vals.front_lot_width_std = parseFloat(ff.value);
        (out[d] = out[d] || {})[where] = vals;
      });
    });
    return out;
  }
  function params(data) {
    var by = {}; data.rules.forEach(function (r) { by[r.id] = r; });
    var v = function (i) { return parseFloat(by[i].value); };
    var p = { min_area: v("min_lot_area"), min_width: v("min_lot_width"), street_yard: v("street_yard"), side: v("side_yard"),
              rear: v("rear_yard"), pole_std: v("flag_pole_standard"), pole_reduced: v("flag_pole_reduced"),
              front_lot_width_flag: v("flag_remaining_lot_width"), house_w: parseFloat(data.test_house.width_ft),
              house_d: parseFloat(data.test_house.depth_ft), margin_ft: parseFloat(data.close_call_margin.ft),
              margin_sf: parseFloat(data.close_call_margin.sf), zones: (data.zones || []).map(function (z) { return String(z).toUpperCase(); }) };
    p.districts = districtsOf(by);
    if (data.small_lot_option_enabled) {
      p.small = { min_area: v("small_lot_min_area"), min_width: v("small_lot_min_width"), street_yard: v("small_lot_street_yard"),
                  side: v("small_lot_side_yard"), rear: v("small_lot_rear_yard") };
    }
    return p;
  }

  window.LotScreen = {
    screen: screenParcel, params: params, resolveZoning: resolveZoning, zoningReason: zoningReason, districtWhere: districtWhere, DISTRICTS: DISTRICTS, esriGeom: esriGeom, Frame: Frame, frontage: frontage, segs: segs, envelope: envelope, fits: fits, labels: { MEETS: MEETS, UNCLEAR: UNCLEAR, FAILS: FAILS, NOT_ZONED: NOT_ZONED, OUTSIDE: OUTSIDE, NOT_RES: NOT_RES },
    geo: { polygon: polygon, box: box, line: line, bounds: bounds, parts: parts, buf: buf, bufMitre: bufMitre, union: union, coordsOf: coordsOf,
           widthAt: widthAt, spanAt: spanAt, centroidXY: centroidXY, GF: GF }
  };
})();
