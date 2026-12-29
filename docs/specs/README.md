# OODA LOOP: the whole app

**What it is today.** Confirmed against `main` V2.686 on 27 Dec 2026. What we want it to become is in [`open-work.md`](../open-work.md), never here.

One web page with eight tools for T-6 / CT-156 Harvard II training and debriefing. It runs in a browser with nothing to install. For training and discussion only, never for flight planning or real flying.

## Read these

1. This page.
2. [`shared.md`](shared.md), if you touch anything outside one tool's folder, or any flight maths.
3. The spec for the tool you will change.

| Tool | Folder in `src/modules/` | Spec | How sure we are of the flying |
|---|---|---|---|
| Debrief Viewer | `debrief` | [Spec](debrief.md) | Replays recorded tracks. Its corrections and gap filling are estimates |
| Formation Simulator | `turn-sim` | [Spec](turn-sim.md) | Simulated only |
| Fight and Turn Sim | `turn-fight` | **Part written:** [Spec](turn-fight.md) | Simulated only. Three sections not written yet |
| Traffic Pattern Sim | `traffic` | [Spec](traffic.md) | Simulated only |
| EP Tabletop | `ep-tabletop` | [Spec](ep-tabletop.md) | Simulated only |
| Advanced Mission Sets | `run-in-sim` | **Spec not written yet** | Not checked |
| SOF Dashboard | `sof` | [Spec](sof.md) | No flying. Weather limits are tested; live services were not checked |
| Model Showcase | `model-showcase` | [Spec](model-showcase.md) | A picture, not a simulator |

"Simulated only" means the computer has run it, and no pilot has watched it in the app and accepted it. No tool has a recorded pilot sign-off. That includes the Debrief Viewer, though its card has no PROTOTYPE badge. Advanced Mission Sets has no spec, and the Fight and Turn Sim's is part written. Both have deliberate choices that aren't written down, so ask in an issue before you change how they behave.

## How it fits together

- The app frame shows Home and opens one tool at a time.
- Every tool uses the same flight maths, aircraft numbers, airfields, weather code and 3D parts. A change there can move every tool.
- The Traffic Pattern Sim also flies its two-ships with the Formation Simulator's wingman.
- There are no accounts. What you load or type stays in your browser unless a spec says otherwise.
- Each spec lists the outside services its tool asks for, and what the screen shows when one fails.

## How to read a spec

Each fact carries a mark for how it was checked:

| Mark | Means |
|---|---|
| Tested | A unit test checks the main behaviour, though not every number |
| Run | Seen working in a browser or by running the code |
| Read | Read in the code only |

"Est." means estimate. "The owner" and "the co-author" are the app's two authors.

| Short form | Means |
|---|---|
| SMM | CT-156 Harvard II Standard Manoeuvre Manual |
| EFIG | The school's instructor guide slides |
| Gen Book | The school's Harvard II aide-memoire |
| Wing Flying Orders | 15 Wing Moose Jaw's flying orders |
| Orders B2 | 2 CFFTS Orders, Book 2 |
| AIF | A wing notice to aircrew, cited by number |
| CAP GEN | Canada Air Pilot, general pages |
| Grob team | The CT-102B instructors' figures, passed on by the co-author |
| EASA sheet, CS 23 | European type certificate data sheet, and design rules for light aircraft |
| AFMAN 11-202V3, AETCMAN 11-248 | US Air Force flying rules, and its T-6 training manual |
| KIAS, KTAS | Knots indicated airspeed, knots true airspeed |
| 3/9 line | The line through an aircraft's wingtips, 3 o'clock to 9 o'clock |
| Sweep | How far behind Lead's 3/9 line a wingman sits, in degrees |
| DFP | Debrief focus point: a marked moment to talk about |
| Low, Mid, High block | 6,000 to 10,000, 10,500 to 15,500 and 16,000 to 19,000 ft above sea level |

A page reference tells you where a number came from. The publications are not in this repo, and you don't need them to work on the code. Never add their text, pictures or chart values.

## If a spec and the code disagree

Say so in your pull request. Don't change either one to match without asking. If your change alters what a tool does, update its spec in the same pull request.
