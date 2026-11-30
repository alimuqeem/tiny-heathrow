#!/usr/bin/env python3
"""Generate 32-heading 3D-shaded aircraft sprite sheets, livery tint masks,
ground shadow sheets, and 3/4 isometric detail card renders for Tiny Heathrow.

Run via:
  uv run --with numpy --with pillow python scripts/generate_planes.py
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import List, Tuple

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "planes"

TILT = 0.70
Z_SCALE = 0.78
PPM = 6.0  # pixels per meter for sprite sheets
COLS = 8
ROWS = 4
N_HEADINGS = 32  # 11.25 deg increments

# Mask colors encoded into mask texture channels:
# (0,0,0,0) = unpainted white/metallic fuselage/wings
# (255,0,0,255) = Primary livery (tailfin + engine cowlings + winglet tips)
# (0,255,0,255) = Secondary livery (fuselage belly / cheatline)
# (0,0,255,255) = Dark trim / cockpit / intake accents (rendered directly in base albedo too)


class MeshBuilder:
    def __init__(self) -> None:
        self.verts: List[Tuple[float, float, float]] = []
        self.tris: List[Tuple[int, int, int, Tuple[float, float, float], Tuple[float, float, float], float]] = []

    def add_vert(self, x: float, y: float, z: float) -> int:
        # Local aircraft coords: +x = forward (nose), +y = port (left), +z = up
        self.verts.append((float(x), float(y), float(z)))
        return len(self.verts) - 1

    def add_tri(
        self,
        a: int,
        b: int,
        c: int,
        albedo: Tuple[float, float, float],
        mask: Tuple[float, float, float] = (0.0, 0.0, 0.0),
        spec: float = 0.25,
    ) -> None:
        self.tris.append((a, b, c, albedo, mask, spec))

    def add_quad(
        self,
        a: int,
        b: int,
        c: int,
        d: int,
        albedo: Tuple[float, float, float],
        mask: Tuple[float, float, float] = (0.0, 0.0, 0.0),
        spec: float = 0.25,
    ) -> None:
        self.add_tri(a, b, c, albedo, mask, spec)
        self.add_tri(a, c, d, albedo, mask, spec)

    def add_loft(
        self,
        stations: List[Tuple[float, float, float, float, float]],
        n_ring: int = 16,
        albedo_fn=None,
        mask_fn=None,
        spec: float = 0.35,
        cap_ends: bool = True,
    ) -> None:
        """Loft elliptical cross-sections: (x, z_center, ry, rz, belly_z_bias)."""
        rings: List[List[int]] = []
        for x, zc, ry, rz in stations:
            ring = []
            for k in range(n_ring):
                ang = 2.0 * math.pi * k / n_ring
                y = ry * math.cos(ang)
                z = zc + rz * math.sin(ang)
                ring.append(self.add_vert(x, y, z))
            rings.append(ring)

        for i in range(len(stations) - 1):
            r0 = rings[i]
            r1 = rings[i + 1]
            x_mid = 0.5 * (stations[i][0] + stations[i + 1][0])
            for k in range(n_ring):
                kn = (k + 1) % n_ring
                ang_mid = 2.0 * math.pi * (k + 0.5) / n_ring
                alb = albedo_fn(x_mid, ang_mid, i) if albedo_fn else (0.94, 0.95, 0.97)
                msk = mask_fn(x_mid, ang_mid, i) if mask_fn else (0.0, 0.0, 0.0)
                self.add_quad(r0[k], r1[k], r1[kn], r0[kn], alb, msk, spec)

        if cap_ends and len(stations) >= 2:
            c0 = self.add_vert(stations[0][0] - 0.15, 0.0, stations[0][1])
            c1 = self.add_vert(stations[-1][0] + 0.15, 0.0, stations[-1][1])
            for k in range(n_ring):
                kn = (k + 1) % n_ring
                self.add_tri(c0, rings[0][kn], rings[0][k], (0.92, 0.93, 0.95), (0.0, 0.0, 0.0), spec)
                self.add_tri(c1, rings[-1][k], rings[-1][kn], (0.92, 0.93, 0.95), (0.0, 0.0, 0.0), spec)

    def add_airfoil_pair(
        self,
        root_x: float,
        root_y: float,
        root_z: float,
        root_c: float,
        tip_x: float,
        tip_y: float,
        tip_z: float,
        tip_c: float,
        thick: float = 0.55,
        albedo_top: Tuple[float, float, float] = (0.87, 0.89, 0.92),
        albedo_bot: Tuple[float, float, float] = (0.76, 0.79, 0.83),
        mask_tip: Tuple[float, float, float] = (0.0, 0.0, 0.0),
        winglet_h: float = 0.0,
        splits: int = 3,
    ) -> None:
        """Build mirrored port & starboard swept 3D wings with thickness & optional winglets."""
        for side in (-1.0, 1.0):
            # Build spans with intermediate chord stations for smooth shading
            stations = []
            for s in range(splits + 1):
                t = s / splits
                x_le = root_x + (tip_x - root_x) * t
                y = side * (root_y + (tip_y - root_y) * t)
                z = root_z + (tip_z - root_z) * t
                c = root_c + (tip_c - root_c) * t
                th = thick * (1.0 - 0.65 * t) * (c / max(0.5, root_c))
                # 4 points around airfoil: LE, TopMid, TE, BotMid
                p_le = self.add_vert(x_le, y, z)
                p_top = self.add_vert(x_le - 0.35 * c, y, z + 0.58 * th)
                p_te = self.add_vert(x_le - c, y, z)
                p_bot = self.add_vert(x_le - 0.35 * c, y, z - 0.38 * th)
                stations.append((p_le, p_top, p_te, p_bot))

            for s in range(splits):
                a = stations[s]
                b = stations[s + 1]
                # Leading edge subtle grey strip, upper wing clean light metallic, lower shaded
                self.add_quad(a[0], b[0], b[1], a[1], (0.83, 0.85, 0.88), (0.0, 0.0, 0.0), 0.3)
                self.add_quad(a[1], b[1], b[2], a[2], albedo_top, (0.0, 0.0, 0.0), 0.25)
                self.add_quad(a[2], b[2], b[3], a[3], albedo_bot, (0.0, 0.0, 0.0), 0.15)
                self.add_quad(a[3], b[3], b[0], a[0], albedo_bot, (0.0, 0.0, 0.0), 0.15)

            # Tip cap or winglet
            tip = stations[-1]
            if winglet_h > 0.1:
                wl_x_le = tip_x - 0.35 * tip_c
                wl_y = side * (tip_y + 0.18 * winglet_h)
                wl_z = tip_z + winglet_h
                wl_c = 0.62 * tip_c
                w_le = self.add_vert(wl_x_le, wl_y, wl_z)
                w_te = self.add_vert(wl_x_le - wl_c, wl_y, wl_z)
                self.add_quad(tip[0], w_le, w_te, tip[2], (0.90, 0.91, 0.94), mask_tip, 0.25)
                self.add_quad(tip[2], w_te, w_le, tip[0], (0.82, 0.84, 0.88), mask_tip, 0.20)
            else:
                self.add_tri(tip[0], tip[1], tip[2], albedo_top, (0.0, 0.0, 0.0), 0.2)
                self.add_tri(tip[0], tip[2], tip[3], albedo_bot, (0.0, 0.0, 0.0), 0.15)

    def add_tailfin(
        self,
        root_x: float,
        root_z: float,
        root_c: float,
        tip_x: float,
        tip_z: float,
        tip_c: float,
        thick: float = 0.35,
    ) -> None:
        """Build 3D vertical stabilizer tinted by primary livery mask."""
        r_le = self.add_vert(root_x, 0.0, root_z)
        r_te = self.add_vert(root_x - root_c, 0.0, root_z)
        r_ml = self.add_vert(root_x - 0.35 * root_c, thick, root_z)
        r_mr = self.add_vert(root_x - 0.35 * root_c, -thick, root_z)

        t_le = self.add_vert(tip_x, 0.0, tip_z)
        t_te = self.add_vert(tip_x - tip_c, 0.0, tip_z)
        t_ml = self.add_vert(tip_x - 0.35 * tip_c, thick * 0.45, tip_z)
        t_mr = self.add_vert(tip_x - 0.35 * tip_c, -thick * 0.45, tip_z)

        col = (0.88, 0.90, 0.93)
        msk = (1.0, 0.0, 0.0)
        self.add_quad(r_le, t_le, t_ml, r_ml, col, msk, 0.30)
        self.add_quad(r_ml, t_ml, t_te, r_te, col, msk, 0.30)
        self.add_quad(r_le, r_mr, t_mr, t_le, col, msk, 0.30)
        self.add_quad(r_mr, r_te, t_te, t_mr, col, msk, 0.30)
        self.add_quad(t_le, t_te, t_mr, t_ml, col, msk, 0.25)

    def add_nacelle(self, cx: float, cy: float, cz: float, length: float, rad: float, pylon: bool = True, z_wing: float = 0.0) -> None:
        """Add cylindrical turbofan cowling + dark intake core + optional underwing pylon."""
        st = [
            (cx + 0.50 * length, cz, rad * 0.72, rad * 0.72),
            (cx + 0.42 * length, cz, rad * 0.96, rad * 0.96),
            (cx + 0.05 * length, cz, rad * 1.00, rad * 1.00),
            (cx - 0.38 * length, cz, rad * 0.85, rad * 0.85),
            (cx - 0.52 * length, cz, rad * 0.58, rad * 0.58),
        ]
        # Build shifted rings around cy
        rings = []
        n_ring = 12
        for x, zc, ry, rz in st:
            ring = []
            for k in range(n_ring):
                ang = 2.0 * math.pi * k / n_ring
                ring.append(self.add_vert(x, cy + ry * math.cos(ang), zc + rz * math.sin(ang)))
            rings.append(ring)

        for i in range(len(st) - 1):
            r0, r1 = rings[i], rings[i + 1]
            # First ring = bright lip, mid = livery cowling, rear = dark exhaust
            if i == 0:
                alb, msk = (0.85, 0.87, 0.90), (0.0, 0.0, 0.0)
            elif i < 3:
                alb, msk = (0.90, 0.91, 0.94), (1.0, 0.0, 0.0)
            else:
                alb, msk = (0.38, 0.41, 0.46), (0.0, 0.0, 0.0)
            for k in range(n_ring):
                kn = (k + 1) % n_ring
                self.add_quad(r0[k], r1[k], r1[kn], r0[kn], alb, msk, 0.35)

        # Dark fan intake disc & tailcone
        c_in = self.add_vert(cx + 0.38 * length, cy, cz)
        c_out = self.add_vert(cx - 0.56 * length, cy, cz)
        for k in range(n_ring):
            kn = (k + 1) % n_ring
            self.add_tri(c_in, rings[0][kn], rings[0][k], (0.16, 0.18, 0.22), (0.0, 0.0, 0.0), 0.1)
            self.add_tri(c_out, rings[-1][k], rings[-1][kn], (0.28, 0.30, 0.34), (0.0, 0.0, 0.0), 0.2)

        if pylon and z_wing > cz:
            p0 = self.add_vert(cx + 0.25 * length, cy - 0.14 * rad, cz + 0.7 * rad)
            p1 = self.add_vert(cx - 0.35 * length, cy - 0.14 * rad, cz + 0.7 * rad)
            p2 = self.add_vert(cx - 0.20 * length, cy + 0.14 * rad, z_wing)
            p3 = self.add_vert(cx + 0.35 * length, cy + 0.14 * rad, z_wing)
            self.add_quad(p0, p1, p2, p3, (0.78, 0.80, 0.84), (0.0, 0.0, 0.0), 0.15)


def make_fuselage_stations(L: float, R: float, double_deck: bool = False) -> List[Tuple[float, float, float, float]]:
    """Create smooth aerodynamic fuselage stations from tail (-L/2) to nose (+L/2)."""
    profile = [
        (-0.50, 0.36, 0.08, 0.10),
        (-0.43, 0.26, 0.36, 0.42),
        (-0.32, 0.12, 0.72, 0.78),
        (-0.18, 0.02, 0.98, 1.02),
        (0.18, 0.00, 1.00, 1.04),
        (0.32, -0.02, 0.95, 1.00),
        (0.41, -0.10, 0.70, 0.76),
        (0.465, -0.22, 0.40, 0.44),
        (0.495, -0.32, 0.15, 0.16),
    ]
    out = []
    for fx, fz, ry, rz in profile:
        z_off = fz * R
        rz_use = rz * R
        if double_deck and -0.26 <= fx <= 0.36:
            # A380 fuller tall oval cross-section
            rz_use *= 1.24
            z_off += 0.18 * R
        out.append((fx * L, z_off, ry * R, rz_use))
    return out


def build_jetliner(L: float, S: float, R: float, quad: bool = False, regional: bool = False, bizjet: bool = False) -> MeshBuilder:
    m = MeshBuilder()
    stations = make_fuselage_stations(L, R, double_deck=quad)

    def alb_fn(x: float, ang: float, idx: int):
        # Cockpit windshield band near nose (+0.38..+0.44 L) on upper side (sin(ang) > 0.15)
        if 0.38 * L <= x <= 0.445 * L and math.sin(ang) > 0.08:
            return (0.14, 0.18, 0.24)
        # Subtle lower belly grey
        if math.sin(ang) < -0.45:
            return (0.80, 0.82, 0.86)
        return (0.95, 0.96, 0.98)

    def msk_fn(x: float, ang: float, idx: int):
        # Green mask channel on lower belly / cheatline band
        if -0.38 * L <= x <= 0.32 * L and -0.82 <= math.sin(ang) <= -0.25:
            return (0.0, 1.0, 0.0)
        return (0.0, 0.0, 0.0)

    m.add_loft(stations, n_ring=18, albedo_fn=alb_fn, mask_fn=msk_fn, spec=0.40)

    # Main swept wings
    wing_root_x = 0.08 * L if not bizjet else 0.02 * L
    wing_tip_x = -0.18 * L if not bizjet else -0.22 * L
    wing_z = -0.35 * R
    tip_z = wing_z + 0.04 * S
    wing_rc = 0.21 * L if not quad else 0.26 * L
    wing_tc = 0.065 * L
    m.add_airfoil_pair(
        root_x=wing_root_x,
        root_y=0.80 * R,
        root_z=wing_z,
        root_c=wing_rc,
        tip_x=wing_tip_x,
        tip_y=0.50 * S,
        tip_z=tip_z,
        tip_c=wing_tc,
        thick=0.52 * R,
        mask_tip=(1.0, 0.0, 0.0),
        winglet_h=0.032 * S if not quad else 0.025 * S,
        splits=3,
    )

    # Horizontal tailplanes
    h_rx = -0.37 * L
    h_tx = -0.47 * L
    h_z = 0.28 * R if not bizjet else 1.85 * R  # T-tail for bizjet!
    h_span = 0.175 * S
    m.add_airfoil_pair(
        root_x=h_rx,
        root_y=0.20 * R,
        root_z=h_z,
        root_c=0.105 * L,
        tip_x=h_tx,
        tip_y=h_span,
        tip_z=h_z + 0.02 * S,
        tip_c=0.048 * L,
        thick=0.22 * R,
        splits=2,
    )

    # Vertical tailfin
    m.add_tailfin(
        root_x=-0.31 * L,
        root_z=0.45 * R,
        root_c=0.175 * L,
        tip_x=-0.44 * L,
        tip_z=0.45 * R + (0.145 * L if not quad else 0.17 * L),
        tip_c=0.085 * L,
        thick=0.22 * R,
    )

    # Engines
    if bizjet:
        for side in (-1.0, 1.0):
            m.add_nacelle(
                cx=-0.27 * L,
                cy=side * (1.55 * R),
                cz=0.35 * R,
                length=0.16 * L,
                rad=0.44 * R,
                pylon=False,
            )
    elif quad:
        for side in (-1.0, 1.0):
            m.add_nacelle(cx=0.05 * L, cy=side * 0.19 * S, cz=wing_z - 0.55 * R, length=0.115 * L, rad=0.52 * R, z_wing=wing_z)
            m.add_nacelle(cx=-0.06 * L, cy=side * 0.34 * S, cz=wing_z - 0.32 * R, length=0.105 * L, rad=0.48 * R, z_wing=wing_z)
    else:
        eng_rad = 0.62 * R if not regional else 0.50 * R
        eng_y = 0.175 * S
        m.add_nacelle(
            cx=0.085 * L,
            cy=eng_y,
            cz=wing_z - 0.52 * R,
            length=0.135 * L,
            rad=eng_rad,
            z_wing=wing_z,
        )
        m.add_nacelle(
            cx=0.085 * L,
            cy=-eng_y,
            cz=wing_z - 0.52 * R,
            length=0.135 * L,
            rad=eng_rad,
            z_wing=wing_z,
        )
    return m


def build_turboprop(L: float, S: float, R: float) -> MeshBuilder:
    m = MeshBuilder()
    stations = make_fuselage_stations(L, R, double_deck=False)

    def alb_fn(x: float, ang: float, idx: int):
        if 0.37 * L <= x <= 0.44 * L and math.sin(ang) > 0.08:
            return (0.14, 0.18, 0.24)
        return (0.94, 0.95, 0.97)

    def msk_fn(x: float, ang: float, idx: int):
        if -0.35 * L <= x <= 0.30 * L and -0.82 <= math.sin(ang) <= -0.25:
            return (0.0, 1.0, 0.0)
        return (0.0, 0.0, 0.0)

    m.add_loft(stations, n_ring=16, albedo_fn=alb_fn, mask_fn=msk_fn, spec=0.35)
    # High straight wing
    m.add_airfoil_pair(
        root_x=0.09 * L,
        root_y=0.55 * R,
        root_z=0.72 * R,
        root_c=0.14 * L,
        tip_x=0.06 * L,
        tip_y=0.50 * S,
        tip_z=0.75 * R,
        tip_c=0.08 * L,
        thick=0.35 * R,
        splits=3,
    )
    # T-tail horizontal & vertical
    m.add_airfoil_pair(
        root_x=-0.39 * L,
        root_y=0.15 * R,
        root_z=2.15 * R,
        root_c=0.10 * L,
        tip_x=-0.43 * L,
        tip_y=0.16 * S,
        tip_z=2.15 * R,
        tip_c=0.06 * L,
        thick=0.20 * R,
        splits=2,
    )
    m.add_tailfin(-0.33 * L, 0.40 * R, 0.16 * L, -0.41 * L, 2.25 * R, 0.09 * L, thick=0.22 * R)
    for side in (-1.0, 1.0):
        m.add_nacelle(0.11 * L, side * 0.17 * S, 0.58 * R, 0.16 * L, 0.42 * R, pylon=False)
    return m


def build_ga(L: float, S: float, R: float) -> MeshBuilder:
    m = MeshBuilder()
    stations = make_fuselage_stations(L, R, double_deck=False)
    m.add_loft(stations, n_ring=14, spec=0.30)
    m.add_airfoil_pair(0.10 * L, 0.4 * R, 0.70 * R, 0.18 * L, 0.08 * L, 0.50 * S, 0.75 * R, 0.12 * L, thick=0.30 * R, splits=2)
    m.add_airfoil_pair(-0.36 * L, 0.15 * R, 0.25 * R, 0.12 * L, -0.40 * L, 0.18 * S, 0.25 * R, 0.08 * L, thick=0.18 * R, splits=2)
    m.add_tailfin(-0.32 * L, 0.35 * R, 0.16 * L, -0.40 * L, 1.85 * R, 0.09 * L, thick=0.18 * R)
    return m


def build_heli(L: float, S: float, R: float) -> MeshBuilder:
    m = MeshBuilder()
    # Rounded fuselage pod + slender tail boom
    st = [
        (-0.48 * L, 0.45 * R, 0.22 * R, 0.22 * R),
        (-0.18 * L, 0.40 * R, 0.35 * R, 0.38 * R),
        (-0.04 * L, 0.10 * R, 0.90 * R, 0.95 * R),
        (0.24 * L, 0.05 * R, 0.92 * R, 0.95 * R),
        (0.38 * L, -0.15 * R, 0.55 * R, 0.55 * R),
    ]
    m.add_loft(
        st,
        n_ring=14,
        albedo_fn=lambda x, ang, i: (0.14, 0.18, 0.24) if x > 0.18 * L and math.sin(ang) > -0.1 else (0.92, 0.93, 0.96),
        mask_fn=lambda x, ang, i: (1.0, 0.0, 0.0) if x < -0.05 * L else (0.0, 0.0, 0.0),
        spec=0.35,
    )
    m.add_tailfin(-0.37 * L, 0.45 * R, 0.12 * L, -0.45 * L, 1.65 * R, 0.07 * L, thick=0.16 * R)
    # 4-blade main rotor cross (sleek dark blades)
    rz = 1.35 * R
    for ang_deg in (20, 110, 200, 290):
        a = math.radians(ang_deg)
        c, s = math.cos(a), math.sin(a)
        p0 = m.add_vert(0.08 * L, 0.0, rz)
        p1 = m.add_vert(0.08 * L + 0.48 * S * c - 0.18 * s, 0.48 * S * s + 0.18 * c, rz)
        p2 = m.add_vert(0.08 * L + 0.48 * S * c + 0.18 * s, 0.48 * S * s - 0.18 * c, rz)
        m.add_tri(p0, p1, p2, (0.24, 0.26, 0.30), (0.0, 0.0, 0.0), 0.25)
    return m


def build_family_meshes() -> dict:
    return {
        "n": {"L": 38.0, "S": 36.0, "mesh": build_jetliner(38.0, 36.0, 1.98)},
        "w": {"L": 68.0, "S": 64.0, "mesh": build_jetliner(68.0, 64.0, 3.05)},
        "q": {"L": 73.0, "S": 79.0, "mesh": build_jetliner(73.0, 79.0, 3.65, quad=True)},
        "r": {"L": 34.0, "S": 28.0, "mesh": build_jetliner(34.0, 28.0, 1.55, regional=True)},
        "t": {"L": 27.0, "S": 27.0, "mesh": build_turboprop(27.0, 27.0, 1.42)},
        "b": {"L": 25.0, "S": 25.0, "mesh": build_jetliner(25.0, 25.0, 1.32, bizjet=True)},
        "g": {"L": 9.0, "S": 11.0, "mesh": build_ga(9.0, 11.0, 0.65)},
        "h": {"L": 14.0, "S": 12.0, "mesh": build_heli(14.0, 12.0, 1.05)},
    }


def render_mesh_view(
    mesh: MeshBuilder,
    hdg_deg: float,
    width: int,
    height: int,
    ax: float,
    ay: float,
    ppm: float,
    tilt: float = TILT,
    z_scale: float = Z_SCALE,
    pitch_deg: float = 0.0,
    bank_deg: float = 0.0,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Supersampled (2x SSAA) numpy triangle rasterizer producing (albedo_rgba, mask_rgba, shadow_rgba)."""
    ss = 2
    W, H = width * ss, height * ss
    ppm_ss = ppm * ss
    ax_ss, ay_ss = ax * ss, ay * ss

    V = np.array(mesh.verts, dtype=np.float64)

    # Optional bank (roll around +X) and pitch (nose up around -Y) for 3/4 card preview
    if bank_deg != 0.0:
        rb = math.radians(bank_deg)
        cb, sb = math.cos(rb), math.sin(rb)
        y_new = V[:, 1] * cb - V[:, 2] * sb
        z_new = V[:, 1] * sb + V[:, 2] * cb
        V[:, 1], V[:, 2] = y_new, z_new
    if pitch_deg != 0.0:
        rp = math.radians(pitch_deg)
        cp, sp = math.cos(rp), math.sin(rp)
        x_new = V[:, 0] * cp - V[:, 2] * sp
        z_new = V[:, 0] * sp + V[:, 2] * cp
        V[:, 0], V[:, 2] = x_new, z_new

    # Rotate local aircraft (+x=fwd, +y=port, +z=up) into world (+x=East, +y=North, +z=Up)
    h = math.radians(hdg_deg)
    sh, ch = math.sin(h), math.cos(h)
    # fwd = (sh, ch, 0), port = (-ch, sh, 0)
    wx = V[:, 0] * sh - V[:, 1] * ch
    wy = V[:, 0] * ch + V[:, 1] * sh
    wz = V[:, 2]

    # Project world -> screen pixels
    sx = ax_ss + wx * ppm_ss
    sy = ay_ss - (wy * tilt + wz * z_scale) * ppm_ss
    depth = -wy * z_scale + wz * tilt  # higher depth = closer to camera

    # Ground shadow coordinates (flat on z=0, slight upper-left sun offset to bottom-right)
    sh_wx = wx + (wz + 3.0) * 0.42
    sh_wy = wy - (wz + 3.0) * 0.35
    sh_sx = ax_ss + sh_wx * ppm_ss
    sh_sy = ay_ss - (sh_wy * tilt) * ppm_ss

    zbuf = np.full((H, W), -1e9, dtype=np.float64)
    col_buf = np.zeros((H, W, 4), dtype=np.float32)
    msk_buf = np.zeros((H, W, 4), dtype=np.float32)
    shd_buf = np.zeros((H, W), dtype=np.float32)

    # Light direction in world (high overhead sun from upper-left)
    L_dir = np.array([-0.32, 0.28, 0.90], dtype=np.float64)
    L_dir /= np.linalg.norm(L_dir)
    V_dir = np.array([0.0, -0.70, 0.71], dtype=np.float64)
    H_dir = L_dir + V_dir
    H_dir /= np.linalg.norm(H_dir)

    W3 = np.stack([wx, wy, wz], axis=1)

    for ia, ib, ic, alb, msk, spec in mesh.tris:
        # Face normal in world
        p0, p1, p2 = W3[ia], W3[ib], W3[ic]
        n = np.cross(p1 - p0, p2 - p0)
        n_len = np.linalg.norm(n)
        if n_len < 1e-9:
            continue
        n /= n_len

        # View dot (backface cull against orthographic view vector V_dir)
        view_dot = float(np.dot(n, V_dir))

        # Draw ground shadow first (from all faces, projecting onto z=0)
        x0s, x1s, x2s = sh_sx[ia], sh_sx[ib], sh_sx[ic]
        y0s, y1s, y2s = sh_sy[ia], sh_sy[ib], sh_sy[ic]
        area_s = (x1s - x0s) * (y2s - y0s) - (y1s - y0s) * (x2s - x0s)
        if abs(area_s) > 0.25:
            minx = max(0, int(math.floor(min(x0s, x1s, x2s))))
            maxx = min(W - 1, int(math.ceil(max(x0s, x1s, x2s))))
            miny = max(0, int(math.floor(min(y0s, y1s, y2s))))
            maxy = min(H - 1, int(math.ceil(max(y0s, y1s, y2s))))
            if maxx >= minx and maxy >= miny:
                xs = np.arange(minx, maxx + 1, dtype=np.float64)[None, :] + 0.5
                ys = np.arange(miny, maxy + 1, dtype=np.float64)[:, None] + 0.5
                e0 = (x1s - x0s) * (ys - y0s) - (y1s - y0s) * (xs - x0s)
                e1 = (x2s - x1s) * (ys - y1s) - (y2s - y1s) * (xs - x1s)
                e2 = (x0s - x2s) * (ys - y2s) - (y0s - y2s) * (xs - x2s)
                if area_s > 0:
                    inside = (e0 >= 0) & (e1 >= 0) & (e2 >= 0)
                else:
                    inside = (e0 <= 0) & (e1 <= 0) & (e2 <= 0)
                if np.any(inside):
                    sub = shd_buf[miny : maxy + 1, minx : maxx + 1]
                    sub[inside] = 1.0

        if view_dot <= -0.02:
            continue

        # Shading: bright studio hemisphere AO + diffuse + subtle Blinn-Phong specular
        hemi = 0.64 + 0.26 * float(n[2])  # crisp luminous top, soft underside
        diff = max(0.0, float(np.dot(n, L_dir))) * 0.36
        sp = (max(0.0, float(np.dot(n, H_dir))) ** 24) * spec * 0.32
        shade = min(1.06, hemi + diff)

        r = min(1.0, alb[0] * shade + sp)
        g = min(1.0, alb[1] * shade + sp)
        b = min(1.0, alb[2] * shade + sp)

        x0, x1, x2 = sx[ia], sx[ib], sx[ic]
        y0, y1, y2 = sy[ia], sy[ib], sy[ic]
        area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)
        if abs(area) < 0.15:
            continue

        minx = max(0, int(math.floor(min(x0, x1, x2))))
        maxx = min(W - 1, int(math.ceil(max(x0, x1, x2))))
        miny = max(0, int(math.floor(min(y0, y1, y2))))
        maxy = min(H - 1, int(math.ceil(max(y0, y1, y2))))
        if maxx < minx or maxy < miny:
            continue

        xs = np.arange(minx, maxx + 1, dtype=np.float64)[None, :] + 0.5
        ys = np.arange(miny, maxy + 1, dtype=np.float64)[:, None] + 0.5
        w0 = (x2 - x1) * (ys - y1) - (y2 - y1) * (xs - x1)
        w1 = (x0 - x2) * (ys - y2) - (y0 - y2) * (xs - x2)
        w2 = (x1 - x0) * (ys - y0) - (y1 - y0) * (xs - x0)

        if area > 0:
            inside = (w0 >= -0.05) & (w1 >= -0.05) & (w2 >= -0.05)
        else:
            inside = (w0 <= 0.05) & (w1 <= 0.05) & (w2 <= 0.05)
        if not np.any(inside):
            continue

        inv_a = 1.0 / area
        b0 = w0 * inv_a
        b1 = w1 * inv_a
        b2 = w2 * inv_a
        z_pix = b0 * depth[ia] + b1 * depth[ib] + b2 * depth[ic]

        z_sub = zbuf[miny : maxy + 1, minx : maxx + 1]
        hit = inside & (z_pix > z_sub)
        if not np.any(hit):
            continue

        z_sub[hit] = z_pix[hit]
        c_sub = col_buf[miny : maxy + 1, minx : maxx + 1]
        c_sub[hit, 0] = r
        c_sub[hit, 1] = g
        c_sub[hit, 2] = b
        c_sub[hit, 3] = 1.0

        m_sub = msk_buf[miny : maxy + 1, minx : maxx + 1]
        if msk[0] > 0 or msk[1] > 0 or msk[2] > 0:
            m_sub[hit, 0] = msk[0]
            m_sub[hit, 1] = msk[1]
            m_sub[hit, 2] = msk[2]
            m_sub[hit, 3] = 1.0
        else:
            m_sub[hit, :] = 0.0

    # Downsample 2x2 SSAA smoothly
    col_u8 = (np.clip(col_buf, 0, 1) * 255).astype(np.uint8)
    msk_u8 = (np.clip(msk_buf, 0, 1) * 255).astype(np.uint8)

    shd_rgba = np.zeros((H, W, 4), dtype=np.uint8)
    shd_rgba[:, :, 0] = 16
    shd_rgba[:, :, 1] = 22
    shd_rgba[:, :, 2] = 30
    shd_rgba[:, :, 3] = (np.clip(shd_buf, 0, 1) * 95).astype(np.uint8)

    img_col = Image.fromarray(col_u8, "RGBA").resize((width, height), Image.Resampling.LANCZOS)
    img_msk = Image.fromarray(msk_u8, "RGBA").resize((width, height), Image.Resampling.BILINEAR)
    img_shd = Image.fromarray(shd_rgba, "RGBA").resize((width, height), Image.Resampling.BILINEAR)

    return np.array(img_col), np.array(img_msk), np.array(img_shd)


def main() -> int:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    fams = build_family_meshes()
    index = {"ppm": PPM, "cols": COLS, "rows": ROWS, "families": {}}

    for fam, info in fams.items():
        L = info["L"]
        S = info["S"]
        mesh = info["mesh"]

        # Cell size with padding so wings & extruded tail never clip at any heading
        span_px = int(math.ceil((max(L, S) * 1.18 + 8.0) * PPM))
        cw = span_px + (span_px % 2)
        ch = span_px + (span_px % 2)
        ax = cw * 0.5
        ay = ch * 0.54

        sheet_col = Image.new("RGBA", (cw * COLS, ch * ROWS), (0, 0, 0, 0))
        sheet_msk = Image.new("RGBA", (cw * COLS, ch * ROWS), (0, 0, 0, 0))
        sheet_shd = Image.new("RGBA", (cw * COLS, ch * ROWS), (0, 0, 0, 0))

        for k in range(N_HEADINGS):
            hdg = k * (360.0 / N_HEADINGS)
            col_arr, msk_arr, shd_arr = render_mesh_view(mesh, hdg, cw, ch, ax, ay, PPM)
            gx = (k % COLS) * cw
            gy = (k // COLS) * ch
            sheet_col.paste(Image.fromarray(col_arr, "RGBA"), (gx, gy))
            sheet_msk.paste(Image.fromarray(msk_arr, "RGBA"), (gx, gy))
            sheet_shd.paste(Image.fromarray(shd_arr, "RGBA"), (gx, gy))

        sheet_col.save(OUT_DIR / f"{fam}.webp", "WEBP", quality=92, lossless=False)
        sheet_msk.save(OUT_DIR / f"{fam}-mask.png", "PNG")
        sheet_shd.save(OUT_DIR / f"{fam}-shadow.webp", "WEBP", quality=85)

        # High-resolution 3/4 isometric hero preview for Aircraft Detail Card
        card_w, card_h = 380, 210
        card_ppm = min(225.0 / max(L, S), 8.2)
        c_col, c_msk, c_shd = render_mesh_view(
            mesh,
            hdg_deg=308.0,
            width=card_w,
            height=card_h,
            ax=card_w * 0.50,
            ay=card_h * 0.48,
            ppm=card_ppm,
            tilt=0.58,
            z_scale=0.86,
            pitch_deg=6.0,
            bank_deg=-7.0,
        )
        # Composite soft drop shadow behind card render
        card_final = Image.new("RGBA", (card_w, card_h), (0, 0, 0, 0))
        shd_img = Image.fromarray(c_shd, "RGBA")
        # Offset shadow slightly down for clean studio card float look
        card_final.alpha_composite(shd_img, (0, 20))
        card_final.alpha_composite(Image.fromarray(c_col, "RGBA"), (0, 0))
        card_final.save(OUT_DIR / f"{fam}-card.webp", "WEBP", quality=94)
        Image.fromarray(c_msk, "RGBA").save(OUT_DIR / f"{fam}-card-mask.png", "PNG")

        index["families"][fam] = {
            "L": L,
            "S": S,
            "cw": cw,
            "ch": ch,
            "ax": ax,
            "ay": ay,
            "ppm": PPM,
            "cardW": card_w,
            "cardH": card_h,
        }
        print(f"Generated {fam}: cell {cw}x{ch}, sheet {cw*COLS}x{ch*ROWS}, card {card_w}x{card_h}")

    (OUT_DIR / "index.json").write_text(json.dumps(index, indent=2), encoding="utf-8")
    print("Wrote planes/index.json")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
