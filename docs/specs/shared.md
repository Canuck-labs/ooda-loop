# Shared parts

**What it is today.** Confirmed against `main` V2.686 on 27 Dec 2026. What we want it to become is in [`open-work.md`](../open-work.md#shared-parts), never here.

The frame, flight maths, aircraft numbers, storage, weather, airfields and screen parts that every tool uses.

| Part | Code |
|---|---|
| App frame: home, header, settings, reports | [`src/shell/`](../../src/shell/README.md), `src/app.js` |
| Flight maths and aircraft numbers | [`src/core/`](../../src/core/README.md) |
| Storage | [`src/storage/`](../../src/storage/README.md) |
| Weather reports and limits | [`src/wx/`](../../src/wx/README.md) |
| Airfields, runways, airspace | [`src/airfields/`](../../src/airfields/README.md) |
| Screen parts, maps and 3D aircraft | [`src/ui-kit/`](../../src/ui-kit/README.md) |
| Relay, our small server | [`relay/`](../../relay/README.md) |
| Build and offline copy | `vite.config.js`, `tools/service-worker.mjs` |

**How sure we are.** Each section ends with one of these marks:

| Mark | Means |
|---|---|
| Tested | A unit test checks the main behaviour, though not every number |
| Run | Seen working in a browser or by running the code |
| Read | Read in the code only |

No sign-off is recorded for the shared parts. The T-6 numbers are simulated only, not flown by a pilot. "Est." means estimate.

## First screen

The site opens on Home, with eight cards. All but the Debrief Viewer say PROTOTYPE. The header has the version, clock, **Settings** and **Report a problem**. Notes on Home say the tool is for training only, and list what no pilot has flown yet. It starts with Zulu first, card videos following the computer's motion setting, and Moose Jaw (CYMJ) as the home field. An unknown address opens Home and says so. *Run*

## Rules every tool shares

| Rule | Built? |
|---|---|
| Nothing overlaps or is cut off at 1280 px wide and up. A note appears below 1180 px | Yes for Home, About and six tools, first screen only, menus closed. *Run*. Exception: [3D labels in the Debrief](debrief.md#known-faults) |
| No dead buttons. A control that can't act is greyed, with the reason | Not checked. A browser test covers it, but was not run |
| Works offline after one visit | Yes, with the exceptions under "Offline and updates". *Run* |
| Zulu first, local beside it. One setting swaps them | Yes in the header. *Run*. Local time follows the home field. *Read* |
| Every blank or estimated number says why | In part. Weather says unknown or incomplete, and the CT-102B and CT-157 are flagged. The T-6's estimates are not flagged on screen. *Read* |
| Published limits are references, not walls | In part. Core's `availableG` stops at the G limits. Each tool's spec says where it warns and where it holds. *Read* |

## What a tool must provide, and what it gets

A tool exports `{ mount(root, app) }` and may return a clean-up function. It is listed in `src/shell/registry.js`.

`app` gives it settings, airfields, formation standards, example tracks, its own storage, a scheduler, time, listeners, shortcuts, a status line, a question before unsaved work is lost, and a way to add details to a problem report. `src/shell/host.js` has the full list.

- One tool is open at a time. Closing it stops its timers, animation, listeners and shortcuts, even if its own clean-up fails. *Tested*
- Tests refuse `setInterval`, direct `localStorage`, `innerHTML`, `!important` and a static `three` import. Use `app.scheduler`, `app.storage` and `h()`. *Tested*
- A tool that fails to open shows a card with **Report a problem** and **Home**. *Read*

## Units and signs

| Thing | Convention |
|---|---|
| Position | Feet, x east, y north, on a flat earth. Only good near its reference point |
| Heading in code | Radians, 0 = east, counter-clockwise. Compass degrees only on screen and in some edge functions |
| `wind.js` | Compass degrees in and out. Wind is where it blows **from** |
| Positive to the right | Crosswind, crab, bank, distance off a leg |
| Positive to the left | Relative bearing, a wingman's sideways distance in `standards.js` |
| Headwind, closure | Headwind is positive. Closure is positive when the range shrinks |
| Aspect | 0° behind the target, 180° on its nose |
| Atmosphere | Standard day. Density is constant above 11 km, so nothing is valid well above 36,000 ft |

*Tested, except the high-altitude limit: Read*

**Airspeed.** Names end in `Kias`, `Ktas` or `gsKt`. Only compare the same kind. The model's indicated airspeed is true airspeed times the square root of the density ratio, with no compressibility. The airspeed dial includes compressibility, so there are two top-speed functions:

- `maxKiasT6A`: what the dial reads. Use it on screen.
- `modelMaxIasT6A`: the limit on the model's own airspeed. Use it to hold an aircraft to Mach 0.67. *Tested*

Inputs must be finite. The angle functions never finish if given infinity, so check typed values first. *Read*

## Aircraft numbers

One set of formulas (`aircraft-performance.js`) serves three aircraft.

### T-6A (CT-156 Harvard II)

Thrust and drag come from the published figures listed in `src/core/t6a-airframe.js`. Clean drag and propeller efficiency are solved from the published top speed and climb rate. *Tested*

| Number | Value | Source |
|---|---|---|
| Flown weight | 6,100 lb | The owner's ruling: a normal ride, mid-sortie |
| Clean 1 G stall | 84 KIAS at 6,100 lb, 86 at 6,500 lb | Est., scaled from a Pilatus PC-9M data sheet |
| G limits | +7 and -3.5 | EASA type certificate sheet IM.A.636 |
| Rolling G limits | +4.7 and 0 | CS 23.349; published trainer requirement |
| Manoeuvring speed (VO) | 227 KIAS | EASA sheet |
| Top speed | 316 KIAS or Mach 0.67, whichever is lower | EASA sheet |
| Roll rate | 0.58°/s per knot of true airspeed, up to 200°/s | Est. |
| G onset | 4 G/s, never over 6 G/s | Est. |
| Stick shaker | 7 kt above the stall, so 91 KIAS | Est. |
| Gear and flap drag | See the code | Est., tuned to SMM 13.6 para 13 and 4.21 para 51 |

**Glide speed comes from two places.** Core computes its own best glide from the model's drag. It comes out at 125 KIAS clean and 105 with the gear down, both estimates, with no SMM source. The SMM figures are 125 KIAS clean and 120 with the gear down (SMM 13.5 para 8, 13.14 para 26). They are cited only in the Traffic Pattern Sim. That tool and the EP Tabletop fly them. The clean speeds agree; the gear-down speeds don't. *Run for core, Read for the tools*

### CT-102B Astra II and CT-157 Siskin II

Neither set comes from a manual. Each number has a source label in its file. Some labels name notes or decision numbers that aren't in this repo; ask in an issue if you need one.

| | CT-102B | CT-157 (PC-21) |
|---|---|---|
| Marked estimate | 16 of 25 entries | 13 of 27 entries |
| Pattern weight | 3,200 lb, est. | 6,400 lb, est. |
| Clean stall | 68 KIAS, est. | 92 KIAS: maker's calibrated figure, taken as indicated |
| G limits | +6 and -4, public | +8 and -4, public |
| Top speed | 240 KIAS, est. | 370 KIAS: public equivalent airspeed, taken as indicated |

"Public" and "type certificate" figures are marked unchecked in the code. The CT-157's were read through search summaries only. The CT-157 set is a proposal the owner has not accepted. Roll rate and G onset are the T-6's estimates. Neither type has glide or stick-shaker data, so asking for them throws an error. *Run*

## Weather and airfields

| Rule | Value |
|---|---|
| Reports | MET Norway first, then Datamask for missing fields. Every 5 minutes |
| Stale | A METAR after 75 minutes by its own time. A TAF when its period ends |
| Home needs an alternate | Below 2,000 ft or 3 SM for a local ride (default), below 3,000 ft or 3 SM for a cross-country (Gen Book p.7) |
| On the limit | Below is red, exactly on it is yellow, unknown is never "within" |
| Alternates | CYQR, CYYN and CYXE at first, up to 6. Minima by approach type (Canada Air Pilot, CAP GEN) |
| Alternate not set up | Judged at 600 ft and 2 SM, which may be lower than its real minima. It can still read "Meets minima", with only a small note. See the [SOF's known faults](sof.md#known-faults) |

*Tested*

Runways and airspace are for drawing only, never navigation. Runways come from the owner's measured points at Moose Jaw, the FAA for US fields and OurAirports elsewhere. Airspace comes from the Canadian handbook and the FAA. *Read*

The home field and alternates can be changed only in the SOF Dashboard's settings. *Read*

## Offline and updates

- The first visit keeps 157 files, about 41 MB, on the computer. Home itself is about 0.4 MB. *Run*
- After it, Home, About and six tools opened with the network off. The other two were not tried. *Run*
- **Not kept:** card videos, the example flights until opened, the CT-156's Performance model files and the Traffic hot-spot data. *Read*
- **Always needs a connection:** live weather and traffic, map pictures, ground heights, the phone link and reports. *Read*
- If any one file fails to download after its retries, there is no offline copy until a later visit. *Read*
- A new version waits until someone presses **Reload**. *Tested*

## Data, privacy and failure

| If this fails | Then |
|---|---|
| Both weather sources | The last report stays, with its age. *Tested* |
| A satellite tile | Two more tries, then it stays blank. *Read* |
| A ground-height tile | One more try, then that part stays flat. *Read* |
| US airspace file | "Airspace unavailable (couldn't load)". *Read* |
| A 3D model file | A simpler stand-in stays on screen. *Read* |
| Browser storage | Settings last for the visit, and the Settings box says so. *Tested; message Read* |
| A report too long for a GitHub link | It says so and offers **Copy report**. *Read* |

Settings stay in the browser. **Report a problem** opens a filled-in issue on this project's public GitHub page, with the text, page, version, browser and some details from the open tool. Nothing is posted until the person posts it there. The link drops anything after `?` in the address, because the phone link's key is there. *Read*

**The relay** reaches services that refuse web pages: live traffic, NOTAMs, alerts and fronts. It also carries the EP phone link and the SOF's shared notes and sign-out log. It treats every reply as untrusted. Keys live in the host's settings, never in the repo. *Tested for traffic and US weather; the rest Read*

**Set your own address before deploying.** Change the allowed site in `relay/lib.js` and `relay/wrangler.toml`, the relay address in `src/wx/relay.js`, and the address that problem reports go to in `src/shell/report.js`. The allowed site only stops other web pages. It is not access control, so anything a route returns should be safe for anyone to see. The phone link runs only on the Netlify copy. The shared notes and log run only on the Cloudflare copy, and need a database and code first.

## Deliberate: don't "fix" these

| It looks wrong, but | Why |
|---|---|
| Headings are radians from east in the code, but compass in `wind.js` | One convention inside. Winds and routes are given in compass degrees |
| Core's gear-down glide isn't 120 KIAS | It is the model's own best glide, not a checklist speed |
| Model airspeed leaves out compressibility | Holding the model to the dial's speed would let it pass Mach 0.67 |
| CT-102B and CT-157 glide calls throw | A missing number is never invented, or borrowed from the T-6 |
| Level-turn G is never below 1.01 | A level turn can't exist at 1 G |
| Numbers that look right are labelled estimates | The label goes only when a manual page or the owner's ruling backs them |
| Some airfields have no elevation | Unknown stays unknown. Never fill it with a guess |
| The version in `version.js` and `index.html` is behind | The build stamps it. Hand edits cause merge conflicts |
| `preview: { cors: false }` | With it on, the offline test checks a server unlike the real one |
| The relay ignores a bad allowed-site entry | It must never widen to "allow all" |
| The cockpit dials stop updating while the panel is out of view | They catch up when you look back |
| Aircraft shadows and clouds are switched off in the code | The owner chose this. The Model Showcase keeps one shadow |
| `runway-ends.js` and the airspace `dah/` and `faa/` files look machine-made | They are. Run the tool again; don't edit them |
| There is a second, code-drawn CT-156 | It is the fallback when a model file can't load |

## Known faults

1. **An alternate with no minima entered can read "Meets minima"** at 600 ft and 2 SM, though its real minima may be higher. *Run*
2. **Airspace and US runway data have to be loaded by hand** when each edition ends: 18 Feb 2027 for airspace, 21 Jan 2027 for US runways. After that the SOF says "out of date"; the Debrief says it for airspace only. The import tools aren't in this repo. *Run*
3. **T-6 estimates aren't flagged.** Its set has no source list, so the check that marks the other two types finds nothing. *Run*
4. **Offline Performance graphics.** The Performance model files aren't kept, so offline those views should fall back to simpler shapes. *Read*
5. **Static thrust is probably too high:** 3,734 lb at sea level. Don't rely on the model near zero airspeed. *Run*
6. **3D sky light comes from the north, not from above.** *Read*
7. **Some comments and READMEs are out of date.** For example, the CT-102B file says nothing flies it yet, though Traffic does. *Read*

## Not checked

- No live service, relay or published site was called.
- No unit test covers ground heights, map tiles, dialogs, or the relay's phone link, notes, log, Canadian NOTAMs and fronts.
- The browser tests were not run. Menus, other screen sizes and phones were not looked at.
- No number was compared with its certificate, data sheet or manual page, only with the source named in the code.
- How Fight and Turn Sim and Advanced Mission Sets use these parts.

## Checking a change

    node --test tests/unit/core/*.test.js tests/unit/shell/*.test.js tests/unit/storage/*.test.js tests/unit/airfields/*.test.js tests/unit/wx/*.test.js tests/unit/relay/*.test.js tests/unit/ui-kit/*.test.js tests/unit/tools/*.test.js tests/unit/source-rules.test.js

Run `npm ci` first. Expect 452 tests, no failures and three marked "todo": they wait for the alternates' minima to be filled in, and for the "Incomplete" reading. A change to core can move every aircraft, so also open the tools that use it and look.
