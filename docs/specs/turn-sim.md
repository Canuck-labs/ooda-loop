# Formation Simulator

**What it is today.** Confirmed against `main` V2.686 on 27 Dec 2026. What we want it to become is in [`open-work.md`](../open-work.md#formation-simulator), never here.

Press a formation or manoeuvre, watch Lead and one or three wingmen fly it, and read whether they ended in position.

- Code: `src/modules/turn-sim/`, with the flying in `live/`. The [flying README](../../src/modules/turn-sim/live/README.md) lists the folders but is out of date.
- Shared formulas and T-6 numbers: [`shared.md`](shared.md).

**How sure we are.** Each section ends with one of these marks:

| Mark | Means |
|---|---|
| Tested | A unit test checks the main behaviour, though not every number |
| Run | Seen by running the flying code from the default start, once per case |
| Read | Read in the code only |

**No sign-off is recorded, and the home card says PROTOTYPE.** The owner watched and accepted earlier versions of the close formations and fluid manoeuvring in the app; they have changed since. Today's fighting wing, line abreast turns, rejoins, training errors and T-6 numbers are **simulated only: no pilot has watched and accepted them**. So is **all of the 4-ship**.

"Est." means an estimate. "Owner" means the owner's ruling. SMM is the Standard Manoeuvre Manual.

## First screen

| Item | Default |
|---|---|
| Ships | 2-ship, #2 on Lead's right |
| Formation | Fighting wing: 625 ft from Lead, 45° back, 50 ft below (owner) |
| Speed | 200 KIAS. Lead then holds 65% torque, so it creeps up to about 218 KIAS |
| Height, wind | 8,000 ft (est.), still air |
| Line abreast spacing | 5,000 ft |
| View | 3D from above, paused |

Choosing 4-ship starts again in Spread 4. *Run; view Read*

## Two ways of flying

- **Live wingman.** He flies step by step from what he sees of Lead, about 0.3 s late in close formation and 0.4 s late elsewhere.
- **Older planned path.** The whole path is worked out at the press, then replayed.

The dashed line ahead of a live wingman is a trial run of the same flying, not a path he follows.

### 2-ship

| Move | Flown by | Mark |
|---|---|---|
| Holding any formation, and turns in all of them | Live | Tested for echelon and fighting wing, Run for the rest except the line abreast hold (Read) |
| Changes between close formations, out to fighting wing, out to line abreast | Live | Tested; corner Run |
| Rejoins from fighting wing or line abreast, and the overshoot | Live | Tested |
| Moving #2 to a spot you click in the fighting wing cone | Live | Tested |
| Fluid manoeuvring | Live, with its own separate pilot | Tested |
| **Lag roll** | Planned path | Run |
| **The break in break and rejoin** (the rejoin after it is live) | Set path | Run |

### 4-ship

| Move | Flown by |
|---|---|
| Holding and turning in finger, echelon, box, line astern, route and fighting wing | Live |
| Changes between those close formations | Live |
| Fighting wing to finger, echelon or route, straight ahead or with Lead turning into #2 | Live |
| **Fighting wing to box or line astern** | Planned path |
| **Any close formation out to fighting wing** | Planned path |
| **Everything in Spread 4, Fluid 4 and the offset box**, and changes to or from them | Planned path |
| **Rejoins with Lead turning away from #2**, and the **G-warm** | Planned path |

Fluid manoeuvring and training errors are 2-ship only. The shackle is offered to the 4-ship only in the offset box, and the cross turn never. No test in the normal run flies the 4-ship. *Run in part, the rest Read*

## Stations

Distances are centre to centre, from Lead to #2.

| Formation | Where he aims | The card says IN POSITION within | Source |
|---|---|---|---|
| Fighting wing | 625 ft at 45°, 50 ft below; 650 ft in a turn | 500 to 1,000 ft and 30 to 60° back, plus a margin of 100 ft and 5°. Height within 0.4 of the distance | SMM 12.29 para 69; owner |
| Line abreast | The spacing you set, level | 4,000 to 6,000 ft (100 ft margin), up to 10° back or 100 ft ahead, 2,000 ft of height | SMM 16.18 para 49 |
| Echelon | 16 ft back, 40 out, 3 down | 5 ft each way | SMM 12.4 sight lines on our 3D model; owner |
| Route | 75 back, 121 out, 3 down | 5 ft each way | SMM 12.6 para 15; owner |
| Line astern | 43 back, 17 down | 5 ft each way | SMM 12.5 para 13; height owner |
| Corner | 43 back, 40 out, 17 down | 5 ft each way | SMM 12.20 para 45; owner |

A change to a close formation is finished when he is also under 5 kt of closure and within 10° of Lead's bank. The data tag judges only distance while Lead manoeuvres.

**4-ship:** fighting wing is 650 ft from the aircraft ahead, #2 at 60° and the others at 45°, each 60 ft lower than the last when entered from a close formation. From Spread 4, Fluid 4 or the offset box it keeps their 300 ft stack. #3 and #4 are opposite #2 (SMM 16.38 para 104; angles owner). Spread 4 puts #2 300 ft above Lead, #3 300 below and #4 600 below. The offset box's rear pair sits 7,000 ft back (SMM 16.41 para 109). Going out to fighting wing and to Fluid 4, each wingman steers gently for his place, laid out on Lead's heading. Dropping back to fighting wing they move out to the side from the start: #2 straight for his place, #3 and #4 half way (estimates). From Spread 4 back to fighting wing with Lead turning into #2, #3 and #4 point across the inside of the turn at where their places will be, 300 and 600 ft low, and come up into them from behind (estimates). Lead rolls out when #4 is on his place, at about 90 s; #4 then climbs to his height, and all is done in about 2 min 20 s. Nobody comes inside 500 ft. Into the offset box, left or right, everyone turns toward the side #2 is on: with #2 on the right both are an in-place 90 right (AFM8 four-plane brief pp.21-22, owner). Each flies his own 90 in place at Lead's 3 G; the one on the inside waits for his leader to pass ahead before he turns. Then they spread to line abreast with the same gentle steering. He settles without rocking from side to side; the gains are estimates, and none of them caps his bank. *2-ship Tested, 4-ship Read; the wingmen's bank Tested*

**Fighting wing has two aim points in the code:** 625 ft and 50 ft below for the live wingman, and 750 ft and 60 ft below in `live/slots.js` for the older planned paths. Don't change either to match the other without asking.

There is **no score**: the card gives words such as TIGHT or FORE, and the numbers.

## Turns

| Turn | How Lead flies it |
|---|---|
| Close formation | 30, 45 or 60° of bank, 60° at first. He takes 8.25 s to roll in, so #2 can stay with him (owner) |
| Fighting wing | 60° of bank at first; 30 or about 70° can be chosen |
| Line abreast | 3 G, about 71° of bank (SMM 16.18 para 50) |
| Shackle and cross turn | As line abreast, with #2 aiming to pass 300 ft above Lead (SMM 16.13 para 31) |

Line abreast has delayed 90 and 45, check turn (20°, est.), in-place 90, hook, shackle and cross turn. *Close and fighting wing Tested, line abreast Run*

## Rejoins

1. **Turning.** Lead turns at 30° of bank (SMM 16.20 para 65). #2 holds a line 30° off Lead's tail to the **decision point**, 190 ft from Lead (owner; the figure is est.; adjustable from 60 to 250 ft), closing at about 10 kt (owner). With Lead turning into him he rolls in once, smoothly, with Lead, and flows through route into echelon without a snap in bank, G or power (owner; the rates are est.). *Simulated only.*
2. **Straight ahead.** #2 lines up behind Lead with about 25 KIAS of overtake (EFIG p.371; owner), then steps out to the side.
3. **Slowing down.** Power first, then the speed brake. If both together aren't enough, he overshoots: outside and below Lead (SMM 12.27 para 65), then tries again.
4. **4-ship.** #2, #3, then #4. Each starts once the one ahead is slowing at route.

Lead flies 200 KIAS (190 to 230) outside line abreast and 220 KIAS in it. 2-ship *Tested*, 4-ship *Read*

## Limits: which are walls and which are targets

| Limit | Value | Kind |
|---|---|---|
| Distance from Lead | 33.4 ft centre to centre, one wingspan | **Collision distance, never crossed.** Always on for the live wingman (owner; SMM 12.27 para 65). A live 4-ship rejoin that would break it is refused |
| Aircraft | 7 G (EASA type certificate); roll rate, thrust and stall from the T-6 model | **Aircraft limits** |
| #2's normal G | 5 G, flagged above it (SMM 16.17 para 44a) | Target |
| Planned moves | 4.5 G (owner) | Target |
| #2 in fighting wing | 1.5 G more than Lead, up to 6 G when it gets tight (owner and est.) | Target that opens up |
| 500 ft bubble in tactical flying | Aims to stay outside (SMM 16.17 para 44c) | Target |
| Spacing | 1,000 to 20,000 ft can be typed; flagged outside 4,000 to 6,000 | Only the outer range is refused |
| Lead's G | Flagged above 4 G in fighting wing and 3 G in close formation (Orders B2 ch 8) | Target |

*7 G and the wingspan Tested on the main 2-ship moves; the rest Read*

## Fluid manoeuvring

It starts only from fighting wing, and **Terminate** brings #2 back there. Both aircraft are at full power. Lead can fly turns, climbs and descents, a loop (200 KIAS or more), wingovers, a barrel roll and a standard sequence. #2 aims for 600 ft, adjustable from 500 to 1,000 ft (SMM 16.17 para 42). *Tested*

## Training errors

You can start #2 out of place or off speed, make him roll in early or late, or pick an error at random. The sizes are estimates. With **Smart wingman** on, the default, #2 fixes the error on the next manoeuvre or at once, using the tools you tick. With it off, he carries it through. *Rejoins from a bad start Tested; line abreast turns Run*

## Data, privacy and failure

- No outside data, weather or track files, and nothing is sent or exported.
- The browser remembers the layout only. A reload loses the formation, spacing and errors.
- If 3D can't start, the screen says why and goes back to 2D.
- A move with no safe path is refused with a sentence, and nothing moves. Live moves have time limits. *Read*
- **Traffic uses this module's wingman, rejoins, power and stations.** A change here can change Traffic's flying.

## Deliberate: don't "fix" these

| It looks wrong, but | Why |
|---|---|
| #2 dips inside 500 ft when Lead turns hard into him | He closes faster than he can react and open out. The owner accepted this |
| Training errors can put #2 inside the bubble | Seeing the mistake is the point. Only one wingspan stops him |
| He reacts late | He flies on what he sees, as a pilot does |
| He goes past the 5 G and 500 ft targets | Published limits are references: flagged, not blocked |
| Lead rolls slowly into close turns | So #2 can stay in place |
| Lead leaves his power alone in a fighting wing turn and loses speed | That is how it is flown |
| The speed brake waits until power isn't enough | The owner's order of use |
| #2 crosses above Lead in the shackle, but below in a cross turn started more than 100 ft low | From that low he can't make 300 ft above |
| The 4-ship passes low and behind when it crosses | The higher number gives way |
| Fluid #2 doesn't copy Lead's pull | Pulling the same G at the same moment would fly him into Lead |
| The lag roll still uses a planned path | The owner kept it for now |

## Known faults

1. **A cross turn ends out of position.** At 5,000 ft #2 finishes 170 ft ahead of Lead's wing line, and the card says FORE. *Run*
2. **Auto rejoin never compares.** The menu says it tries both and flies the quicker. It always flies the turning one. *Run*
3. **Rates (Student, Instructor, AI) does nothing to live moves**, whatever its menu says. It still affects planned paths and the entry to fluid manoeuvring. *Run*
4. **Smart wingman is switched off when a rejoin starts**, so its settings change nothing. From fighting wing the card can still say he fixed the error. *Run from fighting wing, Read from line abreast*
5. **After an in-place 90 into #2, the rejoin is refused and its menu hidden.** Turn again or press Reset. *Run*
6. **A press during a live change or rejoin waits until it ends.** *Tested*
7. **In the box, #4 flies off #3 but is judged off Lead.** *Read*
8. **The card hides its margin.** It can show "sweep 62° (30-60°)" and still say IN POSITION. *Run*
9. **Some comments are wrong.** One says the screen starts line abreast, one gives the break delay as 5 s (it is 3 s), and the test script overstates how many older tests fail. *Read*

## Not checked

- No unit test in the normal run covers the 4-ship, how the line abreast turns end, or the fix tools. Six older files do.
- Nothing was opened in a browser for this spec. Most "Run" results come from one run, at one spacing.

## Checking a change

In bash, on Linux or macOS:

    node --test tests/unit/turn-sim/{close-wingman,fighting-wing,fluid,full-power,live-rejoins-b4,offstandard-rejoin,slow-down,tags,tight-turn-into-wingman,transitions,view3d}.test.js

Result: 40 tests, all passing, in about 90 seconds. Then open the default start and fly the move you changed.

Six older files are slow, so run each with a limit. Don't use `npm run test:signoff`, which runs the whole repo.

    for f in errors formation-moves four-ship-changes four-ship g-warm live; do timeout 180 node --test "tests/unit/turn-sim/$f.test.js" || echo "FAILED $f"; done

Four passed here, 81 tests. `errors` and `four-ship-changes` were stopped at 3 minutes, so they are **not confirmed**. An earlier full run had 3 failures, all in `errors`.
