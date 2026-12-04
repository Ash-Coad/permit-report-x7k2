/* Lotline map fallback for browsers without WebGL (Ash, Dec 3 2026: "The map needs a browser with WebGL").
   Gives the app the SAME interface it uses from MapLibre (window.maplibregl: Map, Popup, LngLatBounds, controls,
   geojson sources, circle / symbol / fill / line / heatmap / raster layers, layer clicks and hovers), drawn with
   Leaflet raster tiles plus one plain 2D canvas. app.js loads this only when WebGL is not available, so the maps keep
   their markers, popups and clicks. Only the MapLibre features app.js uses are implemented.
   Zoom: MapLibre zoom z = Leaflet zoom - 1 (512 px vs 256 px world tiles); every number the app passes is MapLibre's. */
(function () {
  "use strict";
  var L = window.L;
  var BASE_TILES = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
  var BASE_ATTR = "&copy; OpenStreetMap contributors";

  // ── expressions (the subset app.js uses) ─────────────────────────────────────────────────────────────────────────
  function ev(x, f, z, extra) {
    if (!Array.isArray(x)) return x;
    var op = x[0], a = function (i) { return ev(x[i], f, z, extra); };
    switch (op) {
      case "get": return f && f.properties ? f.properties[x[1]] : undefined;
      case "literal": return x[1];
      case "zoom": return z;
      case "heatmap-density": return extra;
      case "concat": return x.slice(1).map(function (_, i) { var v = a(i + 1); return v == null ? "" : String(v); }).join("");
      case "to-string": var s = a(1); return s == null ? "" : String(s);
      case "==": return a(1) === a(2);
      case "!=": return a(1) !== a(2);
      case "<": return a(1) < a(2);
      case ">": return a(1) > a(2);
      case "<=": return a(1) <= a(2);
      case ">=": return a(1) >= a(2);
      case "!": return !a(1);
      case "all": for (var i = 1; i < x.length; i++) if (!a(i)) return false; return true;
      case "any": for (var j = 1; j < x.length; j++) if (a(j)) return true; return false;
      case "in": var v = a(1), arr = a(2); return Array.isArray(arr) ? arr.indexOf(v) >= 0 : String(arr).indexOf(v) >= 0;
      case "case": for (var k = 1; k < x.length - 1; k += 2) if (a(k)) return a(k + 1); return a(x.length - 1);
      case "match": var mv = a(1); for (var m = 2; m < x.length - 1; m += 2) { var lab = x[m]; if (Array.isArray(lab) ? lab.indexOf(mv) >= 0 : lab === mv) return a(m + 1); } return a(x.length - 1);
      case "coalesce": for (var c = 1; c < x.length; c++) { var cv = a(c); if (cv != null) return cv; } return null;
      case "step": var sv = a(1), out = a(2); for (var st = 3; st < x.length; st += 2) { if (sv >= x[st]) out = a(st + 1); else break; } return out;
      case "interpolate": {
        var kind = x[1], t = a(2), stops = [];
        for (var q = 3; q < x.length; q += 2) stops.push([x[q], x[q + 1]]);
        if (t <= stops[0][0]) return ev(stops[0][1], f, z, extra);
        if (t >= stops[stops.length - 1][0]) return ev(stops[stops.length - 1][1], f, z, extra);
        for (var p = 0; p < stops.length - 1; p++) {
          var s0 = stops[p], s1 = stops[p + 1];
          if (t >= s0[0] && t <= s1[0]) {
            var base = kind[0] === "exponential" ? kind[1] : 1, u = s1[0] - s0[0];
            var r = base === 1 ? (t - s0[0]) / u : (Math.pow(base, t - s0[0]) - 1) / (Math.pow(base, u) - 1);
            var v0 = ev(s0[1], f, z, extra), v1 = ev(s1[1], f, z, extra);
            if (typeof v0 === "number") return v0 + (v1 - v0) * r;
            return mixColor(v0, v1, r);
          }
        }
        return ev(stops[0][1], f, z, extra);
      }
    }
    return x;
  }
  var CC = null;
  function rgba(c) {
    if (Array.isArray(c)) return c;
    CC = CC || document.createElement("canvas").getContext("2d");
    CC.fillStyle = "#000"; CC.fillStyle = c; var s = CC.fillStyle;
    if (s[0] === "#") return [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16), 1];
    var m = s.match(/[\d.]+/g) || [0, 0, 0, 1]; return [+m[0], +m[1], +m[2], m[3] == null ? 1 : +m[3]];
  }
  function mixColor(a, b, r) { var p = rgba(a), q = rgba(b); return "rgba(" + [0, 1, 2].map(function (i) { return Math.round(p[i] + (q[i] - p[i]) * r); }).join(",") + "," + (p[3] + (q[3] - p[3]) * r) + ")"; }

  // ── LngLatBounds, Popup, controls ───────────────────────────────────────────────────────────────────────────────
  function LngLatBounds(sw, ne) { this._w = Infinity; this._s = Infinity; this._e = -Infinity; this._n = -Infinity; if (sw) this.extend(sw); if (ne) this.extend(ne); }
  LngLatBounds.prototype.extend = function (p) {
    if (p instanceof LngLatBounds) { this.extend([p._w, p._s]); this.extend([p._e, p._n]); return this; }
    var lng = Array.isArray(p) ? p[0] : p.lng, lat = Array.isArray(p) ? p[1] : p.lat;
    this._w = Math.min(this._w, lng); this._e = Math.max(this._e, lng); this._s = Math.min(this._s, lat); this._n = Math.max(this._n, lat); return this;
  };
  LngLatBounds.prototype.getCenter = function () { return { lng: (this._w + this._e) / 2, lat: (this._s + this._n) / 2 }; };
  LngLatBounds.prototype.isEmpty = function () { return !(this._w <= this._e); };
  LngLatBounds.prototype.contains = function (p) { var lng = Array.isArray(p) ? p[0] : p.lng, lat = Array.isArray(p) ? p[1] : p.lat; return lng >= this._w && lng <= this._e && lat >= this._s && lat <= this._n; };
  LngLatBounds.prototype.getWest = function () { return this._w; }; LngLatBounds.prototype.getEast = function () { return this._e; };
  LngLatBounds.prototype.getSouth = function () { return this._s; }; LngLatBounds.prototype.getNorth = function () { return this._n; };
  function toLB(b) { if (b instanceof LngLatBounds) return L.latLngBounds([b._s, b._w], [b._n, b._e]); return L.latLngBounds([b[0][1], b[0][0]], [b[1][1], b[1][0]]); }

  function Popup(o) { this.o = o || {}; this.ll = null; this.html = ""; this.p = null; }
  Popup.prototype.setLngLat = function (ll) { this.ll = Array.isArray(ll) ? ll : [ll.lng, ll.lat]; if (this.p) this.p.setLatLng([this.ll[1], this.ll[0]]); return this; };
  Popup.prototype.setHTML = function (h) { this.html = h; if (this.p) this.p.setContent(h); return this; };
  Popup.prototype.addTo = function (m) {
    if (!this.p) this.p = L.popup({ closeButton: !!this.o.closeButton, autoClose: false, closeOnClick: false, autoPan: false, offset: [0, -(this.o.offset || 0)], className: "ml-pop " + (this.o.className || "") });
    this.p.setLatLng([this.ll[1], this.ll[0]]).setContent(this.html); if (!m.lm.hasLayer(this.p)) this.p.addTo(m.lm); return this;
  };
  Popup.prototype.remove = function () { if (this.p && this.p._map) this.p.remove(); return this; };
  function NavigationControl() { this.nav = true; }
  function ScaleControl() { this.scale = true; }

  // ── Map ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  function Map(o) {
    var me = this; this.o = o; this.sources = {}; this.layers = []; this.byId = {}; this.images = {}; this.handlers = {}; this.lh = [];
    var el = typeof o.container === "string" ? document.getElementById(o.container) : o.container;
    this.el = el; el.classList.add("maplite");
    var c = o.center || [0, 0];
    this.lm = L.map(el, { zoomControl: false, attributionControl: false, zoomSnap: 0, zoomDelta: 0.5, wheelPxPerZoomLevel: 90,
      minZoom: (o.minZoom != null ? o.minZoom : 0) + 1, maxZoom: (o.maxZoom != null ? o.maxZoom : 22) + 1, preferCanvas: true })
      .setView([c[1], c[0]], (o.zoom || 1) + 1);
    this.attr = L.control.attribution({ prefix: false }).addTo(this.lm);
    var st = o.style;
    if (typeof st === "string" || !st) L.tileLayer(BASE_TILES, { maxZoom: 23, maxNativeZoom: 19, className: "maplite-base", attribution: BASE_ATTR, detectRetina: false }).addTo(this.lm);
    else {
      Object.keys(st.sources || {}).forEach(function (k) { me.addSource(k, st.sources[k]); });
      (st.layers || []).forEach(function (l) { me.addLayer(l); });
    }
    // one canvas for every vector layer, redrawn after each move
    var Over = L.Layer.extend({
      onAdd: function (m) { this.c = L.DomUtil.create("canvas", "maplite-canvas"); this.c.style.pointerEvents = "none"; m.getPanes().overlayPane.appendChild(this.c); m.on("moveend zoomend resize viewreset", this.draw, this); m.on("move", this.draw, this); this.draw(); },
      onRemove: function (m) { L.DomUtil.remove(this.c); m.off("moveend zoomend resize viewreset move", this.draw, this); },
      draw: function () { me._draw(this.c); }
    });
    this.over = new Over().addTo(this.lm);
    this.touchZoomRotate = { disableRotation: function () {} };
    this.dragRotate = { disable: function () {} };
    this.canvasStub = this.el;
    this.lm.on("mousemove", function (e) { me._hover(e); });
    this.lm.on("mouseout", function () { me._hover(null); });
    this.lm.on("click", function (e) { me._click(e); });
    setTimeout(function () { me._fire("load", {}); me.lm.invalidateSize(); me._redraw(); }, 0);
  }
  Map.prototype.isFallback = true;
  Map.prototype._fire = function (t, e) { (this.handlers[t] || []).slice().forEach(function (fn) { fn(e); }); };
  Map.prototype.on = function (t, a, b) {
    if (typeof a === "function") { (this.handlers[t] = this.handlers[t] || []).push(a); return this; }
    this.lh.push({ t: t, id: a, fn: b }); return this;
  };
  Map.prototype.off = function () { return this; };
  Map.prototype.once = function (t, fn) { var me = this, w = function (e) { me.handlers[t] = (me.handlers[t] || []).filter(function (x) { return x !== w; }); fn(e); }; return this.on(t, w); };
  Map.prototype.addControl = function (ctl, pos) {
    var p = { "top-left": "topleft", "top-right": "topright", "bottom-left": "bottomleft", "bottom-right": "bottomright" }[pos || "top-right"] || "topright", me = this;
    if (ctl.nav) L.control.zoom({ position: p }).addTo(this.lm);
    else if (ctl.scale) L.control.scale({ position: p, metric: false, imperial: true }).addTo(this.lm);
    else if (ctl.onAdd) { var C = L.Control.extend({ onAdd: function () { var d = ctl.onAdd(me); L.DomEvent.disableClickPropagation(d); return d; } }); new C({ position: p }).addTo(this.lm); }
    return this;
  };
  Map.prototype.getCanvas = function () { return this.el; };
  Map.prototype.project = function (ll) { var p = this._pt(Array.isArray(ll) ? ll : [ll.lng, ll.lat]); return { x: p[0], y: p[1] }; };
  Map.prototype.unproject = function (p) { var q = this.lm.containerPointToLatLng(Array.isArray(p) ? p : [p.x, p.y]); return { lng: q.lng, lat: q.lat }; };
  Map.prototype.loaded = function () { return !this._raf; };
  Map.prototype.areTilesLoaded = function () { return true; };
  Map.prototype.getContainer = function () { return this.el; };
  Map.prototype.resize = function () { this.lm.invalidateSize(); this._redraw(); return this; };
  Map.prototype.getZoom = function () { return this.lm.getZoom() - 1; };
  Map.prototype.getCenter = function () { var c = this.lm.getCenter(); return { lng: c.lng, lat: c.lat }; };
  Map.prototype.getBounds = function () { var b = this.lm.getBounds(); return new LngLatBounds([b.getWest(), b.getSouth()], [b.getEast(), b.getNorth()]); };
  Map.prototype.jumpTo = function (o) { var c = o.center ? (Array.isArray(o.center) ? o.center : [o.center.lng, o.center.lat]) : null; this.lm.setView(c ? [c[1], c[0]] : this.lm.getCenter(), o.zoom != null ? o.zoom + 1 : this.lm.getZoom(), { animate: false }); return this; };
  Map.prototype.flyTo = function (o) { var c = Array.isArray(o.center) ? o.center : [o.center.lng, o.center.lat]; this.lm.flyTo([c[1], c[0]], o.zoom != null ? o.zoom + 1 : this.lm.getZoom(), { duration: (o.duration || 600) / 1000 }); return this; };
  Map.prototype.easeTo = function (o) { var c = Array.isArray(o.center) ? o.center : [o.center.lng, o.center.lat]; this.lm.setView([c[1], c[0]], o.zoom != null ? o.zoom + 1 : this.lm.getZoom(), { animate: !!o.duration }); return this; };
  Map.prototype.fitBounds = function (b, o) {
    o = o || {}; var pd = typeof o.padding === "number" ? o.padding : 0;
    var lb = toLB(b); if (!lb.isValid()) return this;
    this.lm.fitBounds(lb, { padding: [pd, pd], maxZoom: o.maxZoom != null ? o.maxZoom + 1 : this.lm.getMaxZoom(), animate: o.animate !== false && !!o.duration });
    return this;
  };
  Map.prototype.getStyle = function () { return { layers: this.layers.map(function (l) { return l.spec; }) }; };
  Map.prototype.hasImage = function (id) { return !!this.images[id]; };
  Map.prototype.addImage = function (id, img, o) {
    var c = document.createElement("canvas"); c.width = img.width; c.height = img.height;
    var g = c.getContext("2d"), d = g.createImageData(img.width, img.height); d.data.set(img.data); g.putImageData(d, 0, 0);
    this.images[id] = { c: c, w: img.width / ((o && o.pixelRatio) || 1), h: img.height / ((o && o.pixelRatio) || 1) };
  };
  Map.prototype.addSource = function (id, s) {
    var me = this, src = { spec: s, data: s.data || { type: "FeatureCollection", features: [] } };
    src.setData = function (d) { src.data = d; me._redraw(); return src; };
    this.sources[id] = src;
    if (s.type === "raster") src.tiles = s.tiles;
    if (s.attribution) this.attr.addAttribution(s.attribution);
  };
  Map.prototype.getSource = function (id) { return this.sources[id]; };
  Map.prototype.getLayer = function (id) { return this.byId[id]; };
  Map.prototype.getLayoutProperty = function (id, k) { var l = this.byId[id]; return l ? l.layout[k] : undefined; };
  Map.prototype.getPaintProperty = function (id, k) { var l = this.byId[id]; return l ? l.paint[k] : undefined; };
  Map.prototype.querySourceFeatures = function (id) { var s = this.sources[id]; return s && s.data ? (s.data.type === "FeatureCollection" ? s.data.features : [s.data]).slice() : []; };
  Map.prototype.addLayer = function (spec, before) {
    var l = { spec: spec, id: spec.id, type: spec.type, src: spec.source, filter: spec.filter || null, paint: Object.assign({}, spec.paint || {}),
              layout: Object.assign({}, spec.layout || {}), minz: spec.minzoom != null ? spec.minzoom : -1, maxz: spec.maxzoom != null ? spec.maxzoom : 99 };
    if (l.type === "raster") {
      var s = this.sources[l.src];
      l.tl = L.tileLayer(String(s.tiles[0]), { maxNativeZoom: s.spec.maxzoom || 20, maxZoom: 23, tileSize: 256 });
      if (l.layout.visibility !== "none") l.tl.addTo(this.lm);
    }
    var i = before && this.byId[before] ? this.layers.indexOf(this.byId[before]) : -1;
    if (i >= 0) this.layers.splice(i, 0, l); else this.layers.push(l);
    this.byId[l.id] = l; this._redraw();
  };
  Map.prototype.setLayoutProperty = function (id, k, v) {
    var l = this.byId[id]; if (!l) return; l.layout[k] = v;
    if (l.tl && k === "visibility") { if (v === "none") l.tl.remove(); else if (!this.lm.hasLayer(l.tl)) l.tl.addTo(this.lm); }
    this._redraw();
  };
  Map.prototype.setPaintProperty = function (id, k, v) { var l = this.byId[id]; if (l) { l.paint[k] = v; this._redraw(); } };
  Map.prototype.setFilter = function (id, f) { var l = this.byId[id]; if (l) { l.filter = f || null; this._redraw(); } };
  Map.prototype.setLayerZoomRange = function (id, a, b) { var l = this.byId[id]; if (l) { l.minz = a; l.maxz = b; } };
  Map.prototype.remove = function () { this.lm.remove(); };
  Map.prototype._redraw = function () { var me = this; if (this._raf) return; this._raf = requestAnimationFrame(function () { me._raf = 0; if (me.over && me.over.c) me._draw(me.over.c); me._fire("idle", {}); }); };

  // features of a layer that pass its filter and zoom range, with screen positions
  Map.prototype._feats = function (l, z) {
    if (l.layout.visibility === "none" || z < l.minz || z >= l.maxz) return [];
    var s = this.sources[l.src]; if (!s || !s.data) return [];
    var fs = s.data.type === "FeatureCollection" ? s.data.features : [s.data];
    return l.filter ? fs.filter(function (f) { return ev(l.filter, f, z); }) : fs;
  };
  Map.prototype._pt = function (c) { var p = this.lm.latLngToContainerPoint([c[1], c[0]]); return [p.x, p.y]; };
  Map.prototype._draw = function (cv) {
    var lm = this.lm, size = lm.getSize(), dpr = window.devicePixelRatio || 1, me = this, z = this.getZoom();
    var tl = lm.containerPointToLayerPoint([0, 0]); L.DomUtil.setPosition(cv, tl);
    cv.width = size.x * dpr; cv.height = size.y * dpr; cv.style.width = size.x + "px"; cv.style.height = size.y + "px";
    var g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, size.x, size.y);
    this.layers.forEach(function (l) {
      if (l.type === "raster") return;
      var fs = me._feats(l, z); if (!fs.length) return;
      var P = function (k, f, d) { var v = l.paint[k]; return v == null ? d : ev(v, f, z); };
      var Ly = function (k, f, d) { var v = l.layout[k]; return v == null ? d : ev(v, f, z); };
      if (l.type === "heatmap") return me._heat(g, l, fs, z, size);
      fs.forEach(function (f) {
        var gm = f.geometry; if (!gm) return;
        if (l.type === "fill" || l.type === "line") {
          var polys = gm.type === "Polygon" ? [gm.coordinates] : gm.type === "MultiPolygon" ? gm.coordinates : null;
          var lines = gm.type === "LineString" ? [gm.coordinates] : gm.type === "MultiLineString" ? gm.coordinates : null;
          g.beginPath();
          (polys || []).forEach(function (rs) { rs.forEach(function (r) { r.forEach(function (c, i) { var p = me._pt(c); if (i) g.lineTo(p[0], p[1]); else g.moveTo(p[0], p[1]); }); g.closePath(); }); });
          (lines || []).forEach(function (r) { r.forEach(function (c, i) { var p = me._pt(c); if (i) g.lineTo(p[0], p[1]); else g.moveTo(p[0], p[1]); }); });
          if (l.type === "fill" && polys) {
            g.globalAlpha = P("fill-opacity", f, 1); g.fillStyle = P("fill-color", f, "#000"); g.fill("evenodd"); g.globalAlpha = 1;
            var oc = P("fill-outline-color", f, null); if (oc) { g.lineWidth = 1; g.strokeStyle = oc; g.setLineDash([]); g.stroke(); }
          } else if (l.type === "line") {
            var w = P("line-width", f, 1), da = P("line-dasharray", f, null);
            g.globalAlpha = P("line-opacity", f, 1); g.lineWidth = w; g.strokeStyle = P("line-color", f, "#000"); g.lineJoin = "round"; g.lineCap = "butt";
            g.setLineDash(da ? da.map(function (d) { return d * w; }) : []); g.stroke(); g.setLineDash([]); g.globalAlpha = 1;
          }
        } else if (gm.type === "Point") {
          var p = me._pt(gm.coordinates);
          if (l.type === "circle") {
            var r = P("circle-radius", f, 5), sw = P("circle-stroke-width", f, 0);
            g.beginPath(); g.arc(p[0], p[1], r, 0, 2 * Math.PI);
            g.globalAlpha = P("circle-opacity", f, 1); g.fillStyle = P("circle-color", f, "#000"); g.fill(); g.globalAlpha = 1;
            if (sw) { g.lineWidth = sw; g.strokeStyle = P("circle-stroke-color", f, "#000"); g.stroke(); }
          } else if (l.type === "symbol") {
            var im = me.images[Ly("icon-image", f, "")], k = Ly("icon-size", f, 1), op = P("icon-opacity", f, 1);
            if (im && op > 0) { g.globalAlpha = op; g.drawImage(im.c, p[0] - im.w * k / 2, p[1] - im.h * k / 2, im.w * k, im.h * k); g.globalAlpha = 1; }
            var tx = Ly("text-field", f, ""); tx = tx == null ? "" : String(tx);
            if (tx) {
              if (Ly("text-transform", f, "") === "uppercase") tx = tx.toUpperCase();
              var fz = Ly("text-size", f, 12), bold = /Bold/.test(JSON.stringify(l.layout["text-font"] || ""));
              g.font = (bold ? "600 " : "") + fz + "px system-ui, -apple-system, Segoe UI, sans-serif"; g.textAlign = "center"; g.textBaseline = "middle";
              var hw = P("text-halo-width", f, 0); if (hw) { g.lineWidth = hw * 2; g.strokeStyle = P("text-halo-color", f, "#fff"); g.strokeText(tx, p[0], p[1]); }
              g.fillStyle = P("text-color", f, "#000"); g.fillText(tx, p[0], p[1]);
            }
          }
        }
      });
    });
  };
  // heatmap: Gaussian kernels summed into a density grid, colored with the layer's heatmap-color ramp
  Map.prototype._heat = function (g, l, fs, z, size) {
    var me = this, S = 2, W = Math.ceil(size.x / S), H = Math.ceil(size.y / S), dens = new Float32Array(W * H);
    var rad = ev(l.paint["heatmap-radius"] == null ? 30 : l.paint["heatmap-radius"], null, z) / S;
    var inten = ev(l.paint["heatmap-intensity"] == null ? 1 : l.paint["heatmap-intensity"], null, z);
    var op = ev(l.paint["heatmap-opacity"] == null ? 1 : l.paint["heatmap-opacity"], null, z);
    var R = Math.ceil(rad), ker = [], sig = rad / 3;
    for (var dy = -R; dy <= R; dy++) for (var dx = -R; dx <= R; dx++) ker.push(Math.exp(-(dx * dx + dy * dy) / (2 * sig * sig)) / (2 * Math.PI * sig * sig) * S * S * 9);
    fs.forEach(function (f) {
      if (!f.geometry || f.geometry.type !== "Point") return;
      var p = me._pt(f.geometry.coordinates), cx = Math.round(p[0] / S), cy = Math.round(p[1] / S);
      if (cx < -R || cy < -R || cx > W + R || cy > H + R) return;
      var w = l.paint["heatmap-weight"] == null ? 1 : ev(l.paint["heatmap-weight"], f, z), k = 0;
      for (var yy = cy - R; yy <= cy + R; yy++) for (var xx = cx - R; xx <= cx + R; xx++, k++) if (xx >= 0 && yy >= 0 && xx < W && yy < H) dens[yy * W + xx] += ker[k] * w;
    });
    var lut = []; for (var i = 0; i <= 255; i++) lut.push(rgba(ev(l.paint["heatmap-color"], null, z, i / 255)));
    var img = g.createImageData(W, H), d = img.data;
    for (var j = 0; j < W * H; j++) {
      var v = Math.min(1, dens[j] * inten); if (v <= 0) continue;
      var c = lut[Math.round(v * 255)]; d[j * 4] = c[0]; d[j * 4 + 1] = c[1]; d[j * 4 + 2] = c[2]; d[j * 4 + 3] = Math.round(c[3] * 255 * op);
    }
    var t = document.createElement("canvas"); t.width = W; t.height = H; t.getContext("2d").putImageData(img, 0, 0);
    g.imageSmoothingEnabled = true; g.drawImage(t, 0, 0, W * S, H * S);
  };

  // ── pointer events on layers (mouseenter / mouseleave / click), topmost layer first ───────────────────────────
  function inRing(p, r, me) { var c = false; for (var i = 0, j = r.length - 1; i < r.length; j = i++) { var a = me._pt(r[i]), b = me._pt(r[j]); if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; }
  Map.prototype._hit = function (id, p) {
    var l = this.byId[id], z = this.getZoom(), me = this; if (!l) return null;
    var fs = this._feats(l, z);
    for (var i = fs.length - 1; i >= 0; i--) {
      var f = fs[i], gm = f.geometry; if (!gm) continue;
      if (gm.type === "Point") {
        var q = this._pt(gm.coordinates), r = 8;
        if (l.type === "circle") r = ev(l.paint["circle-radius"] == null ? 5 : l.paint["circle-radius"], f, z) + 2;
        if (l.type === "symbol") { var im = this.images[ev(l.layout["icon-image"], f, z)], k = ev(l.layout["icon-size"] == null ? 1 : l.layout["icon-size"], f, z); r = im ? Math.max(im.w, im.h) * k / 2 + 2 : 8; }
        if (Math.hypot(q[0] - p[0], q[1] - p[1]) <= r) return f;
      } else if (l.type === "fill") {
        var polys = gm.type === "Polygon" ? [gm.coordinates] : gm.type === "MultiPolygon" ? gm.coordinates : [];
        if (polys.some(function (rs) { return inRing(p, rs[0], me); })) return f;
      }
    }
    return null;
  };
  Map.prototype._ev = function (e, f) {
    var c = f.geometry.type === "Point" ? f.geometry.coordinates : [e.latlng.lng, e.latlng.lat];
    var ctx = { features: [f], lngLat: { lng: e.latlng.lng, lat: e.latlng.lat }, point: { x: e.containerPoint.x, y: e.containerPoint.y }, originalEvent: e.originalEvent, defaultPrevented: false };
    ctx.preventDefault = function () { ctx.defaultPrevented = true; e._mlPrevented = true; };
    ctx.features[0] = { type: "Feature", geometry: { type: f.geometry.type, coordinates: c && f.geometry.type === "Point" ? c : f.geometry.coordinates }, properties: f.properties || {} };
    return ctx;
  };
  Map.prototype._hover = function (e) {
    var me = this, ids = {};
    this.lh.forEach(function (h) { if (h.t === "mouseenter" || h.t === "mouseleave") ids[h.id] = 1; });
    this._in = this._in || {};
    Object.keys(ids).forEach(function (id) {
      var f = e ? me._hit(id, [e.containerPoint.x, e.containerPoint.y]) : null, was = me._in[id];
      if (f && (!was || was !== f)) { me._in[id] = f; me.lh.forEach(function (h) { if (h.id === id && h.t === "mouseenter") h.fn(me._ev(e, f)); }); }
      else if (!f && was) { me._in[id] = null; me.lh.forEach(function (h) { if (h.id === id && h.t === "mouseleave") h.fn({}); }); }
    });
  };
  Map.prototype._click = function (e) {
    var me = this, p = [e.containerPoint.x, e.containerPoint.y], order = this.layers.slice().reverse();
    order.forEach(function (l) {
      me.lh.forEach(function (h) { if (h.t === "click" && h.id === l.id) { var f = me._hit(l.id, p); if (f) h.fn(me._ev(e, f)); } });
    });
    var ctx = { lngLat: { lng: e.latlng.lng, lat: e.latlng.lat }, point: { x: p[0], y: p[1] }, defaultPrevented: !!e._mlPrevented, preventDefault: function () {} };
    this._fire("click", ctx);
  };

  window.maplibregl = { Map: Map, Popup: Popup, LngLatBounds: LngLatBounds, NavigationControl: NavigationControl, ScaleControl: ScaleControl, fallback: "leaflet" };
})();
