# Debrief Viewer

**What it is today.** Confirmed against `main` V2.686 on 27 Dec 2026. What we want it to become is in [`open-work.md`](../open-work.md#debrief-viewer), never here.

Replay a flight from its GPS tracks, on a map or in 3D, and compare the formation with its standards.

- Code: `src/modules/debrief/` and `src/flight-data/`. The [module README](../../src/modules/debrief/README.md) lists every file.
- Shared formulas and standards: [`shared.md`](shared.md).

**How sure we are.** Each section ends with one of these marks:

| Mark | Means |
|---|---|
| Tested | A unit test checks the main behaviour, though not every number |
| Run | Seen working in a browser or by running the code |
| Read | Read in the code only |

No pilot sign-off is recorded for this module. "Est." means the number is an estimate, on screen or here.

## First screen

The tool opens empty, with **Load tracks** and **Example flight**. After loading it is paused at the start, on the 2D map. Weather, airspace and the tools start off; airfields, the grid, spacing lines, Lead's 3/9 line and gap filling start on. **Reset layout** returns to this. *Run*

## Loading tracks

| Rule | Value |
|---|---|
| File type | ForeFlight KML. KMZ is refused, with a message to export KML |
| Size | 30 MB and 200,000 positions a file |
| Number | 1 to 4 tracks, or 5 to 16 as an exercise of up to four flights |
| Bad file, up to 4 tracks | Nothing changes: the flight already loaded stays |
| Bad file, exercise | Left out and named; the rest load |
| Playback time | Latest start to earliest end. Tracks that never overlap are refused |

Positions off the globe, altitudes outside -500 to 20,000 m, and jumps over 450 kt lasting up to five positions are dropped. A blank recorded G, pitch or bank counts as missing, not zero. *Tested; exercise loading Read*

## Corrections to the tracks

They run in this order. Each has a control or can be turned off, and the numbers use the result of the first three.

1. **Timestamps.** A track that is steadily 0.1 to 0.75 s late is moved to the GPS second. Each ship can also be shifted by up to 2 s by hand. *Run*
2. **GPS position in the cockpit.** Off until you say which seat the GPS was in. Then the track moves to the aircraft's reference point: about 5 ft for the front seat, 2 ft for the rear. *Run*
3. **Altitude.** On at first. Each ship's height error while taxiing is removed relative to the other ships. *Tested in part*
4. **Gap filling.** A gap of more than 5 s is drawn as a path the aircraft could have flown: up to 60 s alone, or 120 s when another ship in formation guides it. If no such path fits, it stays a gap. *Tested in part*

All thresholds here are estimates.

## Numbers on screen

| Number | How it is worked out |
|---|---|
| Speed | Ground speed from the track |
| Est. IAS | Ground speed and altitude, standard day. Lead's also uses the model wind when **Winds aloft** is on |
| Est. G and bank | From the turn alone, 1.5 s either side, as if it were level. **A straight pull-up reads about 1 G**, and it never reads below 1. Recorded bank is used when the file has it |
| Pitch | The angle of the flight path, 1.5 s either side, never past 30° up or down |
| Closure | Over the last second. Positive means the range is shrinking |

A number that can't be trusted shows `--`: in a GPS gap, over 350 kt ground speed, over 7 G, or more G than the wing can give at that speed. Below 3 kt a ship has no heading, so it has no aspect or 3/9 line. *Tested*

## Formation standards

| Standard | Default | Source |
|---|---|---|
| Line abreast spread | 4,000 to 6,000 ft, 0 to 10° of sweep | SMM 16.18 para 49 |
| #3 behind Lead | 7,000 ft, ±1,000 ft | SMM 16.41 para 109 |
| Lead's speed | 220 KIAS in the low block, 200 in the mid block, ±10. The change is at 10,250 ft, the app's midpoint between the blocks | Gen Book p.12 |
| Lead's G | 1.0, ±0.2 | None recorded |

Users can edit each one, turn it off or reset it. Nothing is judged while Lead is under 80 kt est. IAS, and Lead is judged only from 6,000 to 15,500 ft. In an exercise, each flight is judged on its own ships. *Tested*

## Views

- **2D map:** full, past or last-60-seconds trails, spacing lines, fighting-wing cone, clock marks, safety bubble, routes and satellite pictures. *Read*
- **3D:** Overview, Chase and Cockpit cameras, front or rear seat. Cockpit rides the CT-156 or T-38A; with the C-130J it uses the CT-156 cockpit and says so. The T-38A's gauges don't move. *Run for Overview, Read for the rest*
- **Ship colours:** #1 blue, #2 green, #3 red, #4 white with a dark outline. In an exercise, each flight has its own colour family. *Read*
- **One clock for both:** 0.25× to 16×, one-second steps. Space, ←, → and Home work when you aren't typing. *Tested; keys Read*

## Tools

- **Focus points (DFPs):** mark, name and note a moment. They belong to one flight and never show on another. *Tested*
- **Tennis ball:** a ball thrown from one ship at another. It carries the thrower's speed, and the target flies its recorded path. *Tested*
- **Simulated drop:** where an inert load would land, against a zone placed on the map. Every load number is an estimate. *Falling math Tested, screen Read*
- **Save, open and CSV:** a debrief file holds the tracks, focus points, standards, corrections and time. The CSV has one row a second. *Tested*

## Weather at the time of the flight

All off at first. If a source fails, the replay carries on.

| Item | Source | Limit |
|---|---|---|
| METAR | Iowa Environmental Mesonet | Never shows a later report; at most 2 h old |
| Winds aloft, arrows | Open-Meteo | One wind point for the whole flight. The arrows use a 3 by 3 grid, on the 2D map only |
| Satellite | NASA GIBS | 90 days; 2D map only |
| Radar, lightning | Environment Canada | Save within 3 h of landing; 2D map only |

*METAR, winds and saved radar Tested against stored replies; live services not checked*

## Privacy and storage

- Track files are read in the browser and never uploaded.
- Loading a flight does ask an outside server (Amazon-hosted terrain tiles) for ground heights under its taxi positions, even on the 2D map with weather off. Without them, the altitude correction compares the ships with each other. *Run*
- **When you turn weather on, the source learns roughly where and when you flew, never the track.** Open-Meteo gets positions to about 1 km and the dates. Iowa State gets the airfield and times. NASA and Environment Canada get the map area and times. The satellite map (Esri) and 3D ground (Amazon) get the area you look at. *Read*
- Settings, standards and focus points stay in the browser. Tracks are kept only if the user saves a debrief file.
- Treat track and debrief files as untrusted. Show their text as text, never as HTML.

## Deliberate: don't "fix" these

| It looks wrong, but | Why |
|---|---|
| Recorded G and pitch are ignored | They come from the tablet, which moves separately from the aircraft |
| A filled gap still reads "GPS gap" and is never judged | It is a guess, not flying |
| **Smooth G** doesn't change verdicts or the CSV | It only makes the display easier to read |
| The altitude correction keeps the formation's average height | GPS and terrain errors can't be told apart, only differences between ships |
| It says "Lead under 80 kt", not "on the ground" | A steep pull-up can also drop below 80 |
| The model wind blends the hours before and after | The owner chose this; the label names both hours |
| The drop's release figures only warn | Published limits are references, not walls |
| There are no VNC charts | Copyright |

## Known faults

1. **Missing altitude reads as sea level**, with no warning (`src/flight-data/kml.js`, `fix`). *Run*
2. **Two rules for a gap.** Positions exactly 5 s apart are a gap in the numbers, but not on the map or for gap filling. *Run*
3. **Satellite, Radar and Lightning can be ticked in 3D** but draw nothing there, and the menu doesn't say so. *Run for the menu, Read for the drawing*
4. **3D labels overlap** at the start of the example flight. *Run*
5. **Est. G misses a pull that isn't a turn**, such as the start of a loop, and nothing on screen says so. *Read*
6. **The home card has no PROTOTYPE badge**, though no sign-off is recorded. *Run*
7. **The module README is out of date.** It names a browser test that isn't in this repo. *Read*

## Not checked

- Untested by any unit test: timestamp correction, GPS seat position, airspace, 3D ground height, cockpit view and the drop's screen. There is no browser test for this module.
- Not opened for this spec: Chase, Cockpit, exercises, the drop, live weather, real terrain, offline use, phones.
- 3D speed with 16 ships on a normal computer.

## Checking a change

    node --test tests/unit/debrief/*.test.js tests/unit/flight-data/*.test.js tests/unit/core/drop.test.js

Expect 253 tests, no failures and two marked "todo": they wait for wind on every ship. Then open the example flight in 2D and 3D and look.
