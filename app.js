/* Tiny Heathrow (LHR / EGLL)
 * Pure HTML5 2D Canvas 2.5D Oblique Diorama + Dummy Heathrow Traffic Simulator
 * Designed with a clean TrafficProvider boundary for future live ADS-B integration.
 */
(() => {
  "use strict";

  const D = window.HEATHROW_DATA;
  if (!D) {
    console.error("HEATHROW_DATA missing");
    return;
  }

  // ---------- CONSTANTS & PROJECTION ----------
  const TILT = 0.70;
  const Z_SCALE = 0.78;
  const RADIUS = D.meta.radius || 4400;
  const HOME_CAM = { cx: -320, cy: 40, zoom: 0.128, rot: -0.16 };

  const canvas = document.getElementById("c");
  const ctx = canvas.getContext("2d");
  const cardCanvas = document.getElementById("cPlane");
  const cardCtx = cardCanvas.getContext("2d");

  let W = 1280;
  let H = 800;
  let DPR = Math.min(window.devicePixelRatio || 1, 2);

  // ---------- APP STATE ----------
  const state = {
    lightMode: "day", // "auto" | "day" | "night" (default day for immediate clarity, auto/night selectable)
    nightFactor: 0,
    targetNightFactor: 0,
    cloudMode: "edge", // "weather" | "edge" | "off"
    showCallsigns: true,
    showTrails: false,
    tvMode: false,
    tvTimer: 0,
    selectedId: null,
    followSelected: false,
    soundOn: false,
    activeView: "home",
    flightsTab: "arr",
    boardTab: "arr",
    flightFilter: "",
    weather: {
      tempC: 11,
      desc: "Partly cloudy",
      windDir: 250,
      windKt: 13,
      cloudCover: 45,
    },
  };

  // Camera with smooth damping
  const cam = {
    cx: HOME_CAM.cx,
    cy: HOME_CAM.cy,
    zoom: HOME_CAM.zoom,
    rot: HOME_CAM.rot,
    tx: HOME_CAM.cx,
    ty: HOME_CAM.cy,
    tz: HOME_CAM.zoom,
    tr: HOME_CAM.rot,
  };

  // ---------- COLOR & MATH HELPERS ----------
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const deg2rad = (d) => (d * Math.PI) / 180;
  const rad2deg = (r) => (r * 180) / Math.PI;
  const normDeg = (d) => ((d % 360) + 360) % 360;

  function lerpAngleDeg(a, b, t) {
    let d = ((b - a + 540) % 360) - 180;
    return normDeg(a + d * t);
  }

  function hexToRgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function mixHex(c1, c2, t) {
    if (t <= 0.001) return c1;
    if (t >= 0.999) return c2;
    const [r1, g1, b1] = hexToRgb(c1);
    const [r2, g2, b2] = hexToRgb(c2);
    const r = Math.round(lerp(r1, r2, t));
    const g = Math.round(lerp(g1, g2, t));
    const b = Math.round(lerp(b1, b2, t));
    return `rgb(${r},${g},${b})`;
  }

  function worldToScreen(wx, wy, wz = 0) {
    const dx = wx - cam.cx;
    const dy = wy - cam.cy;
    const cr = Math.cos(cam.rot);
    const sr = Math.sin(cam.rot);
    const rx = dx * cr - dy * sr;
    const ry = dx * sr + dy * cr;
    return [
      W * 0.5 + rx * cam.zoom,
      H * 0.5 - (ry * TILT + wz * Z_SCALE) * cam.zoom,
      ry, // rotated north-depth for sorting
    ];
  }

  function screenToWorld(sx, sy) {
    const rx = (sx - W * 0.5) / cam.zoom;
    const ry = -(sy - H * 0.5) / (cam.zoom * TILT);
    const cr = Math.cos(cam.rot);
    const sr = Math.sin(cam.rot);
    return [cam.cx + rx * cr + ry * sr, cam.cy - rx * sr + ry * cr];
  }

  // ---------- PREPROCESS MAP GEOMETRY ----------
  for (const b of D.buildings) {
    if (b.cat === "tank") {
      b.minX = b.cx - b.r;
      b.maxX = b.cx + b.r;
      b.minY = b.cy - b.r;
      b.maxY = b.cy + b.r;
    } else {
      let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
      for (const p of b.pts) {
        if (p[0] < x0) x0 = p[0];
        if (p[0] > x1) x1 = p[0];
        if (p[1] < y0) y0 = p[1];
        if (p[1] > y1) y1 = p[1];
      }
      b.minX = x0;
      b.maxX = x1;
      b.minY = y0;
      b.maxY = y1;
      b.area = (x1 - x0) * (y1 - y0);
    }
  }

  for (const l of D.land) {
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    for (const p of l.pts) {
      if (p[0] < x0) x0 = p[0];
      if (p[0] > x1) x1 = p[0];
      if (p[1] < y0) y0 = p[1];
      if (p[1] > y1) y1 = p[1];
    }
    l.minX = x0; l.maxX = x1; l.minY = y0; l.maxY = y1;
    // Deterministic shade variation per parcel
    l.v = Math.abs(Math.sin(x0 * 0.017 + y0 * 0.031));
  }

  let sortedBuildings = D.buildings.slice();
  let lastSortRot = 999;

  function ensureBuildingSort() {
    if (Math.abs(cam.rot - lastSortRot) < 0.005) return;
    lastSortRot = cam.rot;
    const sr = Math.sin(cam.rot);
    const cr = Math.cos(cam.rot);
    sortedBuildings.sort((a, b) => {
      const ya = a.cx * sr + a.cy * cr;
      const yb = b.cx * sr + b.cy * cr;
      return yb - ya; // back (north/far) to front (south/near)
    });
  }

  // ---------- SPRITE ASSETS & LIVERY TINTING ----------
  const spriteStore = {
    ready: false,
    meta: null,
    sheets: {},
    tintedFrameCache: new Map(),
  };

  function loadImg(src) {
    return new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = rej;
      img.src = src;
    });
  }

  function splitMaskChannels(maskImg) {
    const w = maskImg.width;
    const h = maskImg.height;
    const tmp = document.createElement("canvas");
    tmp.width = w;
    tmp.height = h;
    const tctx = tmp.getContext("2d");
    tctx.drawImage(maskImg, 0, 0);
    const id = tctx.getImageData(0, 0, w, h);
    const d = id.data;

    const c1 = document.createElement("canvas");
    c1.width = w; c1.height = h;
    const ctx1 = c1.getContext("2d");
    const id1 = ctx1.createImageData(w, h);

    const c2 = document.createElement("canvas");
    c2.width = w; c2.height = h;
    const ctx2 = c2.getContext("2d");
    const id2 = ctx2.createImageData(w, h);

    for (let i = 0; i < d.length; i += 4) {
      const a = d[i + 3];
      if (!a) continue;
      if (d[i] > 110) {
        id1.data[i] = 255;
        id1.data[i + 1] = 255;
        id1.data[i + 2] = 255;
        id1.data[i + 3] = Math.min(255, Math.round((d[i] * a) / 255));
      }
      if (d[i + 1] > 110) {
        id2.data[i] = 255;
        id2.data[i + 1] = 255;
        id2.data[i + 2] = 255;
        id2.data[i + 3] = Math.min(255, Math.round((d[i + 1] * a) / 255));
      }
    }
    ctx1.putImageData(id1, 0, 0);
    ctx2.putImageData(id2, 0, 0);
    return { primaryMask: c1, secondaryMask: c2 };
  }

  async function initSprites() {
    try {
      const resp = await fetch("planes/index.json");
      const meta = await resp.json();
      spriteStore.meta = meta;
      const fams = Object.keys(meta.families);
      await Promise.all(
        fams.map(async (fam) => {
          const [col, msk, shd, card, cardMsk] = await Promise.all([
            loadImg(`planes/${fam}.webp`),
            loadImg(`planes/${fam}-mask.png`),
            loadImg(`planes/${fam}-shadow.webp`),
            loadImg(`planes/${fam}-card.webp`),
            loadImg(`planes/${fam}-card-mask.png`),
          ]);
          const sheetMasks = splitMaskChannels(msk);
          const cardMasks = splitMaskChannels(cardMsk);
          spriteStore.sheets[fam] = {
            col,
            shd,
            card,
            ...sheetMasks,
            cardPrimary: cardMasks.primaryMask,
            cardSecondary: cardMasks.secondaryMask,
          };
        })
      );
      spriteStore.ready = true;
    } catch (err) {
      console.warn("Sprite load warning:", err);
    }
  }

  const scratchMaskCanvas = document.createElement("canvas");
  const scratchMaskCtx = scratchMaskCanvas.getContext("2d");

  function tintMaskInto(targetCtx, maskCanvas, sx, sy, sw, sh, dx, dy, dw, dh, color) {
    if (scratchMaskCanvas.width !== sw || scratchMaskCanvas.height !== sh) {
      scratchMaskCanvas.width = sw;
      scratchMaskCanvas.height = sh;
    } else {
      scratchMaskCtx.clearRect(0, 0, sw, sh);
    }
    scratchMaskCtx.globalCompositeOperation = "source-over";
    scratchMaskCtx.drawImage(maskCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
    scratchMaskCtx.globalCompositeOperation = "source-in";
    scratchMaskCtx.fillStyle = color;
    scratchMaskCtx.fillRect(0, 0, sw, sh);
    scratchMaskCtx.globalCompositeOperation = "source-over";

    targetCtx.save();
    targetCtx.globalCompositeOperation = "multiply";
    targetCtx.globalAlpha = 0.88;
    targetCtx.drawImage(scratchMaskCanvas, 0, 0, sw, sh, dx, dy, dw, dh);
    targetCtx.restore();
  }

  function getTintedFrame(fam, liveryKey, primary, secondary, frameIdx) {
    const key = `${fam}|${liveryKey}|${frameIdx}`;
    const cached = spriteStore.tintedFrameCache.get(key);
    if (cached) return cached;

    const info = spriteStore.meta.families[fam];
    const sh = spriteStore.sheets[fam];
    if (!info || !sh) return null;

    const cw = info.cw;
    const ch = info.ch;
    const gx = (frameIdx % spriteStore.meta.cols) * cw;
    const gy = Math.floor(frameIdx / spriteStore.meta.cols) * ch;

    const c = document.createElement("canvas");
    c.width = cw;
    c.height = ch;
    const g = c.getContext("2d");
    g.drawImage(sh.col, gx, gy, cw, ch, 0, 0, cw, ch);
    tintMaskInto(g, sh.primaryMask, gx, gy, cw, ch, 0, 0, cw, ch, primary);
    tintMaskInto(g, sh.secondaryMask, gx, gy, cw, ch, 0, 0, cw, ch, secondary);

    if (spriteStore.tintedFrameCache.size > 480) {
      const firstKey = spriteStore.tintedFrameCache.keys().next().value;
      spriteStore.tintedFrameCache.delete(firstKey);
    }
    spriteStore.tintedFrameCache.set(key, c);
    return c;
  }

  const cardTintedCache = new Map();
  function getTintedCard(fam, liveryKey, primary, secondary) {
    const key = `${fam}|${liveryKey}`;
    if (cardTintedCache.has(key)) return cardTintedCache.get(key);
    const sh = spriteStore.sheets[fam];
    if (!sh) return null;
    const w = sh.card.width;
    const h = sh.card.height;
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const g = c.getContext("2d");
    g.drawImage(sh.card, 0, 0);
    tintMaskInto(g, sh.cardPrimary, 0, 0, w, h, 0, 0, w, h, primary);
    tintMaskInto(g, sh.cardSecondary, 0, 0, w, h, 0, 0, w, h, secondary);
    cardTintedCache.set(key, c);
    return c;
  }

  // ---------- AIRLINES & FLEET CATALOG ----------
  const AIRLINES = {
    BAW: { name: "British Airways", iata: "BA", p: "#1e3a8a", s: "#dc2626", bar: "#1d4ed8", terms: ["T5A", "T5B", "T5C", "T3"] },
    SHT: { name: "British Airways Shuttle", iata: "BA", p: "#1e3a8a", s: "#dc2626", bar: "#1d4ed8", terms: ["T5A"] },
    VIR: { name: "Virgin Atlantic", iata: "VS", p: "#be123c", s: "#9f1239", bar: "#e11d48", terms: ["T3"] },
    AAL: { name: "American Airlines", iata: "AA", p: "#2563eb", s: "#dc2626", bar: "#3b82f6", terms: ["T3"] },
    UAL: { name: "United Airlines", iata: "UA", p: "#1d4ed8", s: "#334155", bar: "#2563eb", terms: ["T2"] },
    DAL: { name: "Delta Air Lines", iata: "DL", p: "#1e3a8a", s: "#b91c1c", bar: "#1d4ed8", terms: ["T3"] },
    UAE: { name: "Emirates", iata: "EK", p: "#b91c1c", s: "#ca8a04", bar: "#dc2626", terms: ["T3"] },
    QFA: { name: "Qantas", iata: "QF", p: "#dc2626", s: "#991b1b", bar: "#ef4444", terms: ["T3"] },
    SIA: { name: "Singapore Airlines", iata: "SQ", p: "#1e293b", s: "#d97706", bar: "#d97706", terms: ["T2"] },
    QTR: { name: "Qatar Airways", iata: "QR", p: "#6b1d3d", s: "#7f1d45", bar: "#831843", terms: ["T4"] },
    ETD: { name: "Etihad Airways", iata: "EY", p: "#a16207", s: "#78350f", bar: "#b45309", terms: ["T4"] },
    DLH: { name: "Lufthansa", iata: "LH", p: "#0f172a", s: "#f59e0b", bar: "#1e293b", terms: ["T2"] },
    AFR: { name: "Air France", iata: "AF", p: "#1e3a8a", s: "#dc2626", bar: "#1d4ed8", terms: ["T4"] },
    KLM: { name: "KLM", iata: "KL", p: "#0284c7", s: "#0369a1", bar: "#0ea5e9", terms: ["T4"] },
    EIN: { name: "Aer Lingus", iata: "EI", p: "#047857", s: "#065f46", bar: "#10b981", terms: ["T2"] },
    CPA: { name: "Cathay Pacific", iata: "CX", p: "#065f46", s: "#047857", bar: "#059669", terms: ["T3"] },
    IBE: { name: "Iberia", iata: "IB", p: "#dc2626", s: "#eab308", bar: "#ef4444", terms: ["T5A"] },
    ACA: { name: "Air Canada", iata: "AC", p: "#111827", s: "#dc2626", bar: "#ef4444", terms: ["T2"] },
    JAL: { name: "Japan Airlines", iata: "JL", p: "#b91c1c", s: "#475569", bar: "#dc2626", terms: ["T3"] },
    ANA: { name: "All Nippon Airways", iata: "NH", p: "#1d4ed8", s: "#0284c7", bar: "#2563eb", terms: ["T2"] },
    THY: { name: "Turkish Airlines", iata: "TK", p: "#dc2626", s: "#334155", bar: "#ef4444", terms: ["T2"] },
    SWR: { name: "SWISS", iata: "LX", p: "#dc2626", s: "#991b1b", bar: "#ef4444", terms: ["T2"] },
    FIN: { name: "Finnair", iata: "AY", p: "#1e3a8a", s: "#334155", bar: "#2563eb", terms: ["T3"] },
    SAS: { name: "SAS", iata: "SK", p: "#1d4ed8", s: "#334155", bar: "#2563eb", terms: ["T2"] },
    DHL: { name: "DHL Air UK", iata: "D0", p: "#eab308", s: "#dc2626", bar: "#f59e0b", terms: ["Cargo"] },
  };

  const TYPE_TO_FAM = {
    A388: "q", B748: "q",
    B77W: "w", B772: "w", B789: "w", B78X: "w", A35K: "w", A359: "w", A339: "w", A333: "w",
    A320: "n", A20N: "n", A321: "n", A21N: "n", A319: "n", B738: "n", B38M: "n", B763: "w",
    E190: "r", A223: "r", CRJ9: "r",
    AT76: "t", DH8D: "t",
    GLF6: "b", CL60: "b",
    AW139: "h",
  };

  const ROUTES = [
    ["BAW117", "BA117", "BAW", "B77W", "G-STBA", 11, "JFK", "New York"],
    ["BAW11", "BA11", "BAW", "A388", "G-XLEA", 12, "SIN", "Singapore"],
    ["BAW269", "BA269", "BAW", "A388", "G-XLEF", 10, "LAX", "Los Angeles"],
    ["BAW283", "BA283", "BAW", "B789", "G-ZBKA", 9, "BOS", "Boston"],
    ["BAW175", "BA175", "BAW", "B77W", "G-STBH", 8, "JFK", "New York"],
    ["BAW457", "BA457", "BAW", "A321", "G-NEOW", 5, "MAD", "Madrid"],
    ["BAW306", "BA306", "BAW", "A320", "G-EUUB", 14, "CDG", "Paris"],
    ["BAW904", "BA904", "BAW", "A20N", "G-TTNA", 6, "FRA", "Frankfurt"],
    ["BAW752", "BA752", "BAW", "A319", "G-EUPJ", 18, "BSL", "Basel"],
    ["BAW560", "BA560", "BAW", "A21N", "G-NEOR", 4, "FCO", "Rome"],
    ["SHT9C", "BA1445", "SHT", "A320", "G-EUYX", 11, "EDI", "Edinburgh"],
    ["SHT8L", "BA1482", "SHT", "A20N", "G-TTNC", 5, "GLA", "Glasgow"],
    ["SHT2J", "BA1394", "SHT", "A319", "G-DBCD", 16, "MAN", "Manchester"],
    ["SHT12B", "BA1312", "SHT", "A320", "G-EUYO", 10, "ABZ", "Aberdeen"],
    ["VIR3N", "VS3", "VIR", "A35K", "G-VLUX", 5, "JFK", "New York"],
    ["VIR7", "VS7", "VIR", "B789", "G-VDIA", 9, "LAX", "Los Angeles"],
    ["VIR45", "VS45", "VIR", "A339", "G-VJAZ", 2, "JFK", "New York"],
    ["VIR103", "VS103", "VIR", "B789", "G-VWHO", 8, "ATL", "Atlanta"],
    ["VIR250", "VS250", "VIR", "A35K", "G-VPRD", 4, "PVG", "Shanghai"],
    ["UAE1", "EK1", "UAE", "A388", "A6-EEU", 9, "DXB", "Dubai"],
    ["UAE3", "EK3", "UAE", "A388", "A6-EVQ", 4, "DXB", "Dubai"],
    ["UAE29", "EK29", "UAE", "B77W", "A6-EPV", 7, "DXB", "Dubai"],
    ["QFA1", "QF1", "QFA", "A388", "VH-OQA", 15, "SYD", "Sydney"],
    ["QFA9", "QF9", "QFA", "B789", "VH-ZNE", 6, "PER", "Perth"],
    ["SIA322", "SQ322", "SIA", "A388", "9V-SKU", 7, "SIN", "Singapore"],
    ["SIA308", "SQ308", "SIA", "B77W", "9V-SWZ", 8, "SIN", "Singapore"],
    ["QTR7", "QR7", "QTR", "A388", "A7-APB", 10, "DOH", "Doha"],
    ["QTR3", "QR3", "QTR", "B77W", "A7-BEB", 7, "DOH", "Doha"],
    ["QTR15", "QR15", "QTR", "A35K", "A7-ANE", 5, "DOH", "Doha"],
    ["ETD11", "EY11", "ETD", "A388", "A6-APA", 9, "AUH", "Abu Dhabi"],
    ["AAL101", "AA101", "AAL", "B77W", "N721AN", 10, "JFK", "New York"],
    ["AAL51", "AA51", "AAL", "B772", "N791AN", 18, "DFW", "Dallas"],
    ["AAL109", "AA109", "AAL", "B789", "N834AA", 5, "BOS", "Boston"],
    ["UAL901", "UA901", "UAL", "B772", "N78005", 17, "SFO", "San Francisco"],
    ["UAL14", "UA14", "UAL", "B763", "N665UA", 19, "EWR", "Newark"],
    ["UAL930", "UA930", "UAL", "B789", "N29978", 6, "ORD", "Chicago"],
    ["DAL1", "DL1", "DAL", "B763", "N841MH", 17, "JFK", "New York"],
    ["DAL30", "DL30", "DAL", "A339", "N412DX", 3, "ATL", "Atlanta"],
    ["DLH902", "LH902", "DLH", "A21N", "D-AIEA", 5, "FRA", "Frankfurt"],
    ["DLH924", "LH924", "DLH", "A320", "D-AIUV", 8, "MUC", "Munich"],
    ["AFR1680", "AF1680", "AFR", "A223", "F-HZUA", 3, "CDG", "Paris"],
    ["AFR1380", "AF1380", "AFR", "A320", "F-GKXS", 12, "CDG", "Paris"],
    ["KLM1009", "KL1009", "KLM", "B738", "PH-BXA", 14, "AMS", "Amsterdam"],
    ["KLM1019", "KL1019", "KLM", "E190", "PH-EZB", 12, "AMS", "Amsterdam"],
    ["EIN154", "EI154", "EIN", "A21N", "EI-LRA", 4, "DUB", "Dublin"],
    ["EIN162", "EI162", "EIN", "A320", "EI-DVG", 13, "DUB", "Dublin"],
    ["CPA251", "CX251", "CPA", "B77W", "B-KQH", 10, "HKG", "Hong Kong"],
    ["CPA257", "CX257", "CPA", "A359", "B-LRQ", 6, "HKG", "Hong Kong"],
    ["IBE3166", "IB3166", "IBE", "A359", "EC-MYX", 5, "MAD", "Madrid"],
    ["ACA854", "AC854", "ACA", "B789", "C-FVLQ", 7, "YYZ", "Toronto"],
    ["ACA856", "AC856", "ACA", "B77W", "C-FIVW", 9, "YVR", "Vancouver"],
    ["JAL43", "JL43", "JAL", "B77W", "JA738J", 12, "HND", "Tokyo"],
    ["ANA211", "NH211", "ANA", "B77W", "JA795A", 6, "HND", "Tokyo"],
    ["THY1979", "TK1979", "THY", "B77W", "TC-LJC", 8, "IST", "Istanbul"],
    ["SWR318", "LX318", "SWR", "A223", "HB-JCA", 6, "ZRH", "Zurich"],
    ["FIN1331", "AY1331", "FIN", "A359", "OH-LWI", 7, "HEL", "Helsinki"],
    ["SAS525", "SK525", "SAS", "A20N", "SE-ROF", 5, "ARN", "Stockholm"],
    ["DHK982", "D0982", "DHL", "B763", "G-DHLE", 14, "LEJ", "Leipzig"],
    ["BAW215", "BA215", "BAW", "B77W", "G-STBP", 7, "BOS", "Boston"],
    ["BAW053", "BA53", "BAW", "A35K", "G-XWBA", 5, "SEA", "Seattle"],
    ["BAW075", "BA75", "BAW", "B789", "G-ZBKO", 7, "LOS", "Lagos"],
    ["BAW193", "BA193", "BAW", "B789", "G-ZBKM", 8, "DFW", "Dallas"],
  ];

  // ---------- TAXI GRAPH BFS PATHFINDING ----------
  const TG = D.taxiGraph;
  function findTaxiPath(startNode, goalNode) {
    if (startNode == null || goalNode == null) return [];
    if (startNode === goalNode) return [TG.pts[startNode]];
    const n = TG.pts.length;
    const prev = new Int32Array(n).fill(-1);
    const vis = new Uint8Array(n);
    const q = new Int32Array(n);
    let head = 0, tail = 0;
    q[tail++] = startNode;
    vis[startNode] = 1;

    while (head < tail) {
      const u = q[head++];
      if (u === goalNode) break;
      const nbrs = TG.adj[u];
      for (let i = 0; i < nbrs.length; i++) {
        const v = nbrs[i];
        if (!vis[v]) {
          vis[v] = 1;
          prev[v] = u;
          q[tail++] = v;
        }
      }
    }
    if (!vis[goalNode]) return [];
    const path = [];
    let cur = goalNode;
    while (cur !== -1) {
      path.push(TG.pts[cur]);
      cur = prev[cur];
    }
    path.reverse();
    return path;
  }

  // ---------- TRAFFIC PROVIDER (DUMMY HEATHROW SIMULATOR) ----------
  const RUNWAY_MODES = {
    w1: { arr: "09R/27L", arrDir: "east", arrEnd: "27L", dep: "09L/27R", depDir: "east", depEnd: "27R", label: "↓ 27L ↑ 27R" },
    w2: { arr: "09L/27R", arrDir: "east", arrEnd: "27R", dep: "09R/27L", depDir: "east", depEnd: "27L", label: "↓ 27R ↑ 27L" },
    e1: { arr: "09L/27R", arrDir: "west", arrEnd: "09L", dep: "09R/27L", depDir: "west", depEnd: "09R", label: "↓ 09L ↑ 09R" },
  };

  function getRunwayByName(name) {
    return D.runways.find((r) => r.name === name) || D.runways[0];
  }

  function runwayGeom(name, dirSide) {
    const rw = getRunwayByName(name);
    // dirSide: "east" means landing/taking off from East threshold toward West (27s)
    // "west" means from West threshold toward East (09s)
    const start = dirSide === "east" ? rw.east : rw.west;
    const end = dirSide === "east" ? rw.west : rw.east;
    const dx = end[0] - start[0];
    const dy = end[1] - start[1];
    const len = Math.hypot(dx, dy);
    const ux = dx / len;
    const uy = dy / len;
    const hdg = normDeg(rad2deg(Math.atan2(ux, uy)));
    const disp = dirSide === "east" ? rw.dispEast : rw.dispWest;
    return { rw, start, end, ux, uy, len, hdg, disp };
  }

  class SimTrafficProvider {
    constructor() {
      this.mode = "w1";
      this.planes = [];
      this.vehicles = [];
      this.occupiedStands = new Set();
      this.nextId = 1;
      this.routeCursor = 0;
      this.initTraffic();
    }

    getRunwayConfig() {
      return RUNWAY_MODES[this.mode];
    }

    setRunwayMode(mode) {
      if (!RUNWAY_MODES[mode] || mode === this.mode) return;
      this.mode = mode;
      // Realign airborne arrivals & runway departures smoothly to new runway config
      const cfg = this.getRunwayConfig();
      let arrIdx = 0;
      for (const p of this.planes) {
        if (p.phase === "approaching") {
          const g = runwayGeom(cfg.arr, cfg.arrDir);
          const distOut = 1800 + arrIdx * 1750;
          arrIdx++;
          p.x = g.start[0] - g.ux * distOut;
          p.y = g.start[1] - g.uy * distOut;
          p.hdg = g.hdg;
          p.rwyName = cfg.arr;
          p.rwyEnd = cfg.arrEnd;
          p.altFt = Math.round(distOut * 0.175);
        } else if (p.phase === "taxi_out" && p.waypoints.length) {
          const rNodes = TG.rwyNodes[cfg.dep];
          const holdNode = cfg.depDir === "east" ? rNodes.eastHold : rNodes.westHold;
          const near = this.findNearestNode(p.x, p.y);
          p.waypoints = findTaxiPath(near, holdNode);
          p.wpIdx = 0;
          p.rwyName = cfg.dep;
          p.rwyEnd = cfg.depEnd;
        }
      }
    }

    findNearestNode(x, y) {
      let best = 0;
      let bd = 1e9;
      for (let i = 0; i < TG.pts.length; i++) {
        const d = Math.hypot(TG.pts[i][0] - x, TG.pts[i][1] - y);
        if (d < bd) {
          bd = d;
          best = i;
        }
      }
      return best;
    }

    pickStand(airlineIcao, preferFree = true) {
      const al = AIRLINES[airlineIcao] || AIRLINES.BAW;
      const pool = D.stands.filter((s) => al.terms.includes(s.term) && (!preferFree || !this.occupiedStands.has(s.ref)));
      if (pool.length) return pool[Math.floor(Math.random() * pool.length)];
      const anyFree = D.stands.filter((s) => !preferFree || !this.occupiedStands.has(s.ref));
      return anyFree.length ? anyFree[Math.floor(Math.random() * anyFree.length)] : D.stands[0];
    }

    nextRouteTuple() {
      const r = ROUTES[this.routeCursor % ROUTES.length];
      this.routeCursor++;
      return r;
    }

    makeEntity(isArr, phase, stand) {
      const [cs, flt, alCode, acType, reg, age, cityCode, cityName] = this.nextRouteTuple();
      const al = AIRLINES[alCode] || AIRLINES.BAW;
      const fam = TYPE_TO_FAM[acType] || "n";
      const usedStand = stand || this.pickStand(alCode, true);
      if (usedStand) this.occupiedStands.add(usedStand.ref);

      const sq = String(2100 + ((this.nextId * 137) % 5500)).padStart(4, "0");
      return {
        id: `sim_${this.nextId++}`,
        isVehicle: false,
        callsign: cs,
        flightNo: flt,
        airlineCode: alCode,
        airlineName: al.name,
        primary: al.p,
        secondary: al.s,
        barColor: al.bar,
        type: acType,
        fam,
        reg,
        age: `${age} yr`,
        owner: al.name,
        squawk: sq,
        dir: isArr ? "arr" : "dep",
        origCode: isArr ? cityCode : "LHR",
        origCity: isArr ? cityName : "London",
        destCode: isArr ? "LHR" : cityCode,
        destCity: isArr ? "London" : cityName,
        phase,
        stand: usedStand,
        x: usedStand ? usedStand.x : 0,
        y: usedStand ? usedStand.y : 0,
        hdg: usedStand ? usedStand.hdg : 270,
        altFt: 0,
        gsKt: 0,
        vrateFpm: 0,
        waypoints: [],
        wpIdx: 0,
        timer: 20 + Math.random() * 55,
        rwyName: isArr ? this.getRunwayConfig().arr : this.getRunwayConfig().dep,
        rwyEnd: isArr ? this.getRunwayConfig().arrEnd : this.getRunwayConfig().depEnd,
        trail: [],
        rollDeg: 0,
      };
    }

    initTraffic() {
      const cfg = this.getRunwayConfig();
      const gArr = runwayGeom(cfg.arr, cfg.arrDir);
      const gDep = runwayGeom(cfg.dep, cfg.depDir);

      // 1. Five arrivals staggered along final approach glideslope
      for (let i = 0; i < 5; i++) {
        const p = this.makeEntity(true, "approaching");
        const distOut = 1200 + i * 1700;
        p.x = gArr.start[0] - gArr.ux * distOut;
        p.y = gArr.start[1] - gArr.uy * distOut;
        p.hdg = gArr.hdg;
        p.altFt = Math.round(distOut * 0.175);
        p.gsKt = Math.round(138 + i * 7);
        p.vrateFpm = -720;
        this.planes.push(p);
      }

      // 2. Three active departures (1 rolling on runway, 2 climbing out)
      for (let i = 0; i < 3; i++) {
        const p = this.makeEntity(false, "takeoff");
        const along = i === 0 ? 1150 : 3800 + i * 2400;
        p.x = gDep.start[0] + gDep.ux * along;
        p.y = gDep.start[1] + gDep.uy * along;
        p.hdg = gDep.hdg;
        if (i === 0) {
          p.rollDist = along;
          p.gsKt = 118;
          p.altFt = 0;
          p.vrateFpm = 0;
          if (p.stand) {
            this.occupiedStands.delete(p.stand.ref);
            p.stand = null;
          }
        } else {
          p.rollDist = along;
          p.gsKt = 185 + i * 22;
          p.altFt = Math.round((along - 2400) * 0.34);
          p.vrateFpm = 2250;
          if (p.stand) {
            this.occupiedStands.delete(p.stand.ref);
            p.stand = null;
          }
        }
        this.planes.push(p);
      }

      // 3. Four arrivals currently taxiing in to stands
      const arrExits = TG.rwyNodes[cfg.arr][cfg.arrDir === "east" ? "westExits" : "eastExits"];
      for (let i = 0; i < 4; i++) {
        const p = this.makeEntity(true, "taxi_in");
        const exitNode = arrExits[i % arrExits.length] ?? TG.rwyNodes[cfg.arr].westHold;
        const path = findTaxiPath(exitNode, p.stand.node);
        if (path.length >= 2) {
          const idx = Math.min(path.length - 2, Math.floor(path.length * (0.18 + i * 0.18)));
          p.waypoints = path;
          p.wpIdx = idx + 1;
          p.x = path[idx][0];
          p.y = path[idx][1];
          p.hdg = normDeg(rad2deg(Math.atan2(path[idx + 1][0] - p.x, path[idx + 1][1] - p.y)));
          p.gsKt = 17;
        }
        this.planes.push(p);
      }

      // 4. Three departures currently taxiing out to departure holding point
      const depHold = TG.rwyNodes[cfg.dep][cfg.depDir === "east" ? "eastHold" : "westHold"];
      for (let i = 0; i < 3; i++) {
        const p = this.makeEntity(false, "taxi_out");
        const path = findTaxiPath(p.stand.node, depHold);
        if (path.length >= 2) {
          const idx = Math.min(path.length - 2, Math.floor(path.length * (0.25 + i * 0.25)));
          p.waypoints = path;
          p.wpIdx = idx + 1;
          p.x = path[idx][0];
          p.y = path[idx][1];
          p.hdg = normDeg(rad2deg(Math.atan2(path[idx + 1][0] - p.x, path[idx + 1][1] - p.y)));
          p.gsKt = 16;
          this.occupiedStands.delete(p.stand.ref);
        }
        this.planes.push(p);
      }

      // 5. ~40 parked aircraft across Terminals 2, 3, 4, 5A/B/C & Cargo
      for (let i = 0; i < 40; i++) {
        const isArr = i % 2 === 0;
        const p = this.makeEntity(isArr, "parked");
        p.timer = 14 + i * 3.5 + Math.random() * 12;
        p.gsKt = 0;
        p.altFt = 0;
        this.planes.push(p);
      }

      // 6. Six transponding ground ops vehicles patrolling apron & perimeter taxiways
      for (let i = 0; i < 6; i++) {
        const stA = D.stands[(i * 19) % D.stands.length];
        const stB = D.stands[(i * 19 + 41) % D.stands.length];
        const path = findTaxiPath(stA.node, stB.node);
        if (path.length >= 2) {
          this.vehicles.push({
            id: `veh_${i + 1}`,
            isVehicle: true,
            callsign: `OP${i + 1}LHR`,
            flightNo: `OPS ${i + 1}`,
            airlineCode: "OPS",
            airlineName: "Heathrow Airfield Ops",
            primary: "#f59e0b",
            secondary: "#1e293b",
            barColor: "#f59e0b",
            type: "GND",
            fam: "g",
            reg: `LHR-OPS${i + 1}`,
            age: "3 yr",
            owner: "Heathrow Airport Ltd",
            squawk: "0000",
            dir: "gnd",
            origCode: "LHR",
            origCity: "Heathrow",
            destCode: "GND",
            destCity: "Airfield Ops",
            phase: "vehicle",
            stand: null,
            x: path[0][0],
            y: path[0][1],
            hdg: 90,
            altFt: 0,
            gsKt: 12,
            vrateFpm: 0,
            waypoints: path,
            wpIdx: 1,
            forward: true,
            trail: [],
          });
        }
      }
    }

    spawnArrival() {
      const cfg = this.getRunwayConfig();
      const gArr = runwayGeom(cfg.arr, cfg.arrDir);
      const p = this.makeEntity(true, "approaching");
      const distOut = 8800 + Math.random() * 800;
      p.x = gArr.start[0] - gArr.ux * distOut;
      p.y = gArr.start[1] - gArr.uy * distOut;
      p.hdg = gArr.hdg;
      p.altFt = Math.round(distOut * 0.175);
      p.gsKt = 162;
      p.vrateFpm = -740;
      p.rwyName = cfg.arr;
      p.rwyEnd = cfg.arrEnd;
      this.planes.push(p);
    }

    stepPlaneAlongWaypoints(p, dt, speedMps) {
      if (!p.waypoints || p.wpIdx >= p.waypoints.length) return true;
      const tgt = p.waypoints[p.wpIdx];
      const dx = tgt[0] - p.x;
      const dy = tgt[1] - p.y;
      const dist = Math.hypot(dx, dy);
      if (dist < Math.max(6, speedMps * dt * 1.4)) {
        p.wpIdx++;
        if (p.wpIdx >= p.waypoints.length) return true;
      } else {
        const tgtHdg = normDeg(rad2deg(Math.atan2(dx, dy)));
        p.hdg = lerpAngleDeg(p.hdg, tgtHdg, clamp(dt * 3.8, 0, 1));
        p.x += (dx / dist) * speedMps * dt;
        p.y += (dy / dist) * speedMps * dt;
      }
      return false;
    }

    update(dt) {
      const cfg = this.getRunwayConfig();
      const gArr = runwayGeom(cfg.arr, cfg.arrDir);
      const gDep = runwayGeom(cfg.dep, cfg.depDir);
      const arrExits = TG.rwyNodes[cfg.arr][cfg.arrDir === "east" ? "westExits" : "eastExits"];
      const depHold = TG.rwyNodes[cfg.dep][cfg.depDir === "east" ? "eastHold" : "westHold"];

      let activeApproaches = 0;
      let activeDepartingTaxi = 0;
      let activeRollingOrAirDep = 0;

      for (const p of this.planes) {
        if (p.phase === "approaching") activeApproaches++;
        if (p.phase === "taxi_out" || p.phase === "pushback") activeDepartingTaxi++;
        if (p.phase === "takeoff" && p.altFt < 350) activeRollingOrAirDep++;
      }

      for (let i = this.planes.length - 1; i >= 0; i--) {
        const p = this.planes[i];
        if (p.phase === "approaching") {
          const g = runwayGeom(p.rwyName, cfg.arr === p.rwyName ? cfg.arrDir : cfg.depDir);
          const spdMps = (p.gsKt * 0.5144);
          p.x += g.ux * spdMps * dt;
          p.y += g.uy * spdMps * dt;
          p.hdg = g.hdg;
          // Signed distance remaining to threshold (+disp)
          const along = (p.x - g.start[0]) * g.ux + (p.y - g.start[1]) * g.uy;
          const rem = g.disp - along;
          if (rem <= 0) {
            p.phase = "landing";
            p.altFt = 0;
            p.vrateFpm = 0;
            p.rollDist = along;
          } else {
            p.altFt = Math.max(0, Math.round(rem * 0.175));
            p.gsKt = lerp(136, 165, clamp(rem / 9000, 0, 1));
            p.vrateFpm = -710;
          }
        } else if (p.phase === "landing") {
          const g = runwayGeom(p.rwyName, cfg.arr === p.rwyName ? cfg.arrDir : cfg.depDir);
          p.gsKt = Math.max(24, p.gsKt - 21 * dt);
          const spdMps = p.gsKt * 0.5144;
          p.x += g.ux * spdMps * dt;
          p.y += g.uy * spdMps * dt;
          p.altFt = 0;
          p.vrateFpm = 0;
          const along = (p.x - g.start[0]) * g.ux + (p.y - g.start[1]) * g.uy;
          if (along > 1850 && p.gsKt < 42) {
            // Pick closest exit node & route to assigned stand
            let bestExit = arrExits[0];
            let bestD = 1e9;
            for (const en of arrExits) {
              const d = Math.hypot(TG.pts[en][0] - p.x, TG.pts[en][1] - p.y);
              if (d < bestD) {
                bestD = d;
                bestExit = en;
              }
            }
            if (!p.stand) {
              p.stand = this.pickStand(p.airlineCode, true);
              if (p.stand) this.occupiedStands.add(p.stand.ref);
            }
            p.waypoints = p.stand ? findTaxiPath(bestExit, p.stand.node) : [];
            p.wpIdx = 0;
            p.phase = "taxi_in";
            p.gsKt = 17;
          }
        } else if (p.phase === "taxi_in") {
          p.gsKt = 16;
          p.altFt = 0;
          const done = this.stepPlaneAlongWaypoints(p, dt, p.gsKt * 0.5144);
          if (done) {
            if (p.stand) {
              // Glide smoothly onto stand nose-in
              const dx = p.stand.x - p.x;
              const dy = p.stand.y - p.y;
              const d = Math.hypot(dx, dy);
              if (d > 4) {
                p.hdg = lerpAngleDeg(p.hdg, normDeg(rad2deg(Math.atan2(dx, dy))), clamp(dt * 4, 0, 1));
                p.x += (dx / d) * 6 * dt;
                p.y += (dy / d) * 6 * dt;
              } else {
                p.x = p.stand.x;
                p.y = p.stand.y;
                p.hdg = p.stand.hdg;
                p.phase = "parked";
                p.gsKt = 0;
                p.timer = 28 + Math.random() * 50;
              }
            } else {
              p.phase = "parked";
              p.gsKt = 0;
              p.timer = 30;
            }
          }
        } else if (p.phase === "parked") {
          p.gsKt = 0;
          p.altFt = 0;
          p.timer -= dt;
          if (p.timer <= 0 && activeDepartingTaxi < 4) {
            // Convert parked turnaround into outbound departure!
            const [, flt, , , , , cityCode, cityName] = this.nextRouteTuple();
            p.dir = "dep";
            p.flightNo = flt;
            p.origCode = "LHR";
            p.origCity = "London";
            p.destCode = cityCode;
            p.destCity = cityName;
            p.rwyName = cfg.dep;
            p.rwyEnd = cfg.depEnd;
            p.phase = "pushback";
            p.timer = 5.5;
            p.gsKt = 3;
            activeDepartingTaxi++;
          }
        } else if (p.phase === "pushback") {
          p.timer -= dt;
          p.gsKt = 3;
          if (p.stand) {
            // Back away slowly toward stand taxi node
            const gn = TG.pts[p.stand.node];
            const dx = gn[0] - p.x;
            const dy = gn[1] - p.y;
            const d = Math.hypot(dx, dy);
            if (d > 3) {
              p.x += (dx / d) * 2.5 * dt;
              p.y += (dy / d) * 2.5 * dt;
            }
          }
          if (p.timer <= 0) {
            const startN = p.stand ? p.stand.node : this.findNearestNode(p.x, p.y);
            if (p.stand) {
              this.occupiedStands.delete(p.stand.ref);
            }
            p.waypoints = findTaxiPath(startN, depHold);
            p.wpIdx = 0;
            p.phase = "taxi_out";
            p.gsKt = 16;
          }
        } else if (p.phase === "taxi_out") {
          p.gsKt = 16;
          p.altFt = 0;
          const done = this.stepPlaneAlongWaypoints(p, dt, p.gsKt * 0.5144);
          if (done) {
            if (activeRollingOrAirDep === 0) {
              // Line up on active departure runway & roll!
              p.phase = "takeoff";
              p.rwyName = cfg.dep;
              p.rwyEnd = cfg.depEnd;
              p.x = gDep.start[0] + gDep.ux * (gDep.disp + 60);
              p.y = gDep.start[1] + gDep.uy * (gDep.disp + 60);
              p.hdg = gDep.hdg;
              p.rollDist = gDep.disp + 60;
              p.gsKt = 18;
              p.altFt = 0;
              p.vrateFpm = 0;
              activeRollingOrAirDep++;
            } else {
              // Hold short politely until runway clear
              p.gsKt = 0;
            }
          }
        } else if (p.phase === "takeoff") {
          const g = runwayGeom(p.rwyName, p.rwyEnd.startsWith("27") ? "east" : "west");
          if (p.altFt === 0 && p.gsKt < 152) {
            p.gsKt = Math.min(155, p.gsKt + 18.5 * dt);
          } else {
            p.gsKt = Math.min(255, p.gsKt + 12 * dt);
            p.vrateFpm = 2300;
            p.altFt += (p.vrateFpm / 60) * dt;
          }
          const spdMps = p.gsKt * 0.5144;
          p.x += g.ux * spdMps * dt;
          p.y += g.uy * spdMps * dt;
          p.hdg = g.hdg;
          if (Math.hypot(p.x, p.y) > 9800) {
            // Recycle cleanly when well past the diorama edge
            if (state.selectedId === p.id) {
              state.selectedId = null;
              state.followSelected = false;
              closeCardUI();
            }
            this.planes.splice(i, 1);
            continue;
          }
        }

        // Record trail history for airborne/moving planes
        if (p.phase !== "parked") {
          const last = p.trail[p.trail.length - 1];
          if (!last || Math.hypot(p.x - last[0], p.y - last[1]) > 55) {
            p.trail.push([p.x, p.y, p.altFt * 0.3048]);
            if (p.trail.length > 48) p.trail.shift();
          }
        }
      }

      // Keep arrivals steady
      if (activeApproaches < 5 && Math.random() < dt * 0.5) {
        this.spawnArrival();
      }
      // Keep fleet size healthy (~52-58)
      while (this.planes.length < 52) {
        this.planes.push(this.makeEntity(true, "parked"));
      }

      // Update ground ops vehicles
      for (const v of this.vehicles) {
        const pts = v.waypoints;
        if (!pts || pts.length < 2) continue;
        const tgt = pts[v.wpIdx];
        const dx = tgt[0] - v.x;
        const dy = tgt[1] - v.y;
        const d = Math.hypot(dx, dy);
        const spd = 8.5;
        if (d < 5) {
          if (v.forward) {
            if (v.wpIdx < pts.length - 1) v.wpIdx++;
            else { v.forward = false; v.wpIdx--; }
          } else {
            if (v.wpIdx > 0) v.wpIdx--;
            else { v.forward = true; v.wpIdx++; }
          }
        } else {
          v.hdg = lerpAngleDeg(v.hdg, normDeg(rad2deg(Math.atan2(dx, dy))), clamp(dt * 4, 0, 1));
          v.x += (dx / d) * spd * dt;
          v.y += (dy / d) * spd * dt;
        }
      }
    }

    getAircraft() {
      return this.planes.concat(this.vehicles);
    }
  }

  const traffic = new SimTrafficProvider();

  // ---------- DECORATIVE HIGHWAY CARS & RAIL TRAINS ----------
  const roadCars = [];
  if (D.carRoutes && D.carRoutes.length) {
    const carColors = ["#f1f5f9", "#334155", "#dc2626", "#2563eb", "#64748b", "#e2e8f0", "#0f172a"];
    for (let rIdx = 0; rIdx < D.carRoutes.length; rIdx++) {
      const route = D.carRoutes[rIdx];
      let total = 0;
      const cum = [0];
      for (let i = 1; i < route.length; i++) {
        total += Math.hypot(route[i][0] - route[i - 1][0], route[i][1] - route[i - 1][1]);
        cum.push(total);
      }
      const nCars = clamp(Math.floor(total / 260), 2, 10);
      for (let c = 0; c < nCars; c++) {
        roadCars.push({
          route,
          cum,
          total,
          dist: Math.random() * total,
          dir: c % 2 === 0 ? 1 : -1,
          spd: 22 + Math.random() * 11,
          col: carColors[(rIdx + c) % carColors.length],
        });
      }
    }
  }

  const railTrains = [];
  if (D.railRoutes && D.railRoutes.length) {
    for (let i = 0; i < Math.min(3, D.railRoutes.length); i++) {
      const route = D.railRoutes[i];
      let total = 0;
      const cum = [0];
      for (let k = 1; k < route.length; k++) {
        total += Math.hypot(route[k][0] - route[k - 1][0], route[k][1] - route[k - 1][1]);
        cum.push(total);
      }
      if (total > 900) {
        railTrains.push({ route, cum, total, dist: Math.random() * total, dir: i % 2 ? 1 : -1, spd: 32 });
      }
    }
  }

  function samplePolyline(route, cum, d) {
    let i = 0;
    while (i < cum.length - 2 && cum[i + 1] < d) i++;
    const segLen = Math.max(0.1, cum[i + 1] - cum[i]);
    const t = clamp((d - cum[i]) / segLen, 0, 1);
    const a = route[i], b = route[i + 1];
    const x = lerp(a[0], b[0], t);
    const y = lerp(a[1], b[1], t);
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
    return [x, y, ang];
  }

  // ---------- PAINTERLY VOLUMETRIC CLOUDS ----------
  const cloudPuffsDay = [];
  const cloudPuffsNight = [];
  function buildCloudSprite(night) {
    const c = document.createElement("canvas");
    c.width = 240;
    c.height = 170;
    const g = c.getContext("2d");
    const lobes = 14;
    for (let i = 0; i < lobes; i++) {
      const lx = 55 + Math.random() * 130;
      const ly = 55 + Math.random() * 65;
      const r = 34 + Math.random() * 44;
      const grad = g.createRadialGradient(lx, ly - r * 0.18, r * 0.1, lx, ly, r);
      if (!night) {
        grad.addColorStop(0, "rgba(247, 249, 252, 0.36)");
        grad.addColorStop(0.55, "rgba(229, 234, 241, 0.22)");
        grad.addColorStop(1, "rgba(210, 217, 227, 0)");
      } else {
        grad.addColorStop(0, "rgba(42, 51, 66, 0.36)");
        grad.addColorStop(0.55, "rgba(30, 37, 49, 0.22)");
        grad.addColorStop(1, "rgba(23, 28, 38, 0)");
      }
      g.fillStyle = grad;
      g.beginPath();
      g.arc(lx, ly, r, 0, Math.PI * 2);
      g.fill();
    }
    return c;
  }
  for (let i = 0; i < 6; i++) {
    cloudPuffsDay.push(buildCloudSprite(false));
    cloudPuffsNight.push(buildCloudSprite(true));
  }

  const rimClouds = [];
  for (let i = 0; i < 128; i++) {
    const ang = (i / 128) * Math.PI * 2 + (Math.random() - 0.5) * 0.08;
    const r = RADIUS * (0.91 + Math.random() * 0.19);
    rimClouds.push({
      x: Math.cos(ang) * r,
      y: Math.sin(ang) * r,
      scale: 5.2 + Math.random() * 5.2,
      idx: i % cloudPuffsDay.length,
      alpha: 0.80 + Math.random() * 0.20,
      phase: Math.random() * Math.PI * 2,
    });
  }

  const weatherClouds = [];
  for (let i = 0; i < 24; i++) {
    const a = Math.random() * Math.PI * 2;
    const d = Math.sqrt(Math.random()) * RADIUS * 0.95;
    weatherClouds.push({
      x: Math.cos(a) * d,
      y: Math.sin(a) * d,
      scale: 4.2 + Math.random() * 5.0,
      idx: i % cloudPuffsDay.length,
      alpha: 0.38 + Math.random() * 0.28,
    });
  }

  // ---------- SOLAR ELEVATION FOR AUTO DAY/NIGHT ----------
  function computeLondonNightFactor() {
    const now = new Date();
    // Day of year & UTC decimal hour (London is ~0° lon, solar noon ~12:00 UTC)
    const start = new Date(Date.UTC(now.getUTCFullYear(), 0, 0));
    const doy = Math.floor((now - start) / 86400000);
    const hr = now.getUTCHours() + now.getUTCMinutes() / 60;
    const decl = deg2rad(23.44 * Math.sin(deg2rad((360 / 365) * (doy - 81))));
    const lat = deg2rad(51.47);
    const ha = deg2rad((hr - 12.02) * 15);
    const sinEl = Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(ha);
    const elevDeg = rad2deg(Math.asin(clamp(sinEl, -1, 1)));
    // Smooth twilight ramp between +3 deg (day) and -5 deg (night)
    return clamp((3.0 - elevDeg) / 8.0, 0, 1);
  }

  // ---------- WEB AUDIO ENGINE SYNTHESIZER ----------
  let audioCtx = null;
  let audioNodes = null;

  function ensureAudio() {
    if (audioCtx) {
      if (audioCtx.state === "suspended") audioCtx.resume();
      return;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    audioCtx = new AC();
    // Create looping noise buffer
    const len = audioCtx.sampleRate * 2;
    const buf = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
    const data = buf.getChannelData(0);
    let last = 0;
    for (let i = 0; i < len; i++) {
      const white = Math.random() * 2 - 1;
      last = (last + 0.04 * white) / 1.04;
      data[i] = last * 3.2;
    }
    const noise = audioCtx.createBufferSource();
    noise.buffer = buf;
    noise.loop = true;

    const filter = audioCtx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.value = 180;
    filter.Q.value = 0.8;

    const osc = audioCtx.createOscillator();
    osc.type = "sine";
    osc.frequency.value = 140;

    const oscGain = audioCtx.createGain();
    oscGain.gain.value = 0.0;

    const master = audioCtx.createGain();
    master.gain.value = 0.0;

    noise.connect(filter);
    filter.connect(master);
    osc.connect(oscGain);
    oscGain.connect(master);
    master.connect(audioCtx.destination);

    noise.start();
    osc.start();
    audioNodes = { filter, osc, oscGain, master };
  }

  function updateAudio(plane) {
    if (!audioNodes) return;
    const now = audioCtx.currentTime;
    if (!state.soundOn || !plane) {
      audioNodes.master.gain.setTargetAtTime(0, now, 0.08);
      return;
    }
    const spdNorm = clamp(plane.gsKt / 220, 0.05, 1.0);
    const pitchBase = plane.fam === "q" ? 95 : plane.fam === "w" ? 115 : plane.fam === "t" ? 165 : 135;
    const vol = plane.phase === "parked" ? 0.035 : 0.07 + spdNorm * 0.14;
    audioNodes.filter.frequency.setTargetAtTime(140 + spdNorm * 520, now, 0.1);
    audioNodes.osc.frequency.setTargetAtTime(pitchBase + spdNorm * 140, now, 0.1);
    audioNodes.oscGain.gain.setTargetAtTime(plane.phase === "parked" ? 0.08 : 0.16, now, 0.1);
    audioNodes.master.gain.setTargetAtTime(vol, now, 0.1);
  }

  // ---------- RENDERING HELPERS ----------
  function tracePoly(pts) {
    if (!pts || pts.length < 2) return;
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  }

  function drawWorldLine(pts, width, color) {
    if (!pts || pts.length < 2) return;
    ctx.beginPath();
    tracePoly(pts);
    ctx.lineWidth = width;
    ctx.strokeStyle = color;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.stroke();
  }

  function drawRunways(nf) {
    const rwyCol = mixHex("#2b3036", "#181b20", nf);
    const shoulderCol = mixHex("#3d4249", "#21252c", nf);
    const markAlpha = lerp(0.90, 0.35, nf);

    for (const rw of D.runways) {
      const [wx, wy] = rw.west;
      const [ex, ey] = rw.east;
      const dx = ex - wx;
      const dy = ey - wy;
      const len = Math.hypot(dx, dy);
      const ang = Math.atan2(dy, dx);

      ctx.save();
      ctx.translate(wx, wy);
      ctx.rotate(ang);

      // Shoulder & main asphalt surface
      ctx.fillStyle = shoulderCol;
      ctx.fillRect(-15, -31, len + 30, 62);
      ctx.fillStyle = rwyCol;
      ctx.fillRect(0, -25, len, 50);

      // Crisp runway markings
      ctx.fillStyle = `rgba(244, 246, 250, ${markAlpha})`;
      ctx.strokeStyle = `rgba(244, 246, 250, ${markAlpha})`;

      // Edge lines
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(0, -23.5);
      ctx.lineTo(len, -23.5);
      ctx.moveTo(0, 23.5);
      ctx.lineTo(len, 23.5);
      ctx.stroke();

      // Displaced threshold chevrons at West end (09L / 09R)
      const disp = rw.dispWest || 0;
      if (disp > 40) {
        ctx.strokeStyle = `rgba(244, 246, 250, ${markAlpha * 0.7})`;
        ctx.lineWidth = 2;
        for (let x = 35; x < disp - 30; x += 65) {
          ctx.beginPath();
          ctx.moveTo(x - 16, -12);
          ctx.lineTo(x + 8, 0);
          ctx.lineTo(x - 16, 12);
          ctx.stroke();
        }
        ctx.fillRect(disp - 3, -24, 3.5, 48);
      }

      // Piano-key threshold stripes at both landing thresholds
      for (const tx of [disp + 10, len - 42]) {
        for (let s = -20; s <= 18; s += 4.4) {
          if (Math.abs(s) < 2.2) continue;
          ctx.fillRect(tx, s, 30, 2.1);
        }
      }

      // Aiming points & touchdown bars
      for (const side of [1, -1]) {
        const base = side === 1 ? disp : len;
        ctx.fillRect(base + side * 320 - (side === -1 ? 45 : 0), -14, 45, 7);
        ctx.fillRect(base + side * 320 - (side === -1 ? 45 : 0), 7, 45, 7);
        for (const d of [165, 225, 440, 520, 600]) {
          const bx = base + side * d - (side === -1 ? 22 : 0);
          ctx.fillRect(bx, -11, 22, 2.4);
          ctx.fillRect(bx, 8.6, 22, 2.4);
        }
      }

      // Dashed centerline
      ctx.strokeStyle = `rgba(244, 246, 250, ${markAlpha * 0.88})`;
      ctx.lineWidth = 2.0;
      ctx.setLineDash([36, 26]);
      ctx.beginPath();
      ctx.moveTo(disp + 125, 0);
      ctx.lineTo(len - 125, 0);
      ctx.stroke();
      ctx.setLineDash([]);

      // Runway numbers (09L / 27R etc.)
      if (cam.zoom > 0.14) {
        ctx.save();
        ctx.font = "700 22px -apple-system, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        // West end numeral facing East
        ctx.save();
        ctx.translate(disp + 68, 0);
        ctx.rotate(Math.PI / 2);
        ctx.scale(1, -1);
        ctx.fillText(rw.westRef, 0, 0);
        ctx.restore();
        // East end numeral facing West
        ctx.save();
        ctx.translate(len - 68, 0);
        ctx.rotate(-Math.PI / 2);
        ctx.scale(1, -1);
        ctx.fillText(rw.eastRef, 0, 0);
        ctx.restore();
        ctx.restore();
      }

      // Night runway lights + Calvert approach lighting!
      if (nf > 0.15) {
        const la = clamp((nf - 0.15) / 0.65, 0, 1);
        // White runway edge lights
        ctx.fillStyle = `rgba(255, 250, 232, ${0.88 * la})`;
        for (let x = 0; x <= len; x += 58) {
          ctx.fillRect(x - 1.6, -24.5, 3.2, 3.2);
          ctx.fillRect(x - 1.6, 21.3, 3.2, 3.2);
        }
        // Centerline lights
        ctx.fillStyle = `rgba(255, 252, 242, ${0.75 * la})`;
        for (let x = disp + 30; x <= len - 30; x += 48) {
          ctx.fillRect(x - 1.3, -1.3, 2.6, 2.6);
        }
        // Green threshold & red end lights
        ctx.fillStyle = `rgba(52, 211, 153, ${0.9 * la})`;
        for (let y = -20; y <= 20; y += 6) ctx.fillRect(disp - 1.5, y - 1.5, 3, 3);
        ctx.fillStyle = `rgba(248, 113, 113, ${0.9 * la})`;
        for (let y = -20; y <= 20; y += 6) ctx.fillRect(len - 1.5, y - 1.5, 3, 3);

        // Approach lighting bars off both ends
        ctx.fillStyle = `rgba(255, 248, 224, ${0.85 * la})`;
        for (const endDir of [-1, 1]) {
          const x0 = endDir === -1 ? 0 : len;
          for (let d = 55; d <= 520; d += 48) {
            const lx = x0 + endDir * d;
            const halfBar = d > 250 && d < 350 ? 18 : 6;
            for (let y = -halfBar; y <= halfBar; y += 5.5) {
              ctx.fillRect(lx - 1.5, y - 1.5, 3, 3);
            }
          }
        }
      }

      ctx.restore();
    }
  }

  function drawBuildings(nf, vx0, vx1, vy0, vy1) {
    ensureBuildingSort();
    const hScale = Z_SCALE / TILT; // world-Y height equivalent in pre-tilt coords

    const roofTerm = mixHex("#e7eaef", "#2d333d", nf);
    const roofT5 = mixHex("#dce4ef", "#29313e", nf);
    const roofHangar = mixHex("#dfe3e8", "#272c35", nf);
    const roofOther = mixHex("#e0e4e9", "#262b33", nf);
    const wallLit = mixHex("#b8bec8", "#232831", nf);
    const wallShade = mixHex("#8f96a2", "#181c23", nf);
    const shadowCol = nf < 0.5 ? `rgba(28, 38, 48, ${0.22 * (1 - nf * 1.6)})` : null;

    // Light vector in world XY (upper-left sun)
    const sr = Math.sin(cam.rot);
    const cr = Math.cos(cam.rot);
    const lx = -0.65 * cr + 0.65 * sr;
    const ly = 0.65 * sr + 0.65 * cr;

    // Extrusion offset vector in world XY so roof shifts UP on screen (+screen-up = (-sr, +cr) in world)
    const exU = -sr * hScale;
    const eyU = cr * hScale;

    for (let idx = 0; idx < sortedBuildings.length; idx++) {
      const b = sortedBuildings[idx];
      if (b.maxX < vx0 || b.minX > vx1 || b.maxY < vy0 || b.minY > vy1) continue;
      // Skip tiny non-airport buildings when zoomed way out
      if (cam.zoom < 0.22 && b.cat === "building" && (b.area || 0) < 420) continue;

      const h = b.h || 10;
      const ox = exU * h;
      const oy = eyU * h;

      if (b.cat === "tank") {
        // Cylindrical fuel tank
        const r = b.r;
        if (shadowCol) {
          ctx.fillStyle = shadowCol;
          ctx.beginPath();
          ctx.arc(b.cx + h * 0.42, b.cy - h * 0.35, r, 0, Math.PI * 2);
          ctx.fill();
        }
        // Cylinder side body
        ctx.fillStyle = wallLit;
        ctx.beginPath();
        ctx.arc(b.cx, b.cy, r, 0, Math.PI * 2);
        ctx.fill();
        // Extruded cap
        ctx.fillStyle = mixHex("#d6dbe2", "#2b303a", nf);
        ctx.beginPath();
        ctx.arc(b.cx + ox, b.cy + oy, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = mixHex("#aeb5c0", "#1b2028", nf);
        ctx.lineWidth = 0.9;
        ctx.stroke();
        continue;
      }

      if (b.cat === "tower") {
        // Heathrow Control Tower: base plinth + 87m slender stalk + glass VCR cab + red beacon
        const cx = b.cx, cy = b.cy;
        if (shadowCol) {
          ctx.fillStyle = shadowCol;
          ctx.beginPath();
          ctx.moveTo(cx - 7, cy);
          ctx.lineTo(cx + 7, cy);
          ctx.lineTo(cx + h * 0.48, cy - h * 0.38);
          ctx.lineTo(cx + h * 0.48 - 10, cy - h * 0.38);
          ctx.closePath();
          ctx.fill();
        }
        // Stalk shaft
        const stalkTopX = cx + exU * (h - 14);
        const stalkTopY = cy + eyU * (h - 14);
        ctx.strokeStyle = mixHex("#aeb5c0", "#252a33", nf);
        ctx.lineWidth = 9;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(stalkTopX, stalkTopY);
        ctx.stroke();

        // Glass VCR cab
        const cabX = cx + ox;
        const cabY = cy + oy;
        ctx.fillStyle = nf > 0.4 ? "#fde68a" : "#3b6588";
        ctx.beginPath();
        ctx.arc(stalkTopX + exU * 6, stalkTopY + eyU * 6, 13, 0, Math.PI * 2);
        ctx.fill();
        // White observation roof disc
        ctx.fillStyle = mixHex("#f1f4f8", "#353c48", nf);
        ctx.beginPath();
        ctx.arc(cabX, cabY, 15, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = mixHex("#9aa2af", "#1a1f27", nf);
        ctx.lineWidth = 1.2;
        ctx.stroke();

        // Pulsing red obstruction beacon at night (and subtle red tip by day)
        const pulse = nf > 0.3 ? 0.55 + 0.45 * Math.sin(performance.now() * 0.005) : 0.7;
        ctx.fillStyle = `rgba(239, 68, 68, ${pulse})`;
        ctx.beginPath();
        ctx.arc(cabX + exU * 5, cabY + eyU * 5, nf > 0.3 ? 3.5 : 2.2, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }

      const pts = b.pts;
      const n = pts.length;
      if (n < 3) continue;

      // Cast ground shadow in Day
      if (shadowCol) {
        const sxOff = h * 0.40;
        const syOff = -h * 0.34;
        ctx.fillStyle = shadowCol;
        ctx.beginPath();
        ctx.moveTo(pts[0][0] + sxOff, pts[0][1] + syOff);
        for (let i = 1; i < n; i++) ctx.lineTo(pts[i][0] + sxOff, pts[i][1] + syOff);
        ctx.closePath();
        ctx.fill();
      }

      // Draw visible front-facing extruded wall quads
      // Screen-up in world is (-sr, cr); outward wall normal facing viewer has dot with (sr, -cr) > 0
      const vxDir = sr;
      const vyDir = -cr;
      for (let i = 0; i < n; i++) {
        const p1 = pts[i];
        const p2 = pts[(i + 1) % n];
        const ex = p2[0] - p1[0];
        const ey = p2[1] - p1[1];
        // Right-hand outward normal assuming CCW/CW (test both? Check area sign!)
        const nx = ey;
        const ny = -ex;
        // Just draw walls whose projected roof shifts away from wall normal or draw all side quads cleanly when zoomed in
        const shadeDot = (nx * lx + ny * ly) / (Math.hypot(nx, ny) || 1);
        ctx.fillStyle = shadeDot >= 0 ? wallLit : wallShade;
        ctx.beginPath();
        ctx.moveTo(p1[0], p1[1]);
        ctx.lineTo(p2[0], p2[1]);
        ctx.lineTo(p2[0] + ox, p2[1] + oy);
        ctx.lineTo(p1[0] + ox, p1[1] + oy);
        ctx.closePath();
        ctx.fill();
      }

      // Roof polygon
      ctx.fillStyle =
        b.cat === "terminal_t5" ? roofT5 : b.cat === "terminal" ? roofTerm : b.cat === "hangar" ? roofHangar : roofOther;
      ctx.beginPath();
      ctx.moveTo(pts[0][0] + ox, pts[0][1] + oy);
      for (let i = 1; i < n; i++) ctx.lineTo(pts[i][0] + ox, pts[i][1] + oy);
      ctx.closePath();
      ctx.fill();

      // Subtle architectural roof rim & night terminal glow accents
      ctx.strokeStyle = mixHex("rgba(120,130,145,0.28)", "rgba(255,215,140,0.16)", nf);
      ctx.lineWidth = b.cat.startsWith("terminal") ? 1.4 : 0.7;
      ctx.stroke();

      // Terminal 5A signature wave roof ribs when zoomed in
      if (b.cat === "terminal_t5" && cam.zoom > 0.25) {
        ctx.strokeStyle = mixHex("rgba(155,168,186,0.45)", "rgba(180,210,255,0.14)", nf);
        ctx.lineWidth = 1.2;
        for (let y = b.minY + 35; y < b.maxY - 25; y += 34) {
          ctx.beginPath();
          ctx.moveTo(b.minX + 12 + ox, y + oy);
          ctx.lineTo(b.maxX - 12 + ox, y + oy);
          ctx.stroke();
        }
      }
    }
  }

  function drawNightAirfieldLights(nf, vx0, vx1, vy0, vy1) {
    if (nf < 0.14) return;
    const la = clamp((nf - 0.14) / 0.65, 0, 1);

    // 1. Warm apron floodlight washes
    for (const fl of D.lights.floods) {
      if (fl[0] < vx0 - 200 || fl[0] > vx1 + 200 || fl[1] < vy0 - 200 || fl[1] > vy1 + 200) continue;
      const g = ctx.createRadialGradient(fl[0], fl[1], 4, fl[0], fl[1], fl[2]);
      g.addColorStop(0, `rgba(255, 226, 152, ${0.22 * la})`);
      g.addColorStop(0.55, `rgba(255, 210, 128, ${0.09 * la})`);
      g.addColorStop(1, "rgba(255, 210, 128, 0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(fl[0], fl[1], fl[2], 0, Math.PI * 2);
      ctx.fill();
    }

    // 2. Green taxiway centerline lights (visible at medium/close zoom)
    const invZ = 1 / cam.zoom;
    if (cam.zoom > 0.20) {
      const sz = clamp(2.1 * invZ, 1.4, 4.0);
      ctx.fillStyle = `rgba(52, 211, 153, ${0.72 * la})`;
      for (const pt of D.lights.twyCenter) {
        if (pt[0] < vx0 || pt[0] > vx1 || pt[1] < vy0 || pt[1] > vy1) continue;
        ctx.fillRect(pt[0] - sz * 0.5, pt[1] - sz * 0.5, sz, sz);
      }
    }

    // 3. Crisp bright blue taxiway edge lights (signature look in Tiny Schiphol night!)
    const blueOuter = clamp(5.2 * invZ, 3.0, 9.0);
    const blueCore = clamp(2.6 * invZ, 1.5, 4.5);
    const step = cam.zoom < 0.24 ? 2 : 1;
    ctx.fillStyle = `rgba(56, 189, 248, ${0.28 * la})`;
    for (let i = 0; i < D.lights.twyEdge.length; i += step) {
      const pt = D.lights.twyEdge[i];
      if (pt[0] < vx0 || pt[0] > vx1 || pt[1] < vy0 || pt[1] > vy1) continue;
      ctx.fillRect(pt[0] - blueOuter * 0.5, pt[1] - blueOuter * 0.5, blueOuter, blueOuter);
    }
    ctx.fillStyle = `rgba(186, 230, 253, ${0.92 * la})`;
    for (let i = 0; i < D.lights.twyEdge.length; i += step) {
      const pt = D.lights.twyEdge[i];
      if (pt[0] < vx0 || pt[0] > vx1 || pt[1] < vy0 || pt[1] > vy1) continue;
      ctx.fillRect(pt[0] - blueCore * 0.5, pt[1] - blueCore * 0.5, blueCore, blueCore);
    }

    // 4. Red stopbars & stand markers
    const redSz = clamp(2.8 * invZ, 1.8, 4.8);
    ctx.fillStyle = `rgba(248, 113, 113, ${0.88 * la})`;
    for (const sb of D.lights.stopbars) {
      if (sb[0] < vx0 || sb[0] > vx1 || sb[1] < vy0 || sb[1] > vy1) continue;
      ctx.fillRect(sb[0] - redSz * 0.5, sb[1] - redSz * 0.5, redSz, redSz);
    }
  }

  function drawAircraftLayer(list, nf, nowMs) {
    const camRotDeg = rad2deg(cam.rot);

    // Optional flight trails
    if (state.showTrails) {
      for (const p of list) {
        if (p.isVehicle || p.trail.length < 2) continue;
        ctx.beginPath();
        for (let i = 0; i < p.trail.length; i++) {
          const [sx, sy] = worldToScreen(p.trail[i][0], p.trail[i][1], p.trail[i][2]);
          if (i === 0) ctx.moveTo(sx, sy);
          else ctx.lineTo(sx, sy);
        }
        const [cx, cy] = worldToScreen(p.x, p.y, p.altFt * 0.3048);
        ctx.lineTo(cx, cy);
        ctx.strokeStyle = nf > 0.5 ? "rgba(186, 230, 253, 0.35)" : "rgba(255, 255, 255, 0.55)";
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }
    }

    // Sort back-to-front by screen Y / depth
    const projected = [];
    for (const p of list) {
      const altM = p.altFt * 0.3048;
      const [sx, sy, depth] = worldToScreen(p.x, p.y, altM);
      if (sx < -220 || sx > W + 220 || sy < -220 || sy > H + 220) continue;
      projected.push({ p, sx, sy, altM, depth });
    }
    projected.sort((a, b) => (b.depth - a.depth) || (a.altM - b.altM));

    const ppm = spriteStore.meta ? spriteStore.meta.ppm : 6.0;
    const scale = cam.zoom / ppm;

    for (const item of projected) {
      const { p, sx, sy, altM } = item;

      if (p.isVehicle) {
        // Compact airport ground ops vehicle
        ctx.save();
        ctx.translate(sx, sy);
        const rRad = deg2rad(p.hdg - camRotDeg);
        ctx.rotate(rRad);
        const w = Math.max(4, 7 * cam.zoom);
        const l = Math.max(6, 13 * cam.zoom);
        ctx.fillStyle = "#f59e0b";
        ctx.fillRect(-w * 0.5, -l * 0.5, w, l);
        if (nf > 0.3) {
          ctx.fillStyle = "rgba(255, 245, 200, 0.85)";
          ctx.fillRect(-w * 0.4, -l * 0.5 - 2, w * 0.8, 2);
        }
        ctx.restore();
        continue;
      }

      const relHdg = normDeg(p.hdg - camRotDeg);
      const frameIdx = Math.round(relHdg / 11.25) % 32;
      const info = spriteStore.meta ? spriteStore.meta.families[p.fam] : null;
      const sh = spriteStore.sheets[p.fam];

      // 1. Ground shadow at z=0
      if (spriteStore.ready && info && sh) {
        const [shX, shY] = worldToScreen(p.x + altM * 0.16, p.y - altM * 0.14, 0);
        const shadowAlpha = clamp(0.85 - altM / 950, 0.12, 0.85) * (1 - nf * 0.72);
        if (shadowAlpha > 0.05) {
          const gx = (frameIdx % spriteStore.meta.cols) * info.cw;
          const gy = Math.floor(frameIdx / spriteStore.meta.cols) * info.ch;
          ctx.save();
          ctx.globalAlpha = shadowAlpha;
          ctx.drawImage(
            sh.shd,
            gx, gy, info.cw, info.ch,
            shX - info.ax * scale,
            shY - info.ay * scale,
            info.cw * scale,
            info.ch * scale
          );
          ctx.restore();
        }
      }

      // 2. Night taxi / landing light cone projecting ahead of moving aircraft
      const isMoving = p.phase !== "parked";
      if (nf > 0.25 && isMoving) {
        const angRad = deg2rad(relHdg);
        // Forward screen vector: (sin(ang), -cos(ang) * TILT)
        const fdx = Math.sin(angRad);
        const fdy = -Math.cos(angRad) * TILT;
        const fLen = Math.hypot(fdx, fdy) || 1;
        const ux = fdx / fLen;
        const uy = fdy / fLen;
        const noseDist = (info ? info.L * 0.44 : 22) * cam.zoom;
        const coneLen = Math.max(26, (p.phase === "approaching" || p.phase === "takeoff" ? 115 : 68) * cam.zoom);
        const ox = sx + ux * noseDist;
        const oy = sy + uy * noseDist;
        const ex = ox + ux * coneLen;
        const ey = oy + uy * coneLen;
        const px = -uy;
        const py = ux;
        const spread = coneLen * 0.23;

        const grad = ctx.createLinearGradient(ox, oy, ex, ey);
        grad.addColorStop(0, `rgba(255, 244, 196, ${0.42 * nf})`);
        grad.addColorStop(1, "rgba(255, 244, 196, 0)");
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.moveTo(ox - px * 2.5, oy - py * 2.5);
        ctx.lineTo(ox + px * 2.5, oy + py * 2.5);
        ctx.lineTo(ex + px * spread, ey + py * spread);
        ctx.lineTo(ex - px * spread, ey - py * spread);
        ctx.closePath();
        ctx.fill();
      }

      // 3. Selected aircraft white ring
      const isSel = state.selectedId === p.id;
      if (isSel) {
        const rad = Math.max(24, (info ? Math.max(info.L, info.S) * 0.62 : 34) * cam.zoom);
        ctx.save();
        ctx.strokeStyle = "rgba(255, 255, 255, 0.94)";
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.arc(sx, sy, rad, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      // 4. Tinted 3D aircraft sprite
      if (spriteStore.ready && info) {
        const frame = getTintedFrame(p.fam, p.airlineCode, p.primary, p.secondary, frameIdx);
        if (frame) {
          ctx.drawImage(
            frame,
            sx - info.ax * scale,
            sy - info.ay * scale,
            info.cw * scale,
            info.ch * scale
          );
        }
      } else {
        // Fallback crisp vector dot while sprites finish loading
        ctx.fillStyle = p.primary;
        ctx.beginPath();
        ctx.arc(sx, sy, 5, 0, Math.PI * 2);
        ctx.fill();
      }

      // 5. Night wingtip nav lights (red port, green starboard) & strobe
      if (nf > 0.25 && info && cam.zoom > 0.22) {
        const angRad = deg2rad(relHdg);
        const wingHalf = info.S * 0.48 * cam.zoom;
        // Starboard vector in world: (cos(relHdg), -sin(relHdg)) -> screen (cos, sin * TILT)
        const stX = Math.cos(angRad) * wingHalf;
        const stY = Math.sin(angRad) * TILT * wingHalf;
        // Sweep back slightly along fuselage
        const bkX = -Math.sin(angRad) * info.L * 0.14 * cam.zoom;
        const bkY = Math.cos(angRad) * TILT * info.L * 0.14 * cam.zoom;

        const rPortX = sx - stX + bkX;
        const rPortY = sy - stY + bkY;
        const gStbX = sx + stX + bkX;
        const gStbY = sy + stY + bkY;

        ctx.fillStyle = `rgba(239, 68, 68, ${0.95 * nf})`;
        ctx.beginPath();
        ctx.arc(rPortX, rPortY, 2.3, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = `rgba(34, 197, 94, ${0.95 * nf})`;
        ctx.beginPath();
        ctx.arc(gStbX, gStbY, 2.3, 0, Math.PI * 2);
        ctx.fill();

        // Subtle wingtip strobes when active
        if (isMoving && ((Math.floor(nowMs / 1100) + p.id.length) % 3 === 0) && (nowMs % 1100) < 90) {
          ctx.fillStyle = "rgba(255, 255, 255, 0.9)";
          ctx.beginPath();
          ctx.arc(rPortX, rPortY, 4.2, 0, Math.PI * 2);
          ctx.arc(gStbX, gStbY, 4.2, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // 6. Callsign label
      if ((state.showCallsigns && (p.phase !== "parked" || cam.zoom > 0.88 || isSel)) || isSel) {
        const yOff = Math.max(15, (info ? info.S * 0.34 : 18) * cam.zoom) + 6;
        ctx.save();
        ctx.font = "700 11px -apple-system, BlinkMacSystemFont, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "bottom";
        ctx.lineWidth = 3.2;
        ctx.strokeStyle = nf > 0.45 ? "rgba(18, 24, 34, 0.85)" : "rgba(255, 255, 255, 0.92)";
        ctx.strokeText(p.callsign, sx, sy - yOff);
        ctx.fillStyle = nf > 0.45 ? "#f8fafc" : "#1c2130";
        ctx.fillText(p.callsign, sx, sy - yOff);
        ctx.restore();
      }
    }
  }

  function drawClouds(nf, nowMs) {
    if (state.cloudMode === "off") return;
    const puffs = nf > 0.48 ? cloudPuffsNight : cloudPuffsDay;
    const windRad = deg2rad(state.weather.windDir + 180);
    const wxDrift = Math.sin(windRad) * (nowMs * 0.004);
    const wyDrift = Math.cos(windRad) * (nowMs * 0.004);

    // Edge cloud ring framing the circular diorama
    for (const cl of rimClouds) {
      const bobX = cl.x + Math.sin(nowMs * 0.00018 + cl.phase) * 45;
      const bobY = cl.y + Math.cos(nowMs * 0.00015 + cl.phase) * 45;
      const [sx, sy] = worldToScreen(bobX, bobY, 180);
      const w = 240 * cl.scale * cam.zoom;
      const h = 170 * cl.scale * cam.zoom * TILT * 1.15;
      if (sx + w < -60 || sx - w > W + 60 || sy + h < -60 || sy - h > H + 60) continue;
      ctx.save();
      ctx.globalAlpha = cl.alpha;
      ctx.drawImage(puffs[cl.idx], sx - w * 0.5, sy - h * 0.5, w, h);
      ctx.restore();
    }

    // Drifting interior weather clouds when Clouds === "weather"
    if (state.cloudMode === "weather") {
      const coverAlpha = clamp(state.weather.cloudCover / 85, 0.25, 0.95);
      for (const cl of weatherClouds) {
        let px = ((cl.x + wxDrift + RADIUS) % (RADIUS * 2)) - RADIUS;
        let py = ((cl.y + wyDrift + RADIUS) % (RADIUS * 2)) - RADIUS;
        if (Math.hypot(px, py) > RADIUS * 1.05) continue;
        const [sx, sy] = worldToScreen(px, py, 320);
        const w = 240 * cl.scale * cam.zoom;
        const h = 170 * cl.scale * cam.zoom * TILT * 1.1;
        if (sx + w < -50 || sx - w > W + 50 || sy + h < -50 || sy - h > H + 50) continue;
        ctx.save();
        ctx.globalAlpha = cl.alpha * coverAlpha;
        ctx.drawImage(puffs[cl.idx], sx - w * 0.5, sy - h * 0.5, w, h);
        ctx.restore();
      }
    }
  }

  // ---------- MAIN FRAME RENDER ----------
  let lastT = performance.now();
  let uiTick = 0;

  function render(nowMs) {
    requestAnimationFrame(render);
    const dt = clamp((nowMs - lastT) / 1000, 0.001, 0.08);
    lastT = nowMs;

    // 1. Update simulation & decorative cars/trains
    traffic.update(dt);

    for (const car of roadCars) {
      car.dist = (car.dist + car.dir * car.spd * dt + car.total) % car.total;
    }
    for (const tr of railTrains) {
      tr.dist = (tr.dist + tr.dir * tr.spd * dt + tr.total) % tr.total;
    }

    // 2. Smooth day/night factor
    if (state.lightMode === "auto") state.targetNightFactor = computeLondonNightFactor();
    else state.targetNightFactor = state.lightMode === "night" ? 1 : 0;
    state.nightFactor = lerp(state.nightFactor, state.targetNightFactor, clamp(dt * 4.5, 0, 1));
    const nf = state.nightFactor;

    // 3. TV Mode auto-director
    const allAc = traffic.getAircraft();
    if (state.tvMode) {
      state.tvTimer -= dt;
      const curSel = allAc.find((a) => a.id === state.selectedId);
      if (!curSel || state.tvTimer <= 0) {
        const candidates = allAc.filter((a) => !a.isVehicle && a.phase !== "parked");
        if (candidates.length) {
          // Prefer heavies & active approaches/takeoffs
          candidates.sort((a, b) => {
            const sa = (a.fam === "q" ? 3 : a.fam === "w" ? 2 : 1) + (a.phase === "approaching" || a.phase === "takeoff" ? 3 : 0);
            const sb = (b.fam === "q" ? 3 : b.fam === "w" ? 2 : 1) + (b.phase === "approaching" || b.phase === "takeoff" ? 3 : 0);
            return sb - sa;
          });
          const pick = candidates[Math.floor(Math.random() * Math.min(4, candidates.length))];
          selectAircraft(pick.id, true);
        }
        state.tvTimer = 20;
      }
    }

    // 4. Camera follow & damping
    const selPlane = allAc.find((a) => a.id === state.selectedId) || null;
    if (state.followSelected && selPlane) {
      cam.tx = selPlane.x;
      cam.ty = selPlane.y;
    }
    const damp = clamp(dt * 7.5, 0, 1);
    cam.cx = lerp(cam.cx, cam.tx, damp);
    cam.cy = lerp(cam.cy, cam.ty, damp);
    cam.zoom = lerp(cam.zoom, cam.tz, damp);
    cam.rot = lerp(cam.rot, cam.tr, damp);

    // Update engine audio
    updateAudio(selPlane);

    // 5. Compute conservative world-space viewport bounds for culling
    const c1 = screenToWorld(0, 0);
    const c2 = screenToWorld(W, 0);
    const c3 = screenToWorld(W, H);
    const c4 = screenToWorld(0, H);
    const pad = 320;
    const vx0 = Math.min(c1[0], c2[0], c3[0], c4[0]) - pad;
    const vx1 = Math.max(c1[0], c2[0], c3[0], c4[0]) + pad;
    const vy0 = Math.min(c1[1], c2[1], c3[1], c4[1]) - pad;
    const vy1 = Math.max(c1[1], c2[1], c3[1], c4[1]) + pad;

    // 6. Clear outer void
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.fillStyle = mixHex("#cfd5dd", "#171c26", nf);
    ctx.fillRect(0, 0, W, H);

    // Apply oblique 2.5D ground-plane transform:
    // screenX = W/2 + (rx)*zoom, screenY = H/2 - (ry)*zoom*TILT
    ctx.save();
    ctx.translate(W * 0.5, H * 0.5);
    ctx.scale(cam.zoom, -cam.zoom * TILT);
    ctx.rotate(cam.rot);
    ctx.translate(-cam.cx, -cam.cy);

    // Clip to circular Heathrow landmass disc
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, RADIUS, 0, Math.PI * 2);
    ctx.clip();

    // Base grass
    ctx.fillStyle = mixHex("#8fa95d", "#202b22", nf);
    ctx.fillRect(-RADIUS, -RADIUS, RADIUS * 2, RADIUS * 2);

    // Patchwork countryside landuse
    const colFieldA = mixHex("#a4bc6f", "#243125", nf);
    const colFieldB = mixHex("#96b062", "#202c22", nf);
    const colGrass = mixHex("#839e53", "#1d281f", nf);
    const colWood = mixHex("#6d8946", "#182219", nf);
    const colUrban = mixHex("#b7bcad", "#252a33", nf);

    for (const l of D.land) {
      if (l.maxX < vx0 || l.minX > vx1 || l.maxY < vy0 || l.minY > vy1) continue;
      ctx.fillStyle =
        l.k === "field" ? (l.v > 0.5 ? colFieldA : colFieldB)
        : l.k === "grass" ? colGrass
        : l.k === "wood" ? colWood
        : colUrban;
      ctx.beginPath();
      tracePoly(l.pts);
      ctx.closePath();
      ctx.fill();
    }

    // Water bodies & rivers
    const waterCol = mixHex("#3d7398", "#172d44", nf);
    const waterStroke = mixHex("#5a7459", "#243844", nf);
    for (const wp of D.waterPolys) {
      ctx.fillStyle = waterCol;
      ctx.strokeStyle = waterStroke;
      ctx.lineWidth = 4;
      ctx.beginPath();
      tracePoly(wp);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    for (const wl of D.waterLines) {
      drawWorldLine(wl.pts, wl.w, waterCol);
    }

    // Rail corridors & trains
    const railCol = mixHex("#7c7a72", "#2b2f38", nf);
    for (const r of D.rail) drawWorldLine(r, 4.5, railCol);
    for (const tr of railTrains) {
      const [tx, ty, tang] = samplePolyline(tr.route, tr.cum, tr.dist);
      if (tx < vx0 || tx > vx1 || ty < vy0 || ty > vy1) continue;
      ctx.save();
      ctx.translate(tx, ty);
      ctx.rotate(tang);
      ctx.fillStyle = "#5b21b6";
      ctx.fillRect(-38, -2.6, 76, 5.2);
      ctx.fillStyle = "#e2e8f0";
      ctx.fillRect(-34, -1.6, 68, 3.2);
      ctx.restore();
    }

    // Roads & decorative highway cars
    const roadEdgeCol = mixHex("#868c94", "#2f3540", nf);
    const roadFillCol = mixHex("#656b73", "#232830", nf);
    for (const rd of D.roads) {
      if (cam.zoom < 0.14 && rd.cls === "tertiary") continue;
      drawWorldLine(rd.pts, rd.w + 2, roadEdgeCol);
      drawWorldLine(rd.pts, rd.w, roadFillCol);
    }
    for (const car of roadCars) {
      const [cx, cy, cang] = samplePolyline(car.route, car.cum, car.dist);
      if (cx < vx0 || cx > vx1 || cy < vy0 || cy > vy1) continue;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(cang + (car.dir < 0 ? Math.PI : 0));
      ctx.fillStyle = car.col;
      ctx.fillRect(-3.6, -1.7, 7.2, 3.4);
      if (nf > 0.35) {
        ctx.fillStyle = "rgba(255, 248, 210, 0.9)";
        ctx.fillRect(3.2, -1.5, 2.2, 3.0);
        ctx.fillStyle = "rgba(239, 68, 68, 0.85)";
        ctx.fillRect(-4.6, -1.4, 1.4, 2.8);
      }
      ctx.restore();
    }

    // Airport Aprons
    const apronCol = mixHex("#d3cbbd", "#45484f", nf);
    const apronStroke = mixHex("#bfb6a7", "#363940", nf);
    for (const ap of D.aprons) {
      ctx.fillStyle = apronCol;
      ctx.strokeStyle = apronStroke;
      ctx.lineWidth = 2;
      ctx.beginPath();
      tracePoly(ap);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    // Taxiways & golden centerlines
    const twyCol = mixHex("#4c5158", "#22262c", nf);
    const twyLineCol = mixHex("#dab64a", "#5f5228", nf);
    for (const tw of D.taxiways) {
      drawWorldLine(tw.pts, tw.w, twyCol);
    }
    for (const tw of D.taxiways) {
      if (tw.kind === "taxilane" && cam.zoom < 0.28) continue;
      drawWorldLine(tw.pts, tw.kind === "taxiway" ? 1.5 : 1.0, twyLineCol);
    }

    // Jetways
    const jetCol = mixHex("#d6dbe2", "#3a404a", nf);
    for (const jw of D.jetways) drawWorldLine(jw, 4.5, jetCol);

    // Runways
    drawRunways(nf);

    // Night airfield lighting (apron floodlights, blue edge lights, green centerlines, stopbars)
    drawNightAirfieldLights(nf, vx0, vx1, vy0, vy1);

    // Depth-sorted 2.5D buildings & landmarks
    drawBuildings(nf, vx0, vx1, vy0, vy1);

    ctx.restore(); // end circular landmass clip
    ctx.restore(); // end ground-plane transform

    // 7. Aircraft & vehicles (screen-space projected so sprites stay crisp & correctly tilted)
    drawAircraftLayer(allAc, nf, nowMs);

    // 8. Map landmark & stand labels
    if (cam.zoom > 0.16) {
      ctx.save();
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

      // Stand numbers when zoomed close
      if (cam.zoom > 0.52) {
        ctx.font = "600 10px -apple-system, sans-serif";
        ctx.fillStyle = nf > 0.45 ? "rgba(203, 213, 225, 0.72)" : "rgba(55, 65, 81, 0.78)";
        for (const st of D.stands) {
          const [sx, sy] = worldToScreen(st.x, st.y, 0);
          if (sx > 280 && sx < W - 320 && sy > 20 && sy < H - 20) {
            ctx.fillText(st.ref, sx, sy + 14);
          }
        }
      }

      // Landmark names
      ctx.font = "600 11px -apple-system, sans-serif";
      for (const lb of D.labels) {
        if (lb.kind === "rwy" && cam.zoom > 0.55) continue;
        const [sx, sy] = worldToScreen(lb.x, lb.y, lb.kind === "tower" ? 95 : 28);
        if (sx < 40 || sx > W - 40 || sy < 20 || sy > H - 20) continue;
        ctx.lineWidth = 3;
        ctx.strokeStyle = nf > 0.45 ? "rgba(18, 24, 34, 0.85)" : "rgba(255, 255, 255, 0.85)";
        ctx.strokeText(lb.text, sx, sy);
        ctx.fillStyle = nf > 0.45 ? "rgba(226, 232, 240, 0.85)" : "rgba(45, 55, 72, 0.82)";
        ctx.fillText(lb.text, sx, sy);
      }
      ctx.restore();
    }

    // 9. Painterly volumetric clouds
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    drawClouds(nf, nowMs);

    // 10. Periodic HUD telemetry & board refresh (~4 Hz)
    uiTick += dt;
    if (uiTick >= 0.25) {
      uiTick = 0;
      refreshHUD(selPlane);
    }
  }

  // ---------- AIRCRAFT DETAIL CARD & 3/4 PREVIEW ----------
  function renderCardPreview(plane) {
    const cw = cardCanvas.clientWidth || 238;
    const ch = cardCanvas.clientHeight || 116;
    if (cardCanvas.width !== cw * DPR || cardCanvas.height !== ch * DPR) {
      cardCanvas.width = cw * DPR;
      cardCanvas.height = ch * DPR;
    }
    cardCtx.setTransform(DPR, 0, 0, DPR, 0, 0);
    cardCtx.clearRect(0, 0, cw, ch);

    if (!plane || !spriteStore.ready) return;
    const cardImg = getTintedCard(plane.fam, plane.airlineCode, plane.primary, plane.secondary);
    if (!cardImg) return;
    const scale = Math.min(cw / cardImg.width, ch / cardImg.height) * 0.96;
    const dw = cardImg.width * scale;
    const dh = cardImg.height * scale;
    cardCtx.drawImage(cardImg, (cw - dw) * 0.5, (ch - dh) * 0.5, dw, dh);
  }

  const cardEl = document.getElementById("card");
  const sideEl = document.getElementById("side");

  function openCardUI(plane) {
    sideEl.classList.add("hidden");
    cardEl.classList.remove("hidden");
    updateCardFields(plane);
    renderCardPreview(plane);
  }

  function closeCardUI() {
    cardEl.classList.add("hidden");
    sideEl.classList.remove("hidden");
  }

  function phaseBadgeText(p) {
    if (p.phase === "approaching") return "Approaching";
    if (p.phase === "landing") return "Landing";
    if (p.phase === "taxi_in" || p.phase === "taxi_out") return "Taxiing";
    if (p.phase === "pushback") return "Pushback";
    if (p.phase === "parked") return "At gate";
    if (p.phase === "takeoff") return p.altFt > 20 ? "Climbing" : "Takeoff";
    if (p.phase === "vehicle") return "Airfield Ops";
    return "Active";
  }

  function updateCardFields(p) {
    if (!p) return;
    document.getElementById("cardColorDot").style.background = p.barColor;
    document.getElementById("cardCallsign").textContent = `${p.flightNo} · ${p.callsign}`;
    document.getElementById("cardStatus").textContent = phaseBadgeText(p);
    document.getElementById("cardOrigCode").textContent = p.origCode;
    document.getElementById("cardOrigCity").textContent = p.origCity;
    document.getElementById("cardDestCode").textContent = p.destCode;
    document.getElementById("cardDestCity").textContent = p.destCity;
    document.getElementById("cardAirline").textContent = p.airlineName;
    document.getElementById("cardAlt").textContent = p.altFt > 15 ? `${Math.round(p.altFt).toLocaleString()} ft` : "ground";
    document.getElementById("cardSpd").textContent = `${Math.round(p.gsKt)} kt`;
    document.getElementById("cardVrate").textContent = `${p.vrateFpm > 0 ? "+" : ""}${Math.round(p.vrateFpm)} ft/min`;
    document.getElementById("cardSquawk").textContent = p.squawk;
    document.getElementById("cardModel").textContent = p.type;
    document.getElementById("cardReg").textContent = p.reg;
    document.getElementById("cardAge").textContent = p.age;
    document.getElementById("cardOwner").textContent = p.owner;
    document.getElementById("cardStandTag").textContent = p.stand ? `${p.stand.term} · ${p.stand.ref}` : `RWY ${p.rwyEnd}`;

    const folBtn = document.getElementById("btnFollow");
    folBtn.classList.toggle("on", state.followSelected);
    folBtn.textContent = state.followSelected ? "Following" : "Follow";

    const sndBtn = document.getElementById("btnSound");
    sndBtn.classList.toggle("on", state.soundOn);
  }

  function selectAircraft(id, follow = false) {
    const p = traffic.getAircraft().find((a) => a.id === id);
    if (!p) return;
    state.selectedId = id;
    state.followSelected = follow;
    cam.tx = p.x;
    cam.ty = p.y;
    if (cam.tz < 0.52) cam.tz = 0.65;
    openCardUI(p);
    refreshFlightBoard();
  }

  // ---------- HUD & FLIGHT BOARD REFRESH ----------
  function formatStatusBoard(p) {
    if (p.phase === "landing") return { main: `Landing on ${p.rwyEnd}`, sub: "", cls: "st-land" };
    if (p.phase === "approaching") {
      const distKm = Math.hypot(p.x, p.y) / 1000;
      const mins = Math.max(1, Math.round(distKm / 4.2));
      return { main: `${Math.round(p.altFt).toLocaleString()} ft`, sub: `Approaching · ${mins}m`, cls: "st-app" };
    }
    if (p.phase === "taxi_in") return { main: "Taxiing to gate", sub: p.stand ? `Stand ${p.stand.ref}` : "", cls: "st-taxi-in" };
    if (p.phase === "parked") return { main: "At gate", sub: p.stand ? `${p.stand.term} · ${p.stand.ref}` : "", cls: "st-gate" };
    if (p.phase === "pushback" || p.phase === "taxi_out") {
      return { main: "Taxiing to runway", sub: `Rwy ${p.rwyEnd}`, cls: "st-taxi-out" };
    }
    if (p.phase === "takeoff") {
      return p.altFt > 40 ? { main: "Departed", sub: `${Math.round(p.altFt).toLocaleString()} ft`, cls: "st-dep" } : { main: `Takeoff ${p.rwyEnd}`, sub: "", cls: "st-taxi-out" };
    }
    return { main: "Active", sub: "", cls: "st-app" };
  }

  function refreshFlightBoard() {
    const planes = traffic.planes;
    const isArr = state.boardTab === "arr";
    document.getElementById("boardDirCol").textContent = isArr ? "FROM" : "TO";

    const filtered = planes.filter((p) => (isArr ? p.dir === "arr" : p.dir === "dep"));
    const order = { landing: 0, approaching: 1, takeoff: 1, taxi_in: 2, pushback: 2, taxi_out: 2, parked: 3 };
    filtered.sort((a, b) => (order[a.phase] ?? 9) - (order[b.phase] ?? 9));

    const rowsEl = document.getElementById("boardRows");
    rowsEl.innerHTML = filtered
      .slice(0, 26)
      .map((p) => {
        const st = formatStatusBoard(p);
        const city = isArr ? p.origCity : p.destCity;
        const selCls = p.id === state.selectedId ? " sel" : "";
        return `<button class="b-row${selCls}" data-id="${p.id}">
          <div class="b-flt">
            <span class="b-bar" style="background:${p.barColor}"></span>
            <div>
              <div class="b-code">${p.flightNo}</div>
              <div class="b-type">${p.type}</div>
            </div>
          </div>
          <div class="b-city">${city}</div>
          <div class="b-stat ${st.cls}">
            <span class="main">${st.main}</span>
            ${st.sub ? `<span class="sub">${st.sub}</span>` : ""}
          </div>
        </button>`;
      })
      .join("");
  }

  function refreshFlightsSubview() {
    if (state.activeView !== "flights") return;
    const q = state.flightFilter.trim().toLowerCase();
    const list = traffic.planes.filter((p) => {
      if (state.flightsTab === "arr") return p.phase === "approaching" || p.phase === "landing";
      if (state.flightsTab === "dep") return p.phase === "takeoff" || p.phase === "taxi_out" || p.phase === "pushback";
      return p.phase === "parked" || p.phase === "taxi_in";
    }).filter((p) => {
      if (!q) return true;
      return (
        p.callsign.toLowerCase().includes(q) ||
        p.flightNo.toLowerCase().includes(q) ||
        p.airlineName.toLowerCase().includes(q) ||
        p.origCity.toLowerCase().includes(q) ||
        p.destCity.toLowerCase().includes(q)
      );
    });

    const el = document.getElementById("flightsList");
    el.innerHTML = list.length
      ? list
          .map((p) => {
            const st = formatStatusBoard(p);
            return `<button class="flt-item" data-id="${p.id}">
              <span class="flt-bar" style="background:${p.barColor}"></span>
              <div class="flt-main">
                <div class="flt-top">
                  <span class="flt-cs">${p.callsign} · ${p.type}</span>
                  <span class="flt-st">${st.main}</span>
                </div>
                <div class="flt-sub">${p.origCode} ${p.origCity} → ${p.destCode} ${p.destCity}</div>
              </div>
            </button>`;
          })
          .join("")
      : `<div style="padding:14px;color:var(--mute);text-align:center;">No matching flights</div>`;
  }

  function refreshRunwaysSubview() {
    const cfg = traffic.getRunwayConfig();
    document.getElementById("homeRwySummary").textContent = cfg.label;
    const listEl = document.getElementById("runwaysList");
    listEl.innerHTML = D.runways
      .map((rw) => {
        const isArr = cfg.arr === rw.name;
        const isDep = cfg.dep === rw.name;
        return `<button class="rwy-card" data-rwy="${rw.name}">
          <div class="rwy-top">
            <span>${rw.label}</span>
            <span class="tabular" style="color:var(--mute)">${rw.name}</span>
          </div>
          <div class="rwy-dims tabular">${rw.length.toLocaleString()} × ${rw.width} m · Asphalt</div>
          <div class="rwy-badges">
            ${isArr ? `<span class="badge-arr">↓ landing ${cfg.arrEnd}</span>` : ""}
            ${isDep ? `<span class="badge-dep">↑ takeoff ${cfg.depEnd}</span>` : ""}
          </div>
        </button>`;
      })
      .join("");
  }

  function refreshHUD(selPlane) {
    const planes = traffic.planes;
    const airborne = planes.filter((p) => p.altFt > 15).length;
    const ground = planes.length - airborne;
    document.getElementById("homeFlightCounts").textContent = `${airborne} airborne · ${ground} ground`;

    // London local time
    const ukTime = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date());
    document.getElementById("homeClock").textContent = ukTime;

    if (selPlane && !cardEl.classList.contains("hidden")) {
      updateCardFields(selPlane);
    }
    refreshFlightBoard();
    refreshFlightsSubview();
  }

  // ---------- LIVE WEATHER (NON-BLOCKING OPEN-METEO WITH FALLBACK) ----------
  async function fetchLondonWeather() {
    try {
      const url =
        "https://api.open-meteo.com/v1/forecast?latitude=51.47&longitude=-0.4543" +
        "&current=temperature_2m,wind_speed_10m,wind_direction_10m,cloud_cover,weather_code&wind_speed_unit=kn";
      const r = await fetch(url);
      if (!r.ok) return;
      const j = await r.json();
      const c = j.current;
      if (!c) return;
      const code = c.weather_code;
      const desc =
        code === 0 ? "Clear"
        : code <= 2 ? "Partly cloudy"
        : code === 3 ? "Overcast"
        : code <= 48 ? "Fog / mist"
        : code <= 67 ? "Rain"
        : code <= 77 ? "Snow"
        : "Showers";
      state.weather = {
        tempC: Math.round(c.temperature_2m),
        desc,
        windDir: Math.round(c.wind_direction_10m),
        windKt: Math.round(c.wind_speed_10m),
        cloudCover: c.cloud_cover ?? 45,
      };
      document.getElementById("homeWeather").textContent =
        `${state.weather.tempC}° · ${state.weather.desc} · ${String(state.weather.windDir).padStart(3, "0")}°/${state.weather.windKt} kt`;
    } catch {
      // Offline / blocked: keep realistic London default
    }
  }

  // ---------- UI & INPUT EVENTS ----------
  function showSideView(name) {
    state.activeView = name;
    document.querySelectorAll(".side .view").forEach((v) => v.classList.remove("active"));
    const target = document.getElementById(`view-${name}`);
    if (target) target.classList.add("active");
    if (name === "flights") refreshFlightsSubview();
    if (name === "runways") refreshRunwaysSubview();
  }

  document.querySelectorAll("[data-go]").forEach((btn) => {
    btn.addEventListener("click", () => showSideView(btn.dataset.go));
  });

  document.getElementById("flightsTabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-ftab]");
    if (!b) return;
    state.flightsTab = b.dataset.ftab;
    document.querySelectorAll("#flightsTabs .seg-btn").forEach((x) => x.classList.toggle("active", x === b));
    refreshFlightsSubview();
  });

  document.getElementById("flightFilter").addEventListener("input", (e) => {
    state.flightFilter = e.target.value;
    refreshFlightsSubview();
  });

  document.getElementById("flightsList").addEventListener("click", (e) => {
    const item = e.target.closest("[data-id]");
    if (item) selectAircraft(item.dataset.id, true);
  });

  document.getElementById("boardTabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-btab]");
    if (!b) return;
    state.boardTab = b.dataset.btab;
    document.querySelectorAll("#boardTabs .board-tab").forEach((x) => x.classList.toggle("active", x === b));
    refreshFlightBoard();
  });

  document.getElementById("boardRows").addEventListener("click", (e) => {
    const row = e.target.closest("[data-id]");
    if (row) selectAircraft(row.dataset.id, true);
  });

  document.getElementById("rwyModeSeg").addEventListener("click", (e) => {
    const b = e.target.closest("[data-rmode]");
    if (!b) return;
    document.querySelectorAll("#rwyModeSeg .seg-opt").forEach((x) => x.classList.toggle("active", x === b));
    traffic.setRunwayMode(b.dataset.rmode);
    refreshRunwaysSubview();
    refreshFlightBoard();
  });

  document.getElementById("runwaysList").addEventListener("click", (e) => {
    const card = e.target.closest("[data-rwy]");
    if (!card) return;
    const rw = getRunwayByName(card.dataset.rwy);
    state.followSelected = false;
    cam.tx = (rw.west[0] + rw.east[0]) * 0.5;
    cam.ty = (rw.west[1] + rw.east[1]) * 0.5;
    cam.tz = 0.34;
  });

  document.getElementById("lightSeg").addEventListener("click", (e) => {
    const b = e.target.closest("[data-light]");
    if (!b) return;
    state.lightMode = b.dataset.light;
    document.querySelectorAll("#lightSeg .seg-opt").forEach((x) => x.classList.toggle("active", x === b));
  });

  document.getElementById("cloudSeg").addEventListener("click", (e) => {
    const b = e.target.closest("[data-clouds]");
    if (!b) return;
    state.cloudMode = b.dataset.clouds;
    document.querySelectorAll("#cloudSeg .seg-opt").forEach((x) => x.classList.toggle("active", x === b));
  });

  document.getElementById("togTv").addEventListener("change", (e) => {
    state.tvMode = e.target.checked;
    state.tvTimer = 0;
  });

  document.getElementById("togCallsigns").addEventListener("change", (e) => {
    state.showCallsigns = e.target.checked;
  });

  document.getElementById("togTrails").addEventListener("change", (e) => {
    state.showTrails = e.target.checked;
  });

  document.getElementById("btnRotL").addEventListener("click", () => {
    cam.tr += Math.PI / 6;
  });

  document.getElementById("btnRotR").addEventListener("click", () => {
    cam.tr -= Math.PI / 6;
  });

  document.getElementById("btnResetCam").addEventListener("click", () => {
    state.followSelected = false;
    cam.tx = HOME_CAM.cx;
    cam.ty = HOME_CAM.cy;
    cam.tz = HOME_CAM.zoom;
    cam.tr = HOME_CAM.rot;
  });

  document.getElementById("btnCloseCard").addEventListener("click", () => {
    state.selectedId = null;
    state.followSelected = false;
    state.tvMode = false;
    document.getElementById("togTv").checked = false;
    closeCardUI();
    refreshFlightBoard();
  });

  document.getElementById("btnFollow").addEventListener("click", () => {
    state.followSelected = !state.followSelected;
    const p = traffic.getAircraft().find((a) => a.id === state.selectedId);
    updateCardFields(p);
  });

  document.getElementById("btnSound").addEventListener("click", () => {
    ensureAudio();
    state.soundOn = !state.soundOn;
    const p = traffic.getAircraft().find((a) => a.id === state.selectedId);
    updateCardFields(p);
  });

  // Canvas Pan, Zoom & Click-to-Select Aircraft
  let dragging = false;
  let moved = 0;
  let lastX = 0;
  let lastY = 0;

  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    dragging = true;
    moved = 0;
    lastX = e.clientX;
    lastY = e.clientY;
    canvas.classList.add("grabbing");
    canvas.setPointerCapture(e.pointerId);
  });

  canvas.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    moved += Math.hypot(dx, dy);
    if (moved > 3) state.followSelected = false;

    const rx = -dx / cam.zoom;
    const ry = dy / (cam.zoom * TILT);
    const cr = Math.cos(cam.rot);
    const sr = Math.sin(cam.rot);
    cam.tx += rx * cr + ry * sr;
    cam.ty += -rx * sr + ry * cr;
    cam.cx = cam.tx;
    cam.cy = cam.ty;
  });

  canvas.addEventListener("pointerup", (e) => {
    if (!dragging) return;
    dragging = false;
    canvas.classList.remove("grabbing");
    canvas.releasePointerCapture(e.pointerId);

    if (moved < 6) {
      // Hit-test aircraft on screen
      let bestId = null;
      let bestDist = 28;
      for (const p of traffic.getAircraft()) {
        const [sx, sy] = worldToScreen(p.x, p.y, p.altFt * 0.3048);
        const d = Math.hypot(sx - e.clientX, sy - e.clientY);
        if (d < bestDist) {
          bestDist = d;
          bestId = p.id;
        }
      }
      if (bestId) {
        selectAircraft(bestId, false);
      }
    }
  });

  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * 0.0014);
      const nextZ = clamp(cam.tz * factor, 0.085, 2.6);
      if (!state.followSelected) {
        // Zoom toward cursor
        const [wx, wy] = screenToWorld(e.clientX, e.clientY);
        const ratio = 1 - cam.tz / nextZ;
        cam.tx = lerp(cam.tx, wx, ratio);
        cam.ty = lerp(cam.ty, wy, ratio);
      }
      cam.tz = nextZ;
    },
    { passive: false }
  );

  function resize() {
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    W = window.innerWidth;
    H = window.innerHeight;
    canvas.width = W * DPR;
    canvas.height = H * DPR;
  }
  window.addEventListener("resize", resize);

  // ---------- BOOT ----------
  resize();
  refreshRunwaysSubview();
  refreshFlightBoard();
  initSprites();
  fetchLondonWeather();
  requestAnimationFrame(render);
})();
