# Fight and Turn Sim

**What it is today.** Confirmed against `main` V2.695 on 27 Dec 2026. **This spec is part written: three sections are missing**, and each is marked "not written yet" below.

Two T-6s, Blue and Red, start apart, fly to the pass and turn. You compare their turns and see how each one spends its energy.

- Code: `src/modules/turn-fight/`. Its [README](../../src/modules/turn-fight/README.md) lists the files but is out of date.
- Shared formulas and T-6 numbers: [`shared.md`](shared.md).

**How sure we are.** No sign-off is recorded, and the home card says PROTOTYPE. Everything here is **simulated only, not flown by a pilot**.

| Mark | Means |
|---|---|
| Tested | A unit test checks the main behaviour, though not every number |
| Run | Seen by running the code, once per case. No browser was opened |
| Read | Read in the code only |

"Est." means an estimate. "Owner" means the owner's ruling. SMM is the Standard Manoeuvre Manual. Its pages, and the certificate's, are as cited in the code. They were not looked up again for this spec.

## First screen

The **BFM Energy Fight** box sets the mode:

- **Energy** (on at first): speed, height, thrust and drag change as each aircraft manoeuvres.
- **Simple**: level circles at a constant speed and G.

| Setting | Default | Range |
|---|---|---|
| Fight type | 2-circle | 1-circle or 2-circle |
| Start separation | 1.2 NM (est.) | 0.5 to 10 NM |
| Red off Blue's nose | 5° left (owner) | 0 to 180° |
| Red's aspect angle | 180° (owner) | 0 to 180° |
| Energy: start altitude | 10,000 ft (SMM 14.5 para 10) | Hard deck to 25,000 ft |
| Energy: merge speed | 220 KIAS (est.) | 40 to 316 KIAS, less up high (Mach 0.67) |
| Energy: hard deck | 6,000 ft above sea level (SMM 14.6 para 16) | 0 to 25,000 ft |
| Simple: speed | 220 KTAS (est.) | 60 to 400 KTAS |
| Simple: G | 5 (est.) | 1.1 to 9 |
| View and playback | 2D, 1×, paused | 2D or 3D; 0.5, 1, 2 or 4× |

*Defaults Run, ranges Read*

- **Setup:** five presets fill in a start. Changing the fight resets it, paused. View, playback speed, tags and paint do not. *Reset rule Run, rest Read*
- **Bad entries:** out-of-range numbers are refused. Simple warns above the T-6's stall line or 7 G (EASA type certificate), but still flies it. *Warning Tested, rest Read*

## Sections not written yet

Nothing below describes these three parts, and nobody has checked them for this spec. Ask in an issue before you change how any of them behaves.

| Section | Status |
|---|---|
| Advanced setup | **Not written yet** |
| Start positions | **Not written yet** |
| The basic turn fight | **Not written yet** |

## Views and playback

Switching view never resets the fight. *Read*

**2D** looks from above and zooms out to keep both trails in sight. It marks the pass (MERGE within 0.25 NM, PASS if wider) and draws a dashed line at the first nose-on. Data tags show speed, G and the current move, in KIAS with Energy on and KTAS with it off. *Read*

**3D** has three cameras:

| Camera | What it does |
|---|---|
| Overview (default) | Starts straight down and holds both aircraft, not the whole trail |
| Chase | 300 ft behind, 12° above. Scroll for 60 to 5,000 ft |
| Cockpit | Front or rear seat. Hold Shift to zoom 2.5 times |

Chase and Cockpit can look ahead, look around, or stay on the other aircraft. 3D also shows a floor line, a lift arrow, a 15° cone when one aircraft's nose is near the other inside 3,000 ft, the hard deck with Energy on, and a small panel of attitude, altitude, G and KIAS. These have no off switch. Sizes and distances are display choices, not flying limits. *Camera choices Tested, rest Read*

**Playback:** Space plays or pauses, and Home resets. The fight moves in 0.02 s steps, so frame rate doesn't change a Simple fight. Fights stop at 10 minutes. *Steps and Simple stop Tested, rest Read*

## Numbers with Energy off

| Where | Shows |
|---|---|
| Result | Turn rate, turn radius, range in NM including height, first nose-on |
| More detail | True airspeed, G, 360° time, off-nose angle, angle-off, time since the pass, aspect angle, bank |
| With **Climb and dive** on | Height change from each aircraft's own start, and height between them |

Rate, radius, G and bank describe the turn that was set, even before the turns start. *Run*

## Energy mode

It teaches energy management: trading height for speed and back, and reaching the 160 KIAS maximum-performance turn (MPT; SMM 14.3 para 6). Simple mode can't show this, because its speed never changes.

**Altitude graph.** Height against time for both aircraft, with the hard deck dashed. It shows in 2D only, updates at most 10 times a second, and has a text version with a row every 10 s. *Data Run, rest Read*

| Result row | Shows |
|---|---|
| Speed, altitude, G, move, range | KIAS, ft, G, the move being flown, and NM including height |
| To the MPT | Time and degrees of turn until first within 5 KIAS of the MPT speed (SMM 14.14), or first in the level turn above the deck |
| Flags | The four below, or None |
| First nose-on | Who, and seconds after the pass |
| Chase | Once a chase has started |
| Winner | A name, "Even fight: nobody gets behind", or "No winner" at 10 minutes |

**More detail** adds true airspeed, climb angle, bank, energy gain or loss (Ps, ft/s), energy height, and the angles between the aircraft. Aspect angle is 0° directly behind. *Run*

Flags are warnings, not walls:

| Flag | On when | Source |
|---|---|---|
| OVER G | Above 7 G, or 4.7 G while rolling | EASA type certificate; CS 23.349 |
| STALL | The pull needs more than the wing can give, or speed is below 84 KIAS | Est., scaled from a similar aircraft's data sheet |
| OVERSPEED | Above 316 KIAS, or Mach 0.67 up high | EASA type certificate |
| BELOW DECK | Below the hard deck. After the pass it also loses the fight | SMM 14.6 para 16 |

*G and stall limits Tested, all four flags Run*

## The Smart pilot

Smart flies both jets by default in Energy mode. You can instead set either jet's first move.

### First move

Chosen from speed at the pass. The split speeds are settings. *Tested*

| KIAS | Move | Source |
|---|---|---|
| Above 220 | Immelmann or pitch back, whichever starts a chase sooner in a 60 s trial (est.) | Owner; SMM 14.15 |
| 165 to 220 | Pitch back | SMM 14.17 |
| 155 to 165 | Maximum-performance turn (MPT) | SMM 14.14 |
| 120 to 155 | Slice | SMM 14.18 |
| Below 120 | Split S, or a slice if the deck is too close | SMM 14.16 |

- An Immelmann slower than 120 KIAS over the top (est.) is not picked.
- Below 155 KIAS and within 1,000 ft of the hard deck (est.), it flies the MPT.
- Moves pull up to 5 G (est.), or the shaker if lower.

### Later moves

- When a move ends, and every 3.5 s in a settled MPT, Smart tries each possible move 20 s ahead (owner). It takes the soonest win, or else the best position. Yo-yos are included.
- Deciding takes 0.5 s (est.). It flies on meanwhile.
- A set first move ends in the MPT and never re-picks. *Pick Tested, timing Read*

### The MPT

Above the deck, bank holds 160 KIAS (SMM 14.14 para 37). Near the deck it flies level, 300 ft above it (owner). *Tested*

### Chasing

| Rule | Value |
|---|---|
| Starts, nose on | Within 5° |
| Starts, clear advantage | Off-nose angle under 45°, or 65° with a big lead (est.) |
| Ends | Nose over 90° off for 2 s (owner) |
| Aim | Pure by default; lead, lag or a blend (SMM 12.30, 16.16) |

Head-on passes count by default (owner). *Starts Tested, ending Run*

### Safety

Smart breaks away from a close pass, pulls out of dives before the deck, and stays under top speed. These guide the pilot; they are not walls. *Deck and speed Tested, break Read*

### Judging the fight

| Event | Rule |
|---|---|
| Gun kill | 2 s held within 2,500 ft, nose within 15°, no more than 60° off the target's tail (est.) |
| Below the hard deck after the pass | That jet loses and climbs out (owner) |
| Collision | Closer than 35 ft; both tumble |
| Even fight | Both noses on together, and no chase |
| Otherwise | The first chaser is named winner |

The screen pauses at a kill. **Continue Engagement** runs the fight on, to 10 minutes. *Gun, collision and even fight Tested; deck loss Read*

## The T-6 model

Energy mode flies each aircraft as a point with a speed, a flight path and a bank. Every 0.02 s, G and bank bend the path, and thrust minus drag changes the speed. *Tested*

Limits use the model's indicated airspeed, which leaves out compressibility. Motion uses true airspeed. Standard day, no wind. *Read*

Thrust and drag are solved from the published top speed and climb rate, not read off a chart. See [`shared.md`](shared.md#aircraft-numbers). *Tested*

| Item | Value | Source |
|---|---|---|
| Weight | 6,100 lb, no fuel burn | Owner |
| 1 G stall | 84 KIAS | Est. |
| Shaker | 94% of the stall-line G. The simulated pilot stays under it | SMM 14.14 para 33 |
| G limits | 7, or 4.7 when rolling faster than 15°/s (est.) | EASA type certificate; CS 23.349 |
| Top speed | 316 KIAS or Mach 0.67, whichever is slower. Mach takes over at about 17,570 ft | EASA type certificate |
| Roll rate | 90°/s, 30% of that when stalled | Est. |
| Roll acceleration, G onset | 360°/s², 6 G/s | Est. |
| Mid-range throttle | 50% of full thrust | Est. |

Best level sustained turn at full power, held at the shaker. *Run*

| Height | Rate | Speed | Radius |
|---|---|---|---|
| Sea level | 20.2°/s | 148 KIAS | 710 ft |
| 10,000 ft | 16.4°/s | 141 KIAS | 970 ft |
| 20,000 ft | 12.2°/s | 128 KIAS | 1,400 ft |

**These sustained turn rates have not been checked against any outside figure.** The model matches the published 270 kt at 1,000 ft and 3,100 ft/min climb because it was solved from them. The published time to 18,000 ft was used to tune an estimate. So neither is independent proof. *Tested*

## Data, privacy and failure

It uses no outside data, and sends or exports nothing. *Read*

The browser remembers the settings, the view and the open columns. It doesn't keep the fight, its results or the preset's name. **Reset to Standard Defaults** restores everything except the view and the open columns. *Run*

| Problem | What happens | Mark |
|---|---|---|
| Browser storage is blocked or full | Settings last for this visit only | Tested in the shared store |
| Saved settings are damaged | All defaults return. If one value is bad, only that one does | Run |
| Energy start numbers don't fit together | A note says why. The fight flies the default heights, speeds, hard deck and separation | Run |
| The energy engine refuses another setting | A note says why, and every energy setting flies at its default | Run |
| 3D can't start, or stops | Back to 2D with a note, and the fight carries on | Read |
| The altitude graph can't load | It stays blank with no message. The text version still works | Read |
| The computer is slow | An Energy fight runs slower instead of jumping | Read |

## Deliberate: don't "fix" these

This list covers only the sections written so far.

| It looks wrong, but | Why |
|---|---|
| Simple flies a G the T-6 can't pull | It warns and lets you see the result |
| Going past a limit in Energy raises a flag and doesn't stop the aircraft | Published limits are references. You should see what it cost |
| Steps left over in a slow frame are dropped | Catching up would make the picture stutter |
| An unworkable start keeps the numbers you typed | You can correct them. The note says what is being flown |
| Top speed sits about 9 kt under what an airspeed indicator would read up high | Holding the model to the indicator's number would fly it too fast |
| The shaker here differs from the one in the shared split S | Both rules are intended |
| 3D doesn't come back by itself after the graphics card resets | You choose when to reopen it |

## Known faults

1. **The preset box can show the wrong name.** It opens on "Neutral High-Aspect Merge (Default)", which is 250 KIAS and 175° aspect. The opening fight is 220 KIAS and 180°. *Values Run, box Read*
2. **"To the MPT" stops at the first touch of the speed**, even if the aircraft doesn't hold it. *Run*
3. **The Chase row says "Holding the MPT" for any aircraft that isn't chasing**, whatever it is doing. *Run*
4. **The Winner row can change** later in the same fight. *Run*
5. **After Continue Engagement the 10-minute stop isn't noticed.** The clock should freeze with no message. *Stop Run, screen Read*
6. **Times are mixed.** First nose-on counts from the pass, other events from the start. *Run*
7. **With Energy off, the 3D panel's KIAS is blank** and its altitude is height from the start level. *Run*
8. **With Energy on, the pass mark in 3D sits at sea level.** *Read*
9. **Arrow keys and plus and minus do nothing in Chase and Cockpit.** *Read*
10. **Climb and dive has no side view.** The code for it is there but nothing uses it. *Read*
11. **Some on-screen words are out of date.** The stall help says 86 (the default is 84), and the altitude and About notes describe an older T-6 model. *Read*
12. **Smart can fly itself into a stall late in a fight.** From the default start, Red began an Immelmann at 203 KIAS and ended it at 51. *Run*

## Not checked

- The three sections marked "not written yet".
- Nothing was opened in a browser, so no picture has been seen for this spec.
- No unit test covers this tool's saved settings, presets, resets, failure notes or result text.

## Checking a change

    node --test tests/unit/turn-fight/*.test.js

Result: 306 tests, all passing, in about 80 seconds. Then open the default start, change a setting, reload, and fly the fight in 2D and 3D.
