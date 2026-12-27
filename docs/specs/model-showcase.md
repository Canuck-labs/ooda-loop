# Model Showcase

**What it is today.** Confirmed against `main` V2.686 on 27 Dec 2026. What we want it to become is in [`open-work.md`](../open-work.md#model-showcase), never here.

Look closely at the CT-156 Harvard II 3D model, on its gear or flying, from outside or either seat. It is a picture, not a simulator: no terrain, weather or flight model.

Code: `src/modules/model-showcase/` ([README](../../src/modules/model-showcase/README.md)). The aircraft is shared code in `src/ui-kit/`.

**How sure we are.** Each section ends with one of these marks:

| Mark | Means |
|---|---|
| Tested | A unit test checks the main behaviour, though not every number |
| Run | Seen working in a browser or by running the code |
| Read | Read in the code only |

No pilot sign-off is recorded. The home card says prototype.

## First screen

Outside, on a slow turntable: on the gear, propeller feathered, engine off, flaps up, High detail. Numbered 122, serial 156122. *Run*

## What it does

| Control | Behaviour |
|---|---|
| Outside | Drag to orbit, scroll to zoom (5 to 140 ft), double-click to reset |
| Front or rear seat | Drag to look round, hold Shift to zoom |
| On the ground, Flying | Flying raises the gear and starts the flight cycle |
| Gear | In the air only. 6 s of travel (owner's ruling) |
| Flaps UP, TO, LDG | Ground or air. 6 s from UP to LDG (estimate) |
| Manoeuvre | Off eases to wings-level cruise |
| Graphics | High or Performance, swapped without a reload |
| Weathering, Relief | Soot and wear, panel-line depth. Saved and shared by every view |

*Buttons Run; limits and travel times Read*

**Flight cycle.** A 99 s loop, flown in place. Instruments, control surfaces, stick and power lever follow it. All numbers are estimates, accepted by the owner for a picture.

| Leg | Attitude | Speed (indicated) | Torque |
|---|---|---|---|
| Cruise | 2° nose up | 180 KIAS | 55% |
| Turns | 25° bank | 180 KIAS | 55% |
| Climb | 8° nose up, +1,200 ft/min | 160 KIAS | 85% |
| Descent | 4° nose down, -1,000 ft/min | 195 KIAS | 22% |

*Tested for bank, turn direction, G, and climb and descent rates. Pitch angles, torque, speeds and leg times Read*

**Performance** uses lighter shapes and half-size pictures (4.7 MB of files against 14 MB), and its engine displays are not live. Only High draws a real shadow and floor reflection, outside on the ground. *Read; shadow Run*

## Who owns the aircraft's shape

| What | Where | Its job |
|---|---|---|
| Master shape | Blender files in the owner's separate, private model repository | The one source for shape and size of the outside, gear and cockpit |
| Delivered copy | `public/models/ct156/`: `high/`, `performance/`, `delivery.json`, `ct156-points.json` | What you normally see. The points file places eyes, hinges and instrument faces |
| Code-drawn aircraft | `src/ui-kit/ct156-model.js` and `ct156-cockpit.js` | Shows if a file fails to load. Delivered shapes are also loaded into its structure |

So the code-drawn copy is not dead code. Code also draws the paint, numbers, decals, glass and live instruments, and moves the gear and surfaces. The owner has approved retiring the backup shapes later, once the files have been seen working everywhere they are used.

To change a shape, change the Blender master and import a new delivery. The import tool the code names is not in this repository. *Read*

## Data, privacy and failure

- Everything loads from the tool's own site. Nothing is uploaded. Only the two sliders are saved, in the browser.
- No 3D support (WebGL 2), or the 3D code fails to load: a message replaces the view.
- Model files fail: the code-drawn aircraft shows, with console warnings only.
- A file from a different delivery than `delivery.json` names is refused.

*No-WebGL and failed files Run; the rest Read*

## Deliberate: don't "fix" these

| It looks wrong, but | Why |
|---|---|
| Real-time shadows work here, though switched off for the whole tool | This view alone is allowed. Leave the global switch off |
| No shadow or studio lighting in the seats | Both washed the cockpit out to near white |
| The airframe never takes its own shadow | Soft shadows are already baked into the pictures |
| The code-drawn shape differs from what you see | The delivered file may differ. Don't edit one to match the other |
| The model sits 2.5° nose down inside its own frame | On level ground the attitude indicator then reads 2.5° nose up with the propeller axis level (owner's measurement) |
| The loader rejects quantized model files | The app reads positions as plain floats |
| The flight ignores the shared flight model | It is a picture, borrowing only turn rate, G and airspeed maths |
| Opening the page always picks High | It shows the best model |
| Some camera functions have no caller | The code says they are for filming the home card |

## Known faults

1. **Slider values are cut off** at 1366×768 unless you scroll the controls sideways. *Run*
2. **Performance stays on after you leave**, so views with no Graphics switch use it. *Read*
3. **Performance files are not kept for offline use.** Offline, that level can fall back to the code-drawn aircraft. *Read*
4. **Without 3D support the buttons stay live** and do nothing. *Run*
5. **The hint** says double-click resets the zoom. It also resets the angle. *Read*
6. **The README and code comments point to "design notes"** that are not here. *Read*

## Not checked

The cockpit while flying, moving parts by eye, a real graphics card, speed, narrow screens, touch, screen readers and offline use. The camera has no keyboard control.

## Checking a change

    node --test tests/unit/model-showcase/*.test.js

Expect 1 pass; it covers the flight cycle only. Then look at `#/model-showcase`: outside and both seats, ground and flying, High and Performance.
