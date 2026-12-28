# Traffic Pattern Sim

**What it is today.** Confirmed against `main` V2.687 on 27 Dec 2026. What we want it to become is in [`open-work.md`](../open-work.md#traffic-pattern-sim), never here.

Watch several aircraft fly the Runway 29L circuit at Moose Jaw and see where they conflict. You can also change the patterns.

- Code: `src/modules/traffic/`. The [module README](../../src/modules/traffic/README.md) describes the engine.
- Shared formulas and aircraft numbers: [`shared.md`](shared.md).

**How sure we are.** Each section ends with one of these marks:

| Mark | Means |
|---|---|
| Tested | A unit test checks the main behaviour, though not every number |
| Run | Seen working in a browser or by running the code |
| Read | Read in the code only |

**All the flying here is simulated only: no pilot has watched and accepted it.** That includes the current T-6 thrust and drag, worked from the published figures listed in `src/core/t6a-airframe.js`, and the Traffic fixes made for them. No pilot sign-off is recorded for this module.

Heights are ft above sea level on the altimeter unless said. KIAS is indicated airspeed. "Est." means an estimate.

## First screen

It opens paused at 0:00:00 in 3D, High graphics, at 1x speed, on the **Busy circuit**. That is ten CT-156 Harvards, one of them gliding in on a forced landing, and four CT-102B Grobs. The wind is 260° magnetic at 15 kt, on a standard day. *Run*

Automatic deconfliction, the tower, radio calls and speech bubbles start on. Pilot errors, **Randomize** and the busy-radio queue start off. **Reset** repeats a run exactly. *Read*

## The Harvard circuit

| Part | How it is flown | Source |
|---|---|---|
| Initial | 3,500 ft, 220 KIAS | Height: owner's ruling. Speed: SMM 4.14 para 32 |
| Break | Level, 60° of bank, from 2,000 ft past the threshold in a 10 kt headwind; slows to about 140 KIAS | SMM 4.17 para 39; slowing est. |
| Downwind | Slows to 120 KIAS by the perch | SMM 4.17 para 41 |
| Final turn | 120 KIAS, 35° of bank | SMM 4.19 paras 43 to 48; 35° is the owner's |
| Window | 0.75 NM from the runway numbers, on a 3° path | SMM 4.7 para 12 |
| Threshold | 100 KIAS | SMM 4.1 para 1 |
| Touchdown | 85 KIAS, 500 ft past the numbers | Owner's ruling; the point is est. |
| Climb-out | Lifts off at 95 KIAS (est.), climbs at 180. Stays at or below 2,500 ft to the departure end, then climbs to 3,500 | SMM 3.14 para 35; Wing Flying Orders 2.308 para 4 |

**Wind.** Every path is flown in advance by a simulated pilot in the wind you set, then followed. The break starts later with more headwind: 1,700 ft past the threshold in calm, 2,800 ft at 20 kt. The perch is searched for, so that the final turn rolls out at the window. On final the aircraft crabs, then lands wing-down (SMM 4.12). You can set up to 60 kt. Past 25 kt across, the screen calls the perch an estimate. *Tested; break distances Run*

**Straight-in.** The Harvard descends to 2,700 ft, flies base at 140 KIAS and slows to 120 for final. *Tested*

## Orders you can give a Harvard

| Order | What it does |
|---|---|
| Breakout | Climbs at 140 KIAS to 4,500 ft, goes south of the field and rejoins the overhead at 3,500. Owner's ruling |
| Go-around | Offered on final. Level at 2,500 ft to the departure end, then round again. Owner's ruling |
| Closed pattern | 45, 50 or 60° of bank at 140 KIAS (SMM 4.2). 50 is the default |
| High Key | Powered climb to 5,000 ft, then a practice forced landing |
| PFL | The engine fails where the aircraft is |

Each aircraft lands as a touch-and-go, a full stop or a go-around, as you choose. A full stop crosses 29R and taxis to the hangars at 20 kt ground speed. Departures wait at Alpha, first come first served, while an arrival is inside 2 NM or a forced landing is close in. *Tested*

## Practice forced landing (PFL)

1. Above 150 KIAS (owner's ruling) it zooms: a 2 G pull to at most 20° nose up, then a push-over through 140 KIAS to capture 125, at no less than 0.3 G (owner's ruling). The 20° is the owner's own flying; the rest is EFIG p.408.
2. It glides at 125 KIAS clean and 120 with the gear down (SMM 13.5 para 8, 13.14 para 26).
3. High Key is 5,000 ft, Low Key 3,700 and Final Key 3,000 (SMM 13.8 para 17, 13.9 para 18). From 15 kt of wind the keys move upwind.
4. It joins that circle where it can, then holds 120 KIAS to a first flare 100 ft above the runway (est.).
5. If it can't make the runway, it ejects. This can be after a 5 s decision, at once near the ground, or at Low Key height. A practice from High Key goes around instead.

We failed one Harvard's engine round the lap, in calm and in the default wind. From downwind it always landed. From the final turn, and most of the climb-out, it ejected. *Tested; the points round the lap Run*

## Other aircraft

**CT-102B Astra II (Grob).** It flies its own pattern, and its tag says "est.".

| Part | Value | Source |
|---|---|---|
| Pattern | 3,000 ft, 180 KIAS | Wing notice AIF 26-02 Amdt 2, para 2c |
| Break | 45° of bank, by the Harvard's wind rule | Owner; the starting point is est. |
| Final turn | 100 KIAS, 30° of bank | Grob team; owner |
| Threshold | 80 KIAS | Grob team |
| Touchdown | about 67 KIAS | est. |
| Climb-out | 100 KIAS (est.), level at 2,500 ft to the departure end while it speeds up | Co-author's ruling |
| Breakout | 4,000 ft | Owner |

It returns by the same ground track as the Harvard, 500 ft below. Its straight-in joins the Harvard's. It has no closed pattern, High Key or forced landing. *Tested in part; speeds and heights Run*

**CT-157 Siskin II.** It has its own shape and paint. It flies **the Harvard's pattern, speeds and heights** on its own performance numbers, which are [a proposal the owner has not accepted](shared.md#ct-102b-astra-ii-and-ct-157-siskin-ii). Its stall is 92 KIAS against the Harvard's 84, so those speeds leave it less margin. Traffic's settings say so on screen. *Tested that it flies the overhead and lands; the rest Read*

**Harvard two-ships.** Four recoveries: overhead stream, GULAP (a low fast run-in), GULAP to a closed pattern, and straight-in wing landing. Most of their numbers are estimates. *Tested*

## Right of way and avoidance

**Automatic deconfliction** decides who gives way:

- An aircraft gives way when it would be inside the caution distance within 15 s. If a conflict is still coming at 6 s, it dodges. At 3 s the other aircraft acts too.
- A forced landing has priority. The main rules after that: pattern before joining, straight-in before overhead, and on the same final the one behind gives way.
- Moves include extending downwind, breaking later, breaking out and going around. **Moving over** puts an aircraft halfway between 29L and 29R, 897 ft to the right, at 2,100 ft and 120 KIAS (Grob 100, est.).
- A last-second climbing dodge pulls up to 2.5 G. Owner's ruling.

| Limit | Default | Source |
|---|---|---|
| Conflict (red) | inside 200 ft across and 200 ft up | Owner |
| Caution (yellow) | inside 500 ft and 500 ft | Owner |
| Stacked crossing | inside 1,500 ft and 600 ft | est. |
| Spacing on final | 2,000 ft | Wing Flying Orders |
| Collision | centres within 35 ft; both crews eject | CT-156 size |

Three 25-minute runs of the Busy circuit, in different winds and with pilot errors off, gave no conflicts or collisions. *Tested; the runs Run*

**Tower.** If the runway isn't clear in the last 1,500 ft of final, the aircraft moves over or goes around. A touch-and-go never lands over a full stop still on the runway. **Procedures only** removes the tower. *Tested*

**Radio.** Aircraft and tower speak the calls in the Wing Flying Orders radio annex. An optional queue makes them wait when the channel is busy (est.). *Tested*

**Pilot skill.** Five optional profiles add late look-outs and errors in speed, height and spacing. Every number is an estimate. *Tested*

## Views and tools

- **3D and 2D.** 3D has Overview, Tower, Free, Chase and Cockpit cameras. *2D and Overview Run, the rest Read*
- **Spawn aircraft:** up to 200, by type, route and named spot. **Spawn a conflict** times a new aircraft to meet the selected one. *Tested in part*
- **Time:** 0.25x to 8x, rewind and 10 s steps. A rewind replays the same flight. *Tested*
- **Edit Pattern:** change heights, speeds, banks and distances, and save a design in the browser or a file. The ranges catch bad entries; they are not flying limits. *Opening Run, editing Read*
- **Three ready-made pattern designs,** each with a briefing. They are marked experimental and are not approved procedures, and each briefing says its rates come from the simulator. *Tested that they load*
- **Hot-Spots:** a map of where conflicts gather, from a recorded study, a file or a quick sweep. *Opening Run, the rest Read*

## Data, privacy and failure

| Item | What happens |
|---|---|
| Satellite photo | Esri tiles. Opening in 3D on High asked for about 2,300 in one run |
| Ground heights | Public Amazon-hosted tiles, in 3D |
| Weather | Typed in, so nothing goes stale |
| Your settings | Only the graphics choice and saved designs survive a reload |
| No internet | 2D keeps its grid, flies on and says so |
| No WebGL | It drops to 2D and says why |
| Bad file | Refused with a message |

Nothing you make is uploaded. Treat design and study files as untrusted: show their text as text. *No internet and no WebGL Run, the rest Read*

## Deliberate: don't "fix" these

| It looks wrong, but | Why |
|---|---|
| The Harvard pattern is 3,500 ft, not the published 3,000 | Owner's ruling |
| One in four aircraft turns final in front of a straight-in | It creates the real conflict people need to practise |
| It aims at the runway numbers, not the threshold | How the owner flies it |
| Aircraft miss the middle of the window on hot and cold days | It is drawn at true height, and altimeters read wrong then |
| Level aircraft at different set heights ignore a caution | The procedure keeps them apart |
| A glide that can't reach the runway ends in an ejection | Owner's ruling |
| After an engine-out landing, the aircraft takes off again | It keeps the traffic moving |
| No automatic breakout on approach or climb-out | Moving over or going around is safer |
| On departure the lower aircraft moves, not the higher one | The higher one can't see it |
| The runway-busy move changes when the tower is off | Only the published procedure is left |
| The home airfield setting does nothing here | The sim is only for Moose Jaw |

## Known faults

1. **The Setup panel is too narrow for its contents.** The scenario text is cut off and **New picture** is out of sight until you scroll sideways, even at 1920 pixels wide. *Run*
2. **Wrong words on screen.** The Breakout tip says 3,500 ft, but it climbs to 4,500. Two settings say "~500 ft right", but it moves 897. **Moose Jaw day** says it is what the tool opens with. *Run for Breakout, Read for the rest*
3. **The radio's altimeter setting and information letter never change.** *Read*
4. **The [ and ] keys never change the followed aircraft in 3D,** though the code tries to. They step time instead. *Run; cause Read*
5. **Settings in the code that nothing can reach:** the forced-landing path layer, photo alignment, rounded turns, saved airfield profiles and unused speed tables. *Read*
6. **A two-ship wingman left far behind may never close up.** Seen in 1 of 29 pairs in earlier runs. *Not repeated*
7. **All three ready-made designs are short of room on the 90-45 legs.** They were chosen on older T-6 numbers. Each briefing says so. *Read*
8. **The module README is out of date.** It says 2D opens first and names files that aren't here. *Read*

## Not checked

- Not opened for this spec: the cockpit, two-ships on screen, map handles, a sweep, saved files, phones.
- 3D speed on a normal laptop.
- Study and design results. Manual page numbers are as the code gives them.

## Checking a change

Some tests are slow, so run each file with a limit (bash, with `timeout`):

    for f in tests/unit/traffic/*.test.js; do timeout 180 node --test "$f" || echo "FAILED $f"; done

All 49 files passed, 199 tests. The slowest take about two minutes. Then press Play on the Busy circuit, watch a full lap in 2D and 3D, and try a strong crosswind.
