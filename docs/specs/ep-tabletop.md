# EP Tabletop

**What it is today.** Confirmed against `main` V2.687 on 27 Dec 2026. What we want it to become is in [`open-work.md`](../open-work.md#ep-tabletop), never here.

An instructor runs a practice emergency on a student. The student sees a CT-156 front cockpit over Moose Jaw. The instructor drives it from a phone, or from a hidden console on the same screen.

- Code: `src/modules/ep-tabletop/` and the phone relay `relay/ep-link.js`. The [module README](../../src/modules/ep-tabletop/README.md) lists every file.
- Shared formulas: [`shared.md`](shared.md).

## No procedures in the tool

**The tool holds no checklist or emergency-procedure steps, and none may be added.** That covers code, scenarios, labels, tests and docs. "Boldface" and "Checklists" are only step headings. The student says the steps aloud and the instructor marks them against their own copy.

Scenarios hold only indications and causes, and the spin recovery names no control inputs. Nothing enforces this, so check it in review. Keep procedure text out of the free-text boxes too.

The instructor's **Zoom** pick flies one fixed profile. Don't add any other emergency manoeuvre flown by numbers.

## How sure we are

*Tested*: a unit test checks the main behaviour. *Run*: seen working by running it. *Read*: code only.

No pilot sign-off is recorded. All flying here is simulated only: no pilot has watched and accepted it.

## First screen

It opens on the student screen, on "Engine roughness in the area": paused at Aircraft control, console hidden, nothing revealed. The start is 8,000 ft, 200 KIAS, heading 270°M, 12 NM south-west of Moose Jaw, 900 lb of fuel, clean (all estimates). *Run*

**Instructor** opens the console on this screen. **Instructor's phone** shows a QR code. In one-screen use, Space starts and pauses even with the console hidden. *Run*

## Two screens

| | Student | Instructor |
|---|---|---|
| Sees | Cockpit and outside view, the starting situation, step track, running or stopped, FEVER and TCCC prompts, the revealed list, what is being flown, the outcome | All of that, plus every cause, value, coming development, mark, note, Declare answer and log |
| Controls | Look around and zoom; show or hide the phone code | Everything about the scenario |

**Must never reach the student:** the scenario's name or script, developments to come, changes not yet applied, causes with their severity or trend, any reading or light not yet revealed, marks, notes, Declare answers and the log. In Any setup, also the flight steps entered, the spin and stall messages.

The student side is drawn only from one function, `studentView` in `student-view.js`, and the phone sends nothing else. Add nothing to it without asking whether the student may know it. *Tested*

Flight instruments always show, and haze, glow and shake are seen without asking. Everything else stays blank or dark until **Reveal**. *Tested for gauges; Run for lights*

## Running a scenario

Pick engine roughness, oil pressure dropping on departure, or **Any setup** before Start.

- The step track is Aircraft control, Analyse, Boldface, Checklists, Declare, Egress, Follow the plan (AETCMAN 11-248 para 1.20.3). The instructor can jump to any step.
- Going to Analyse stops time. Going to Boldface restarts it. *Read*
- Developments fire at a time, at a step or on a tap. They can be fired now, delayed or added. *Tested for time and step*
- Changes to causes and readings wait for **Apply**, unless "Apply each change at once" is ticked. A typed value beats the cause. *Tested*
- Typed altitude, airspeed or heading moves the aircraft. *Read*

## Faults and lights

Rates are at the default severity of 50%. **Every rate and threshold here is an estimate.**

| Cause | Effect |
|---|---|
| Oil leak | Oil pressure falls 65 psi in 3 min; oil temperature rises 20 °C in 3 min, to 140 |
| Chip | CHIP light |
| Fuel imbalance | One tank falls 50 lb/min |
| Fuel leak | One tank falls 25 lb/min; FUEL PX light |
| Fire | FIRE light, glow, haze, smoke and flame words |
| Smoke or fumes | Haze and words |
| Generator failure | GEN light, 24 V, 0 A |
| Generator flickering | GEN light flickers |
| Engine roughness | Fuel flow swings 40 pph, torque 3%, Np 1%; shake; 20% thrust lost |
| Engine failure | Thrust gone at once; engine gauges and oil pressure run down over 10 s |
| Hydraulic leak | HYDR FL LO light; pressure falls 3,000 psi in 4 min |

| Light | Comes on when (estimate) |
|---|---|
| OIL PX | Oil pressure below 90 psi |
| FUEL BAL | Tanks more than 50 lb apart, with no time delay. SMM 7.3 para 3 uses 50 lb as a pre-aerobatics check; nothing confirms it for the light |
| L or R FUEL LO | That tank below a level set in `systems.js`. **It has no source and is unchecked: don't treat it as real** |

Any caution lights MASTER CAUTION. Only FIRE lights MASTER WARN. A light the instructor ticks wins. *Tested for oil and fire; the rest Read*

## Flying

The aircraft is a point mass, with thrust and drag from the published figures listed in `src/core/t6a-airframe.js`. The instructor's picks act at once: turns, climb, descent, zoom, glide, speed changes, gear, flaps, orbit, declare or eject.

| Number | Value | Source |
|---|---|---|
| Best glide, gear up / down | 125 / 120 KIAS | SMM 13.5 para 8, 13.14 para 26 |
| Slowest climb | 140 KIAS | SMM 3.14 para 35, EFIG p.126 |
| Zoom | Only above 150 KIAS | Owner's ruling. A 2 G pull to 20° nose up (owner's own flying), then over through 140 KIAS to capture 125 (EFIG p.408) |
| Orbit | 30° bank | SMM 13.5 para 11 |
| Turn to a heading or field | 30° bank | Estimate |
| Climb and descent | 8° path, 2,000 ft | Estimate |
| Slow down / speed up | 150 / 230 KIAS | Estimate |
| Stall, clean / landing flap | 84 / 76 KIAS | Estimate in core / SMM 5.8 para 29 |

The wing's G limit always holds. VMO, Mmo and 7 G are only flagged. Wind moves the track; headings are magnetic with 9° east variation (owner's ruling). The flight ends on the ground as "Landed on runway" or "Touched down off the runway", never as right or wrong. *Tested for engine-out glide and the stall limit; picks otherwise Read*

## Any setup

The instructor taps a map to place the aircraft, sets altitude, heading, KIAS, power, pitch and bank, then taps **Freeze**. Gear and flaps stay up. Then:

- **Carry on** holds the G, bank and power.
- **Fly** flies up to 12 entered steps exactly as written, then pauses. A step with no end stops after 60 s.
- **Set attitude here** jumps to a new pitch and bank. **Correct to** flies there.

The spin and its recovery are a scripted set-piece. All its numbers are estimates and shown so. A step's pull is capped at 5 G (owner's ruling), in the stick shaker. *Tested for a nose-high freeze and recovery; spin Read*

## Phone link

The code carries a random session ID and key. The phone runs the scenario and is the master. It sends the student view through the relay, at most twice a second. The screen reads once a second. After 10 s with nothing fresh it reads "Instructor link lost" and keeps the last state. *Read*

| Data | What happens |
|---|---|
| Relay stores | A hash of the key, two timestamps and the latest student view (16 KB at most): situation, step, simulated position, revealed values and words |
| Access | Reading needs the session ID. Writing or deleting also needs the key |
| Retention | Unreadable after 6 hours. Removed when next touched or when a later session sweeps |
| Deletion | On **Stop phone link** or leaving the module (see known faults) |
| Untrusted input | The screen keeps known fields only, clamps numbers, cuts text (160 characters for phase, weather and outcome, 120 elsewhere) and shows it as text |

The relay code logs nothing, but the company hosting it may log addresses, which carry the session ID. The allowed-site list only stops other web pages. **Treat the QR code as a password.** The relay runs on Netlify. Your own copy of the tool needs its own.

## Data, privacy and failure

- No names are asked for. The scenario, log, marks and notes live in memory only, and are lost on reload or on leaving.
- The module saves nothing in the browser. It reads one setting, the relay address.
- Map pictures come from Esri and terrain heights from Amazon-hosted tiles.
- With no relay, the one-screen console still works. With no 3D, the step track and console still work. *Read*

## Deliberate: don't "fix" these

| It looks wrong, but | Why |
|---|---|
| A burning aircraft shows no FIRE light | Nothing shows until the student asks |
| The student screen only coasts between updates | The model needs the engine state, which is a cause |
| Wrong inputs are flown and nothing marks them | The consequences are the lesson |
| Published limits don't stop the aircraft | They are references |
| Glide is 120 gear down, not the flight model's own best glide, 105 KIAS | The flown speeds follow SMM and the owner |
| Carry on can dive into the ground from a nose-high freeze | It holds G, not stick. A change is an open question |
| Any setup tilts shown pitch with bank; emergencies don't | Kept so emergencies did not change. Open question |
| The spin is scripted, not flown by the model | A point mass cannot spin |
| The phone link polls a relay | A direct link needs a new outside service |

## Known faults

1. **Reloading or rescanning on the phone starts a new session** and overwrites the student screen. *Run*
2. **Stop phone link does not stick** while the phone is open: its next send recreates the relay entry and it still says Connected. *Run*
3. **Closing the student's tab does not delete the relay entry**, though the relay README says it does. *Read*
4. **The phone sends twice a second while flying**, about 10,800 relay calls an hour with the screen's reads. The relay README estimates 4,500. *Run*
5. **Clear cues sticks.** It types zeros, so a later fire or smoke shows no glow or haze. No control releases a typed value. *Run*
6. **"Landed on runway" ignores gear, speed, bank and sink.** A 30° gear-up dive counted. *Run*
7. **The situation's fuel figure never changes,** and there is no fuel burn. *Run*
8. **Engine failure** lights OIL PX but not GEN or FUEL PX, and Np stays at 100%. Whether that is right is open. *Run*
9. **The setup map and 3D aircraft model are not released** on leaving. *Read*
10. **The module README gives an 86 KIAS clean stall;** the code flies 84. *Read*

## Not checked

- A real phone, iOS, a mobile network or the live relay. The QR code was not decoded.
- No unit tests for the link, the relay mailbox, the screens, the spin or most picks.
- Spin, attitude ball, map taps and Correct to in a browser.
- Manual pages.

## Checking a change

    node --test tests/unit/ep-tabletop/*.test.js

On 27 Dec 2026: 5 passed, 0 failed. Then open the tool, start a scenario, and check that the student side shows nothing you have not revealed.
