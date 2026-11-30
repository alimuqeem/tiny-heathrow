# Tiny Heathrow (LHR / EGLL)

A tiny, living 2.5D model of London Heathrow Airport — inspired by [Tiny Schiphol](https://beerchristmas.github.io/tinyams/) and Tiny SFO.

## Quick Start

Serve the static directory locally using Python:

```bash
python3 -m http.server 8080
```

Then open [http://localhost:8080](http://localhost:8080).

## Features (MVP)

- **Real Heathrow Geometry (`data.js`)**: Compiled from OpenStreetMap tiles — Northern (`09L/27R`) and Southern (`09R/27L`) runways, full taxiway network, Terminal 2, Terminal 3, Terminal 4, Terminal 5A/5B/5C, Cargo Centre, 87 m Control Tower, fuel farm tanks, surrounding reservoirs (`King George VI`, `Wraysbury`, `Queen Mother`), and M25/M4/A4/rail corridors.
- **3D-Shaded 32-Heading Aircraft Sprites (`planes/`)**: Pre-rendered 8 aircraft families (`q` A380/747, `w` widebody, `n` narrowbody, `r` regional, `t` turboprop, `b` bizjet, `g` GA, `h` helicopter) with dynamic airline livery tinting and 3/4 isometric detail card previews.
- **Simulated Heathrow Traffic (`SimTrafficProvider`)**: Approaches, landings, rapid exits, taxi-graph routing to real stands across T2–T5, pushbacks, runway takeoffs, and airfield ops vehicles — behind a clean provider interface ready for future live ADS-B integration.
- **Day / Night & Clouds**: Solar-driven `Auto` / `Day` / `Night` modes with glowing blue taxiway edge lights, green centerlines, warm apron floodlights, runway/approach lights, aircraft landing light cones, and volumetric clouds (`Weather` / `Edge` / `Off`).
- **Interactive HUD**: Click any aircraft on the map or flight board to inspect its 3/4 preview, route, telemetry, follow camera, or toggle procedural Web Audio engine sound.

## Rebuilding Assets

- Rebuild `data.js` from OpenStreetMap (uses `build_cache/` once fetched):
  ```bash
  python3 scripts/fetch_osm_heathrow.py
  ```
- Regenerate aircraft sprite sheets (`planes/`):
  ```bash
  uv run --with numpy --with pillow python scripts/generate_planes.py
  ```
