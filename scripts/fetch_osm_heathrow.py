#!/usr/bin/env python3
"""Fetch real OpenStreetMap geometry for London Heathrow (EGLL) via the OSM 0.6 Map API
and compile it into a compact static `data.js` dataset for Tiny Heathrow.

Uses only Python standard library modules. Raw OSM tiles are cached in `build_cache/`
so subsequent iterations can recompile offline without re-querying OSM.
"""

from __future__ import annotations

import json
import math
import os
import sys
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from collections import deque
from pathlib import Path
from typing import Dict, List, Optional, Tuple

ROOT = Path(__file__).resolve().parent.parent
CACHE_DIR = ROOT / "build_cache"
OUT_PATH = ROOT / "data.js"

# Heathrow reference center (between runways & central terminal area)
LAT0 = 51.4700
LON0 = -0.4543
RADIUS = 4400.0
KEEP_RADIUS = 4650.0

# Fetch bounding box (covers ~4.7 km around Heathrow)
LON_MIN, LON_MAX = -0.522, -0.386
LAT_MIN, LAT_MAX = 51.430, 51.510
GRID_COLS = 4
GRID_ROWS = 4

COS_LAT0 = math.cos(math.radians(LAT0))
M_PER_DEG_LON = COS_LAT0 * 111319.5
M_PER_DEG_LAT = 111132.9


def proj(lat: float, lon: float) -> Tuple[float, float]:
    """Project (lat, lon) into local meters relative to (LAT0, LON0)."""
    x = (lon - LON0) * M_PER_DEG_LON
    y = (lat - LAT0) * M_PER_DEG_LAT
    return x, y


def rnd(val: float, step: float = 0.5) -> float:
    return round(val / step) * step


def pt_r(pt: Tuple[float, float], step: float = 0.5) -> List[float]:
    return [rnd(pt[0], step), rnd(pt[1], step)]


def dist(a: Tuple[float, float], b: Tuple[float, float]) -> float:
    return math.hypot(a[0] - b[0], a[1] - b[1])


def dp_simplify(pts: List[Tuple[float, float]], eps: float) -> List[Tuple[float, float]]:
    """Douglas-Peucker polyline simplification."""
    if len(pts) <= 2:
        return pts
    closed = dist(pts[0], pts[-1]) < 0.2
    work = pts[:-1] if closed and len(pts) > 3 else pts

    def _dp(arr: List[Tuple[float, float]]) -> List[Tuple[float, float]]:
        if len(arr) <= 2:
            return arr
        ax, ay = arr[0]
        bx, by = arr[-1]
        dx, dy = bx - ax, by - ay
        seg_len2 = dx * dx + dy * dy
        max_d = -1.0
        idx = 0
        for i in range(1, len(arr) - 1):
            px, py = arr[i]
            if seg_len2 < 1e-6:
                d = math.hypot(px - ax, py - ay)
            else:
                t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / seg_len2))
                d = math.hypot(px - (ax + t * dx), py - (ay + t * dy))
            if d > max_d:
                max_d = d
                idx = i
        if max_d > eps:
            left = _dp(arr[: idx + 1])
            right = _dp(arr[idx:])
            return left[:-1] + right
        return [arr[0], arr[-1]]

    out = _dp(work)
    if closed:
        if len(out) < 3:
            return pts
        out.append(out[0])
    return out


def poly_area(pts: List[Tuple[float, float]]) -> float:
    s = 0.0
    for i in range(len(pts)):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % len(pts)]
        s += x1 * y2 - x2 * y1
    return 0.5 * s


def poly_centroid(pts: List[Tuple[float, float]]) -> Tuple[float, float]:
    n = len(pts)
    if n == 0:
        return (0.0, 0.0)
    return (sum(p[0] for p in pts) / n, sum(p[1] for p in pts) / n)


def bbox_intersects_circle(pts: List[Tuple[float, float]], r: float) -> bool:
    if not pts:
        return False
    min_x = min(p[0] for p in pts)
    max_x = max(p[0] for p in pts)
    min_y = min(p[1] for p in pts)
    max_y = max(p[1] for p in pts)
    cx = max(min_x, min(0.0, max_x))
    cy = max(min_y, min(0.0, max_y))
    if cx * cx + cy * cy > r * r:
        return False
    return any(p[0] * p[0] + p[1] * p[1] <= r * r for p in pts)


def fetch_tile(
    min_lon: float, min_lat: float, max_lon: float, max_lat: float, tag: str, depth: int = 0
) -> List[Path]:
    """Fetch a single OSM 0.6 map tile, automatically subdividing if too dense."""
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cache_file = CACHE_DIR / f"tile_{tag}.osm"
    if cache_file.exists() and cache_file.stat().st_size > 200:
        return [cache_file]

    url = (
        f"https://api.openstreetmap.org/api/0.6/map"
        f"?bbox={min_lon:.6f},{min_lat:.6f},{max_lon:.6f},{max_lat:.6f}"
    )
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "TinyHeathrowMapBuilder/1.0 (https://github.com/tiny-heathrow)",
            "Accept": "application/xml",
        },
    )
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                data = resp.read()
            cache_file.write_bytes(data)
            print(f"  fetched {tag} ({len(data)//1024} KB)")
            time.sleep(0.35)
            return [cache_file]
        except urllib.error.HTTPError as e:
            body = e.read().decode("utf-8", errors="ignore")
            if e.code == 400 and depth < 2:
                print(f"  tile {tag} dense/400 ({body[:80]}), subdividing 2x2...")
                mid_lon = 0.5 * (min_lon + max_lon)
                mid_lat = 0.5 * (min_lat + max_lat)
                files: List[Path] = []
                subs = [
                    (min_lon, min_lat, mid_lon, mid_lat, f"{tag}_00"),
                    (mid_lon, min_lat, max_lon, mid_lat, f"{tag}_10"),
                    (min_lon, mid_lat, mid_lon, max_lat, f"{tag}_01"),
                    (mid_lon, mid_lat, max_lon, max_lat, f"{tag}_11"),
                ]
                for sl0, sa0, sl1, sa1, stag in subs:
                    files.extend(fetch_tile(sl0, sa0, sl1, sa1, stag, depth + 1))
                return files
            print(f"  HTTP {e.code} on {tag}, attempt {attempt + 1}: {body[:100]}")
        except Exception as e:
            print(f"  Error on {tag}, attempt {attempt + 1}: {e}")
        time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f"Failed to fetch tile {tag}")


def parse_osm_files(
    files: List[Path],
) -> Tuple[Dict[int, Tuple[float, float, dict]], Dict[int, dict], Dict[int, dict]]:
    nodes: Dict[int, Tuple[float, float, dict]] = {}
    ways: Dict[int, dict] = {}
    rels: Dict[int, dict] = {}

    for fp in files:
        tree = ET.parse(fp)
        root = tree.getroot()
        for el in root:
            tag = el.tag
            if tag == "node":
                nid = int(el.attrib["id"])
                lat = float(el.attrib["lat"])
                lon = float(el.attrib["lon"])
                tags = {c.attrib["k"]: c.attrib["v"] for c in el if c.tag == "tag"}
                nodes[nid] = (lat, lon, tags)
            elif tag == "way":
                wid = int(el.attrib["id"])
                if wid in ways:
                    continue
                nds = [int(c.attrib["ref"]) for c in el if c.tag == "nd"]
                tags = {c.attrib["k"]: c.attrib["v"] for c in el if c.tag == "tag"}
                ways[wid] = {"id": wid, "nds": nds, "tags": tags}
            elif tag == "relation":
                rid = int(el.attrib["id"])
                if rid in rels:
                    continue
                members = [
                    {
                        "type": c.attrib.get("type"),
                        "ref": int(c.attrib["ref"]),
                        "role": c.attrib.get("role", ""),
                    }
                    for c in el
                    if c.tag == "member"
                ]
                tags = {c.attrib["k"]: c.attrib["v"] for c in el if c.tag == "tag"}
                rels[rid] = {"id": rid, "members": members, "tags": tags}

    return nodes, ways, rels


def way_pts(
    nds: List[int], nodes: Dict[int, Tuple[float, float, dict]]
) -> Optional[List[Tuple[float, float]]]:
    pts: List[Tuple[float, float]] = []
    for nid in nds:
        n = nodes.get(nid)
        if n is None:
            return None
        pts.append(proj(n[0], n[1]))
    return pts


def stitch_rings(way_lists: List[List[Tuple[float, float]]]) -> List[List[Tuple[float, float]]]:
    """Stitch multipolygon outer way segments into closed polygons."""
    closed: List[List[Tuple[float, float]]] = []
    open_segs: List[List[Tuple[float, float]]] = []
    for w in way_lists:
        if len(w) < 2:
            continue
        if dist(w[0], w[-1]) < 0.5 and len(w) >= 4:
            closed.append(w)
        else:
            open_segs.append(list(w))

    while open_segs:
        cur = open_segs.pop(0)
        changed = True
        while changed and dist(cur[0], cur[-1]) >= 1.0:
            changed = False
            for i, seg in enumerate(open_segs):
                if dist(cur[-1], seg[0]) < 1.0:
                    cur.extend(seg[1:])
                    open_segs.pop(i)
                    changed = True
                    break
                if dist(cur[-1], seg[-1]) < 1.0:
                    cur.extend(list(reversed(seg))[1:])
                    open_segs.pop(i)
                    changed = True
                    break
                if dist(cur[0], seg[-1]) < 1.0:
                    cur = seg[:-1] + cur
                    open_segs.pop(i)
                    changed = True
                    break
                if dist(cur[0], seg[0]) < 1.0:
                    cur = list(reversed(seg))[:-1] + cur
                    open_segs.pop(i)
                    changed = True
                    break
        if len(cur) >= 3:
            if dist(cur[0], cur[-1]) >= 0.5:
                cur.append(cur[0])
            closed.append(cur)
    return closed


def classify_terminal(x: float, y: float) -> str:
    """Assign a Heathrow stand or building coordinate to its terminal complex."""
    if x < -1480:
        if x < -2050:
            return "T5A"
        if x < -1760:
            return "T5B"
        return "T5C"
    if y < -620:
        if x < -250:
            return "Cargo"
        return "T4"
    if x < -320:
        return "T3"
    return "T2"


def parse_height(tags: dict, default_h: float = 10.0) -> float:
    raw = tags.get("height") or tags.get("building:height")
    if raw:
        try:
            cleaned = "".join(ch for ch in raw.split(";")[0] if ch.isdigit() or ch == ".")
            if cleaned:
                return max(4.0, min(95.0, float(cleaned)))
        except ValueError:
            pass
    lv = tags.get("building:levels")
    if lv:
        try:
            return max(4.0, min(85.0, float(lv.split(";")[0]) * 3.6))
        except ValueError:
            pass
    return default_h


def build_taxi_graph(
    taxi_ways: List[dict], runway_centerlines: List[dict]
) -> Tuple[List[List[float]], List[List[int]], dict]:
    """Build a snapped connected graph over OSM taxiways + runway exit/entry links."""
    cell_size = 5.0
    grid: Dict[Tuple[int, int], List[int]] = {}
    pts: List[Tuple[float, float]] = []

    def get_or_add(p: Tuple[float, float], snap_r: float = 4.5) -> int:
        gx, gy = int(math.floor(p[0] / cell_size)), int(math.floor(p[1] / cell_size))
        best_id = -1
        best_d = snap_r
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for idx in grid.get((gx + dx, gy + dy), ()):
                    d = dist(p, pts[idx])
                    if d < best_d:
                        best_d = d
                        best_id = idx
        if best_id >= 0:
            return best_id
        nid = len(pts)
        pts.append(p)
        grid.setdefault((gx, gy), []).append(nid)
        return nid

    adj_set: Dict[int, set] = {}

    def add_edge(u: int, v: int) -> None:
        if u == v:
            return
        adj_set.setdefault(u, set()).add(v)
        adj_set.setdefault(v, set()).add(u)

    for tw in taxi_ways:
        wpts = tw["raw_pts"]
        if len(wpts) < 2:
            continue
        prev = get_or_add(wpts[0])
        for p in wpts[1:]:
            cur = get_or_add(p)
            add_edge(prev, cur)
            prev = cur

    # Also bridge near-touching endpoints (within 10m) on degree-1 dead ends that connect to taxiways
    for i in range(len(pts)):
        if len(adj_set.get(i, ())) <= 1:
            pi = pts[i]
            gx, gy = int(math.floor(pi[0] / cell_size)), int(math.floor(pi[1] / cell_size))
            best_j = -1
            best_d = 11.0
            for dx in (-2, -1, 0, 1, 2):
                for dy in (-2, -1, 0, 1, 2):
                    for j in grid.get((gx + dx, gy + dy), ()):
                        if j == i or j in adj_set.get(i, ()):
                            continue
                        d = dist(pi, pts[j])
                        if d < best_d:
                            best_d = d
                            best_j = j
            if best_j >= 0:
                add_edge(i, best_j)

    # Find largest connected component
    visited = set()
    best_comp: set = set()
    for start in range(len(pts)):
        if start in visited or start not in adj_set:
            continue
        comp = set()
        q = deque([start])
        visited.add(start)
        while q:
            u = q.popleft()
            comp.add(u)
            for v in adj_set.get(u, ()):
                if v not in visited:
                    visited.add(v)
                    q.append(v)
        if len(comp) > len(best_comp):
            best_comp = comp

    remap = {}
    out_pts: List[List[float]] = []
    for old_id in sorted(best_comp):
        remap[old_id] = len(out_pts)
        out_pts.append([rnd(pts[old_id][0], 0.5), rnd(pts[old_id][1], 0.5)])

    out_adj: List[List[int]] = [[] for _ in range(len(out_pts))]
    for old_id in sorted(best_comp):
        ni = remap[old_id]
        out_adj[ni] = sorted(remap[v] for v in adj_set[old_id] if v in best_comp)

    def nearest_node(target: Tuple[float, float], max_d: float = 220.0) -> Optional[int]:
        best_i = None
        best_dist = max_d
        for idx, p in enumerate(out_pts):
            d = math.hypot(p[0] - target[0], p[1] - target[1])
            if d < best_dist:
                best_dist = d
                best_i = idx
        return best_i

    # Identify runway entry holding nodes & rapid-exit nodes near each runway
    rwy_nodes: dict = {}
    for rw in runway_centerlines:
        name = rw["name"]
        wx, wy = rw["west"]
        ex, ey = rw["east"]
        # Holding points sit just beside runway ends (~100-180m inward from threshold, ~85m offset toward CTA)
        y_off = -85.0 if name == "09L/27R" else 85.0
        west_hold = nearest_node((wx + 120.0, wy + y_off), 280.0)
        east_hold = nearest_node((ex - 120.0, ey + y_off), 280.0)

        # Exit nodes along the runway (roughly 1200m-2700m past threshold in landing direction)
        west_exits = []
        east_exits = []
        for frac in (0.35, 0.52, 0.68):
            # Landing 27 (East -> West) exits in western half
            px_w = ex - frac * (ex - wx)
            py_w = ey + frac * (wy - ey) + y_off
            ni_w = nearest_node((px_w, py_w), 240.0)
            if ni_w is not None and ni_w not in west_exits:
                west_exits.append(ni_w)
            # Landing 09 (West -> East) exits in eastern half
            px_e = wx + frac * (ex - wx)
            py_e = wy + frac * (ey - wy) + y_off
            ni_e = nearest_node((px_e, py_e), 240.0)
            if ni_e is not None and ni_e not in east_exits:
                east_exits.append(ni_e)

        rwy_nodes[name] = {
            "westHold": west_hold,
            "eastHold": east_hold,
            "westExits": west_exits,
            "eastExits": east_exits,
        }

    return out_pts, out_adj, rwy_nodes


def precompute_airfield_lights(
    taxi_ways: List[dict],
    runways: List[dict],
    buildings: List[dict],
    aprons: List[List[List[float]]],
    stands: List[dict],
) -> dict:
    """Precompute taxiway blue edge lights, green centerline lights, stopbars, and apron floods."""
    twy_edge: List[List[float]] = []
    twy_center: List[List[float]] = []
    stopbars: List[List[float]] = []

    def near_runway(x: float, y: float, pad: float = 34.0) -> bool:
        for rw in runways:
            wx, wy = rw["west"]
            ex, ey = rw["east"]
            dx, dy = ex - wx, ey - wy
            L2 = dx * dx + dy * dy
            t = max(0.0, min(1.0, ((x - wx) * dx + (y - wy) * dy) / L2))
            px, py = wx + t * dx, wy + t * dy
            if math.hypot(x - px, y - py) < pad:
                return True
        return False

    # Building bounding boxes for fast pruning of edge lights inside buildings
    b_boxes = []
    for b in buildings:
        if b.get("cat") == "tank":
            continue
        pts = b["pts"]
        b_boxes.append(
            (
                min(p[0] for p in pts) - 6,
                max(p[0] for p in pts) + 6,
                min(p[1] for p in pts) - 6,
                max(p[1] for p in pts) + 6,
            )
        )

    def near_building(x: float, y: float) -> bool:
        for x0, x1, y0, y1 in b_boxes:
            if x0 <= x <= x1 and y0 <= y <= y1:
                return True
        return False

    # Spatial hash to keep blue edge lights crisp & uncluttered (min 18m spacing)
    edge_cell = 18.0
    edge_seen = set()

    for tw in taxi_ways:
        if tw["kind"] == "taxilane":
            continue
        pts = tw["raw_pts"]
        accum = 0.0
        for i in range(len(pts) - 1):
            ax, ay = pts[i]
            bx, by = pts[i + 1]
            seg = math.hypot(bx - ax, by - ay)
            if seg < 2.0:
                continue
            ux, uy = (bx - ax) / seg, (by - ay) / seg
            nx, ny = -uy, ux
            s = 12.0 if accum == 0.0 else (28.0 - (accum % 28.0))
            while s < seg - 4.0:
                cx, cy = ax + ux * s, ay + uy * s
                if not near_runway(cx, cy, 30.0):
                    twy_center.append([rnd(cx, 0.5), rnd(cy, 0.5)])
                    for side in (-12.5, 12.5):
                        lx, ly = cx + nx * side, cy + ny * side
                        if near_runway(lx, ly, 32.0) or near_building(lx, ly):
                            continue
                        key = (int(lx // edge_cell), int(ly // edge_cell))
                        if key not in edge_seen:
                            edge_seen.add(key)
                            twy_edge.append([rnd(lx, 0.5), rnd(ly, 0.5)])
                s += 28.0
            accum += seg

    # Red holding stopbars near runway thresholds/entrances + stand red markers
    for rw in runways:
        wx, wy = rw["west"]
        ex, ey = rw["east"]
        y_sign = -1.0 if rw["name"] == "09L/27R" else 1.0
        for hx in (wx + 120.0, ex - 120.0, wx + 1350.0, ex - 1350.0):
            stopbars.append([rnd(hx, 0.5), rnd(wy + y_sign * 78.0, 0.5), 0.0])

    for st in stands[::2]:
        stopbars.append([st["x"], st["y"], round(st["hdg"], 2)])

    # Warm apron floodlights around terminal buildings & stands
    floods: List[List[float]] = []
    flood_grid = set()
    for st in stands:
        key = (int(st["x"] // 155), int(st["y"] // 155))
        if key not in flood_grid:
            flood_grid.add(key)
            floods.append([rnd(st["x"], 1.0), rnd(st["y"], 1.0), 145])

    return {
        "twyEdge": twy_edge,
        "twyCenter": twy_center,
        "stopbars": stopbars,
        "floods": floods,
    }


def extract_continuous_routes(ways_list: List[List[Tuple[float, float]]], min_len: float = 900.0) -> List[List[List[float]]]:
    """Stitch connected road/rail ways into long smooth continuous polylines for moving traffic."""
    segs = [list(w) for w in ways_list if len(w) >= 2]
    routes: List[List[Tuple[float, float]]] = []
    used = [False] * len(segs)

    for i in range(len(segs)):
        if used[i]:
            continue
        used[i] = True
        cur = list(segs[i])
        grew = True
        while grew:
            grew = False
            for j in range(len(segs)):
                if used[j]:
                    continue
                s = segs[j]
                # Check directional continuity so we don't turn onto side ramps abruptly
                if dist(cur[-1], s[0]) < 8.0:
                    cur.extend(s[1:])
                    used[j] = True
                    grew = True
                elif dist(cur[-1], s[-1]) < 8.0:
                    cur.extend(list(reversed(s))[1:])
                    used[j] = True
                    grew = True
                elif dist(cur[0], s[-1]) < 8.0:
                    cur = s[:-1] + cur
                    used[j] = True
                    grew = True
                elif dist(cur[0], s[0]) < 8.0:
                    cur = list(reversed(s))[:-1] + cur
                    used[j] = True
                    grew = True
        total = sum(dist(cur[k], cur[k + 1]) for k in range(len(cur) - 1))
        if total >= min_len:
            simp = dp_simplify(cur, 4.0)
            routes.append(simp)

    # Sort longest first and cap to top 24 routes
    routes.sort(key=lambda r: sum(dist(r[k], r[k + 1]) for k in range(len(r) - 1)), reverse=True)
    return [[pt_r(p, 1.0) for p in r] for r in routes[:24]]


def main() -> int:
    print("Fetching Heathrow OSM 0.6 map tiles...")
    all_files: List[Path] = []
    dlon = (LON_MAX - LON_MIN) / GRID_COLS
    dlat = (LAT_MAX - LAT_MIN) / GRID_ROWS
    for r in range(GRID_ROWS):
        for c in range(GRID_COLS):
            l0 = LON_MIN + c * dlon
            l1 = l0 + dlon
            a0 = LAT_MIN + r * dlat
            a1 = a0 + dlat
            all_files.extend(fetch_tile(l0, a0, l1, a1, f"{r}_{c}"))

    print(f"Parsing {len(all_files)} OSM XML tiles...")
    nodes, ways, rels = parse_osm_files(all_files)
    print(f"Loaded {len(nodes)} nodes, {len(ways)} ways, {len(rels)} relations")

    # 1. Runways (use exact OSM runway ways if present, supplemented with accurate EGLL threshold specs)
    osm_runways: List[Tuple[str, List[Tuple[float, float]]]] = []
    for w in ways.values():
        if w["tags"].get("aeroway") == "runway":
            pts = way_pts(w["nds"], nodes)
            if pts and len(pts) >= 2:
                osm_runways.append((w["tags"].get("ref", ""), pts))

    # Official EGLL runway endpoints projected via proj(), snapped to OSM runway centerline Y if found
    north_w = proj(51.477500, -0.484980)
    north_e = proj(51.477680, -0.433300)
    south_w = proj(51.464800, -0.482320)
    south_e = proj(51.464980, -0.434220)
    for ref, pts in osm_runways:
        cy = sum(p[1] for p in pts) / len(pts)
        min_x = min(p[0] for p in pts)
        max_x = max(p[0] for p in pts)
        if max_x - min_x > 2500:
            if cy > 0:
                north_w = (min_x, pts[0][1] if pts[0][0] < pts[-1][0] else pts[-1][1])
                north_e = (max_x, pts[-1][1] if pts[0][0] < pts[-1][0] else pts[0][1])
            else:
                south_w = (min_x, pts[0][1] if pts[0][0] < pts[-1][0] else pts[-1][1])
                south_e = (max_x, pts[-1][1] if pts[0][0] < pts[-1][0] else pts[0][1])

    runways = [
        {
            "name": "09L/27R",
            "label": "Northern Runway",
            "westRef": "09L",
            "eastRef": "27R",
            "west": pt_r(north_w, 0.5),
            "east": pt_r(north_e, 0.5),
            "length": 3901,
            "width": 50,
            "dispWest": 307,
            "dispEast": 0,
        },
        {
            "name": "09R/27L",
            "label": "Southern Runway",
            "westRef": "09R",
            "eastRef": "27L",
            "west": pt_r(south_w, 0.5),
            "east": pt_r(south_e, 0.5),
            "length": 3658,
            "width": 50,
            "dispWest": 308,
            "dispEast": 0,
        },
    ]

    # 2. Aprons, Taxiways, Jetways
    aprons: List[List[List[float]]] = []
    taxiways_raw: List[dict] = []
    jetways: List[List[List[float]]] = []

    for w in ways.values():
        t = w["tags"]
        ae = t.get("aeroway")
        if not ae:
            continue
        pts = way_pts(w["nds"], nodes)
        if not pts or len(pts) < 2 or not bbox_intersects_circle(pts, KEEP_RADIUS):
            continue
        if ae == "apron" and len(pts) >= 4:
            simp = dp_simplify(pts, 1.8)
            if len(simp) >= 4:
                aprons.append([pt_r(p, 0.5) for p in simp[:-1]])
        elif ae in ("taxiway", "taxilane"):
            simp = dp_simplify(pts, 1.2)
            taxiways_raw.append(
                {
                    "raw_pts": pts,
                    "pts": [pt_r(p, 0.5) for p in simp],
                    "w": 23 if ae == "taxiway" else 14,
                    "ref": t.get("ref", ""),
                    "kind": ae,
                }
            )
        elif ae == "jet_bridge":
            jetways.append([pt_r(p, 0.5) for p in dp_simplify(pts, 1.0)])

    # Check multipolygon aprons in relations
    for rel in rels.values():
        t = rel["tags"]
        if t.get("type") == "multipolygon" and t.get("aeroway") == "apron":
            outer_segs = []
            for m in rel["members"]:
                if m["type"] == "way" and m["role"] in ("outer", ""):
                    w = ways.get(m["ref"])
                    if w:
                        p = way_pts(w["nds"], nodes)
                        if p:
                            outer_segs.append(p)
            for ring in stitch_rings(outer_segs):
                if bbox_intersects_circle(ring, KEEP_RADIUS):
                    simp = dp_simplify(ring, 1.8)
                    if len(simp) >= 4:
                        aprons.append([pt_r(p, 0.5) for p in simp[:-1]])

    # 3. Taxi graph
    tg_pts, tg_adj, rwy_nodes = build_taxi_graph(taxiways_raw, runways)

    # 4. Stands / Parking positions (snapped to taxiGraph)
    raw_stands: List[dict] = []
    for nid, (lat, lon, tags) in nodes.items():
        if tags.get("aeroway") in ("parking_position", "gate"):
            p = proj(lat, lon)
            if math.hypot(p[0], p[1]) > 3900:
                continue
            ref = tags.get("ref", "")
            raw_stands.append({"x": p[0], "y": p[1], "ref": ref})

    # Also check parking_position ways (polygons or taxilines ending at stands)
    for w in ways.values():
        if w["tags"].get("aeroway") == "parking_position":
            pts = way_pts(w["nds"], nodes)
            if pts and len(pts) >= 2:
                # Use last point or centroid
                p = pts[-1] if dist(pts[0], pts[-1]) > 2.0 else poly_centroid(pts)
                if math.hypot(p[0], p[1]) <= 3900:
                    hdg = 0.0
                    if len(pts) >= 2 and dist(pts[0], pts[-1]) > 2.0:
                        dx, dy = pts[-1][0] - pts[-2][0], pts[-1][1] - pts[-2][1]
                        hdg = (math.degrees(math.atan2(dx, dy))) % 360.0
                    raw_stands.append(
                        {"x": p[0], "y": p[1], "ref": w["tags"].get("ref", ""), "hdg": hdg}
                    )

    # Deduplicate stands closer than 30m and snap to reachable taxiGraph node,
    # balancing across all Heathrow terminals (T5A, T5B, T5C, T2, T3, T4, Cargo).
    stands: List[dict] = []
    term_counts_sel: Dict[str, int] = {}
    term_caps = {"T5A": 18, "T5B": 16, "T5C": 14, "T2": 22, "T3": 22, "T4": 18, "Cargo": 12}
    raw_stands.sort(key=lambda s: (0 if s["ref"] else 1, s["ref"]))
    for st in raw_stands:
        sx, sy = st["x"], st["y"]
        term = classify_terminal(sx, sy)
        if term_counts_sel.get(term, 0) >= term_caps.get(term, 18):
            continue
        if any(math.hypot(sx - o["x"], sy - o["y"]) < 36.0 for o in stands):
            continue
        # Find nearest taxiGraph node within 160m
        best_node = None
        best_d = 165.0
        for idx, gp in enumerate(tg_pts):
            d = math.hypot(gp[0] - sx, gp[1] - sy)
            if d < best_d:
                best_d = d
                best_node = idx
        if best_node is None:
            continue
        # Default nose-in heading pointing from taxiGraph node toward stand
        hdg = st.get("hdg")
        if hdg is None:
            gx, gy = tg_pts[best_node]
            if math.hypot(sx - gx, sy - gy) > 3.0:
                hdg = math.degrees(math.atan2(sx - gx, sy - gy)) % 360.0
            else:
                hdg = 270.0 if sx < 0 else 90.0
        ref = st["ref"] or f"{len(stands) + 101}"
        stands.append(
            {
                "ref": ref[:6],
                "term": term,
                "x": rnd(sx, 0.5),
                "y": rnd(sy, 0.5),
                "hdg": round(hdg, 1),
                "node": best_node,
            }
        )
        term_counts_sel[term] = term_counts_sel.get(term, 0) + 1

    # 5. Buildings (terminals, control tower, hangars, fuel tanks, surrounding)
    buildings: List[dict] = []
    seen_way_ids = set()

    def process_building(pts: List[Tuple[float, float]], tags: dict) -> None:
        if len(pts) < 4 or not bbox_intersects_circle(pts, KEEP_RADIUS):
            return
        cx, cy = poly_centroid(pts)
        if math.hypot(cx, cy) > 4550:
            return
        area = abs(poly_area(pts))
        if area < 24.0:
            return

        ae = tags.get("aeroway", "")
        mm = tags.get("man_made", "")
        btag = tags.get("building", "")
        name = tags.get("name", "")

        # Special fuel tanks (cylinders)
        if mm == "storage_tank" or btag == "storage_tank" or tags.get("content") == "fuel":
            r = math.sqrt(area / math.pi)
            if 4.0 <= r <= 35.0:
                buildings.append(
                    {
                        "cat": "tank",
                        "cx": rnd(cx, 0.5),
                        "cy": rnd(cy, 0.5),
                        "r": round(r, 1),
                        "h": parse_height(tags, 14.0),
                    }
                )
                return

        simp = dp_simplify(pts, 1.5)
        if len(simp) < 4:
            return
        ring = [pt_r(p, 0.5) for p in simp[:-1]]

        # Heathrow Control Tower detection (center ~ (-510, +200), height ~87m)
        is_tower = (
            ae == "control_tower"
            or "control tower" in name.lower()
            or (abs(cx - (-500)) < 180 and abs(cy - 180) < 180 and area < 1600 and parse_height(tags, 0) > 25)
        )
        if is_tower:
            buildings.append({"cat": "tower", "pts": ring, "cx": rnd(cx, 0.5), "cy": rnd(cy, 0.5), "h": 87.0})
            return

        cat = "building"
        h = parse_height(tags, 9.0)
        if ae == "terminal" or btag == "terminal" or "terminal" in name.lower():
            if cx < -1950 and abs(cy) < 600:
                cat = "terminal_t5"
                h = max(h, 36.0)
            else:
                cat = "terminal"
                h = max(h, 24.0)
        elif ae == "hangar" or btag == "hangar" or "hangar" in name.lower():
            cat = "hangar"
            h = max(h, 21.0)
        elif btag in ("industrial", "warehouse", "commercial"):
            h = parse_height(tags, 12.0)

        # Keep outer residential buildings leaner outside the airport perimeter for crisp 60fps rendering
        if math.hypot(cx, cy) > 2100 and area < 280 and cat == "building":
            return

        buildings.append({"cat": cat, "pts": ring, "cx": rnd(cx, 0.5), "cy": rnd(cy, 0.5), "h": round(h, 1)})

    for wid, w in ways.items():
        t = w["tags"]
        if t.get("building") or t.get("aeroway") in ("terminal", "hangar", "control_tower") or t.get("man_made") == "storage_tank":
            pts = way_pts(w["nds"], nodes)
            if pts:
                process_building(pts, t)
                seen_way_ids.add(wid)

    for rel in rels.values():
        t = rel["tags"]
        if t.get("type") == "multipolygon" and (t.get("building") or t.get("aeroway") in ("terminal", "hangar")):
            outer_segs = []
            for m in rel["members"]:
                if m["type"] == "way" and m["role"] in ("outer", ""):
                    w = ways.get(m["ref"])
                    if w:
                        p = way_pts(w["nds"], nodes)
                        if p:
                            outer_segs.append(p)
            for ring in stitch_rings(outer_segs):
                process_building(ring, t)

    # Guarantee Heathrow Control Tower exists even if tagged uniquely in OSM
    if not any(b["cat"] == "tower" for b in buildings):
        tx, ty = proj(51.47182, -0.46160)
        buildings.append(
            {
                "cat": "tower",
                "cx": rnd(tx, 0.5),
                "cy": rnd(ty, 0.5),
                "pts": [
                    [rnd(tx - 10, 0.5), rnd(ty - 10, 0.5)],
                    [rnd(tx + 10, 0.5), rnd(ty - 10, 0.5)],
                    [rnd(tx + 10, 0.5), rnd(ty + 10, 0.5)],
                    [rnd(tx - 10, 0.5), rnd(ty + 10, 0.5)],
                ],
                "h": 87.0,
            }
        )

    # 6. Water bodies & waterways
    water_polys: List[List[List[float]]] = []
    water_lines: List[dict] = []

    for w in ways.values():
        t = w["tags"]
        nat = t.get("natural", "")
        lu = t.get("landuse", "")
        ww = t.get("waterway", "")
        pts = way_pts(w["nds"], nodes)
        if not pts or len(pts) < 2 or not bbox_intersects_circle(pts, KEEP_RADIUS):
            continue
        if (nat == "water" or lu == "reservoir" or t.get("water") == "reservoir") and len(pts) >= 4 and dist(pts[0], pts[-1]) < 5.0:
            simp = dp_simplify(pts, 4.0)
            if len(simp) >= 4 and abs(poly_area(simp)) > 150:
                water_polys.append([pt_r(p, 1.0) for p in simp[:-1]])
        elif ww in ("river", "canal", "stream"):
            simp = dp_simplify(pts, 4.0)
            water_lines.append({"pts": [pt_r(p, 1.0) for p in simp], "w": 16 if ww in ("river", "canal") else 6})

    for rel in rels.values():
        t = rel["tags"]
        if t.get("type") == "multipolygon" and (t.get("natural") == "water" or t.get("landuse") == "reservoir"):
            outer_segs = []
            for m in rel["members"]:
                if m["type"] == "way" and m["role"] in ("outer", ""):
                    w = ways.get(m["ref"])
                    if w:
                        p = way_pts(w["nds"], nodes)
                        if p:
                            outer_segs.append(p)
            for ring in stitch_rings(outer_segs):
                if bbox_intersects_circle(ring, KEEP_RADIUS) and abs(poly_area(ring)) > 200:
                    simp = dp_simplify(ring, 5.0)
                    if len(simp) >= 4:
                        water_polys.append([pt_r(p, 1.0) for p in simp[:-1]])

    # 7. Patchwork Landuse / Greenery
    land_polys: List[dict] = []
    green_vals = {"farmland", "meadow", "grass", "orchard", "allotments", "recreation_ground", "village_green"}
    wood_vals = {"forest", "wood", "scrub", "park", "heath"}
    urban_vals = {"residential", "industrial", "commercial", "retail"}

    def add_land(ring: List[Tuple[float, float]], kind: str) -> None:
        if len(ring) < 4 or not bbox_intersects_circle(ring, KEEP_RADIUS):
            return
        if abs(poly_area(ring)) < 400:
            return
        simp = dp_simplify(ring, 5.0)
        if len(simp) >= 4:
            land_polys.append({"k": kind, "pts": [pt_r(p, 1.0) for p in simp[:-1]]})

    for w in ways.values():
        t = w["tags"]
        val = t.get("landuse") or t.get("natural") or t.get("leisure") or ""
        kind = None
        if val in ("farmland", "allotments", "orchard"):
            kind = "field"
        elif val in green_vals:
            kind = "grass"
        elif val in wood_vals:
            kind = "wood"
        elif val in urban_vals:
            kind = "urban"
        if not kind:
            continue
        pts = way_pts(w["nds"], nodes)
        if pts and dist(pts[0], pts[-1]) < 5.0:
            add_land(pts, kind)

    for rel in rels.values():
        t = rel["tags"]
        if t.get("type") != "multipolygon":
            continue
        val = t.get("landuse") or t.get("natural") or t.get("leisure") or ""
        kind = "field" if val == "farmland" else ("grass" if val in green_vals else ("wood" if val in wood_vals else ("urban" if val in urban_vals else None)))
        if not kind:
            continue
        outer_segs = []
        for m in rel["members"]:
            if m["type"] == "way" and m["role"] in ("outer", ""):
                w = ways.get(m["ref"])
                if w:
                    p = way_pts(w["nds"], nodes)
                    if p:
                        outer_segs.append(p)
        for ring in stitch_rings(outer_segs):
            add_land(ring, kind)

    # 8. Roads, Car Routes & Rail
    roads: List[dict] = []
    car_candidate_segs: List[List[Tuple[float, float]]] = []
    rail: List[List[List[float]]] = []
    rail_segs: List[List[Tuple[float, float]]] = []

    road_widths = {
        "motorway": 16,
        "motorway_link": 10,
        "trunk": 14,
        "trunk_link": 9,
        "primary": 11,
        "primary_link": 8,
        "secondary": 9,
        "tertiary": 7,
    }
    for w in ways.values():
        t = w["tags"]
        hw = t.get("highway")
        rw = t.get("railway")
        pts = way_pts(w["nds"], nodes)
        if not pts or len(pts) < 2 or not bbox_intersects_circle(pts, KEEP_RADIUS):
            continue
        if hw in road_widths and t.get("tunnel") != "yes" and t.get("layer") != "-1":
            simp = dp_simplify(pts, 3.0)
            roads.append({"pts": [pt_r(p, 1.0) for p in simp], "w": road_widths[hw], "cls": hw})
            if hw in ("motorway", "trunk", "primary"):
                car_candidate_segs.append(pts)
        elif rw == "rail" and t.get("tunnel") != "yes" and t.get("layer") not in ("-1", "-2"):
            simp = dp_simplify(pts, 3.0)
            rail.append([pt_r(p, 1.0) for p in simp])
            rail_segs.append(pts)

    car_routes = extract_continuous_routes(car_candidate_segs, min_len=950.0)
    rail_routes = extract_continuous_routes(rail_segs, min_len=1200.0)

    # 9. Precompute lights
    lights = precompute_airfield_lights(taxiways_raw, runways, buildings, aprons, stands)

    # 10. Curated Landmark Labels
    labels = [
        {"text": "Terminal 5A", "x": -2280, "y": 140, "kind": "term"},
        {"text": "Terminal 5B", "x": -1910, "y": 140, "kind": "term"},
        {"text": "Terminal 5C", "x": -1600, "y": 140, "kind": "term"},
        {"text": "Terminal 3", "x": -480, "y": -110, "kind": "term"},
        {"text": "Terminal 2", "x": 160, "y": -20, "kind": "term"},
        {"text": "Terminal 4", "x": 450, "y": -1140, "kind": "term"},
        {"text": "Control Tower", "x": -505, "y": 215, "kind": "tower"},
        {"text": "Cargo Centre", "x": -1000, "y": -980, "kind": "area"},
        {"text": "09L / 27R (Northern)", "x": -350, "y": 935, "kind": "rwy"},
        {"text": "09R / 27L (Southern)", "x": -350, "y": -510, "kind": "rwy"},
    ]

    # Strip raw_pts from taxiways before serializing
    taxiways_out = [{"pts": tw["pts"], "w": tw["w"], "kind": tw["kind"]} for tw in taxiways_raw]

    dataset = {
        "meta": {"lat0": LAT0, "lon0": LON0, "radius": int(RADIUS)},
        "runways": runways,
        "aprons": aprons,
        "taxiways": taxiways_out,
        "jetways": jetways,
        "stands": stands,
        "taxiGraph": {"pts": tg_pts, "adj": tg_adj, "rwyNodes": rwy_nodes},
        "buildings": buildings,
        "waterPolys": water_polys,
        "waterLines": water_lines,
        "land": land_polys,
        "roads": roads,
        "rail": rail,
        "carRoutes": car_routes,
        "railRoutes": rail_routes,
        "lights": lights,
        "labels": labels,
    }

    js_text = "window.HEATHROW_DATA = " + json.dumps(dataset, separators=(",", ":")) + ";\n"
    OUT_PATH.write_text(js_text, encoding="utf-8")

    # Verification summary
    term_counts: Dict[str, int] = {}
    for s in stands:
        term_counts[s["term"]] = term_counts.get(s["term"], 0) + 1

    # Verify BFS reachability from stands to runways
    reachable = 0
    north_hold = rwy_nodes["09L/27R"]["eastHold"]
    south_hold = rwy_nodes["09R/27L"]["eastHold"]
    if north_hold is not None and south_hold is not None:
        comp = set()
        q = deque([north_hold])
        comp.add(north_hold)
        while q:
            u = q.popleft()
            for v in tg_adj[u]:
                if v not in comp:
                    comp.add(v)
                    q.append(v)
        reachable = sum(1 for s in stands if s["node"] in comp)
        both_rwy = south_hold in comp
    else:
        both_rwy = False

    print("\n=== Heathrow data.js compiled ===")
    print(f"File size:    {OUT_PATH.stat().st_size / 1024:.1f} KB")
    print(f"Runways:      {len(runways)}")
    print(f"Aprons:       {len(aprons)}")
    print(f"Taxiways:     {len(taxiways_out)}  (graph nodes: {len(tg_pts)})")
    print(f"Jetways:      {len(jetways)}")
    print(f"Stands:       {len(stands)}  by terminal: {term_counts}")
    print(f"Routed OK:    {reachable}/{len(stands)} stands reach both runways: {both_rwy}")
    print(f"Buildings:    {len(buildings)}")
    print(f"Water polys:  {len(water_polys)}, waterways: {len(water_lines)}")
    print(f"Land polys:   {len(land_polys)}")
    print(f"Roads:        {len(roads)}, carRoutes: {len(car_routes)}, railRoutes: {len(rail_routes)}")
    print(
        f"Lights:       twyEdge={len(lights['twyEdge'])}, twyCenter={len(lights['twyCenter'])}, "
        f"stopbars={len(lights['stopbars'])}, floods={len(lights['floods'])}"
    )

    if len(stands) < 40 or reachable < 40 or not both_rwy:
        print("WARNING: Low stand/runway graph connectivity!", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
