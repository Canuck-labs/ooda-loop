# Turn Sim Live Core (`src/modules/turn-sim/live/`)

Layout of the Formation Simulator's flying core (`TS-246`):

- **`wingman/`** (`wingman.js`, `close-formation.js`, `fighting-wing.js`, `supervisor.js`, `perception.js`, `separation.js`, `shaper.js`, `fw-reference.js`, `techniques/*`): live perception-action 2-ship pilots (`TS-226`, `TS-231`, `TS-233`, `TS-238`, `TS-241`, `TS-244`, `TS-245`).
- **`planner/`**: legacy pre-planned tracker, chooser, recipes, and rejoins (`SARJ`, `TRJ`, `HTRJ`, `lag-roll`, `move-in-band`), frozen for 2-ship rejoins until `B4` moves `SARJ`/`TRJ` onto `wingman/`.
- **`four-ship/`**: Spread 4, Fluid 4, Offset Box, G-warm, and 4-ship change planners (awaiting Step `12.8`).
- **Root `live/` files**:
  - `formation.js`, `events.js`, `formation-words.js`, `debug-scenarios.js`: session state, step router, screen words, and debug scenarios.
  - `flight.js`, `lead-pilot.js`, `power.js`, `slow-down.js`, `replay.js`, `kinematic.js`, `attitude.js`: aircraft integrators and 3D pose helpers.
  - `manoeuvres.js`, `formation-turns.js`, `fw-live.js`, `fw-pursuit.js`, `errors.js`: turn builders, 4-ship/fallback fighting-wing law, and training errors.
  - `fluid.js`, `fluid-lead.js`, `fluid-wing-live.js`: Fluid Manoeuvring.
  - `slots.js`, `judge.js`: shared formation positions, bands, and judging.
  - `handling.js`, `rates.js`, `lead-moves.js`, `wing-moves.js`, `moves.js`, `bands.js`: the 6 tuning-sheet files re-exported by `tuning.js` (read by `tools/turn-sim-numbers.mjs`; offline optimiser scoring lives in `tools/turn-sim-optimise/`).
