# Open work

Work an owner has approved but nobody has built. **None of it is in the app yet.** What the app does today is in [`specs/`](specs/README.md).

To take something on, open an issue that says so. If your idea isn't here, open an issue and wait for a yes before you build it. When you finish something, remove it from this list in the same pull request that updates the spec.

## Shared parts

| Work | Today | Done when |
|---|---|---|
| Fill in the usual alternates (CYQR, CYYN, CYXE): approaches, landing minima and a "checked on" date | They start "not set" and are judged at 600 ft and 2 SM | A new user sees each one judged on its own minima, with the date. Users can still change them |
| Read the CT-156's eye points, hinges and instrument positions from the model's own data file, one tool at a time | The shared cockpit code loads that file. Not checked tool by tool | No tool keeps its own copy of those positions |
| Retire the code-drawn CT-156 | It is still the fallback | The owner has seen the model files working in every tool. Then a simple Harvard, or a plain cockpit panel with a message, shows if a file fails |
| Take off the PROTOTYPE badges | Seven of eight cards have one | Each tool's checklist is signed after someone has seen it working |

## Debrief Viewer

| Work | Today | Done when |
|---|---|---|
| Use the wind for every ship | Only Lead's airspeed uses it | With **Winds aloft** on, every ship's airspeed, G, bank and turn rate use the same wind. With it off, every ship says "(no wind)" |
| Show each wingman's spread in feet and sweep in degrees, and how far back #3 is | Worked out but never shown | **More detail** shows them, even when the ship is on parameters |
| Make the first 3D view readable | Labels overlap | You can tell all four ships apart as soon as 3D opens |

## Formation Simulator

The order matters. The rest of the 4-ship comes first, and the older planned paths go last, because the 4-ship still needs them. The owner approves the wording of each change to how an aircraft flies before it is built.

| Work | Today | Done when |
|---|---|---|
| Put the rest of the 4-ship on the live wingman | Moving out to fighting wing, box and line astern from fighting wing, Spread 4, Fluid 4, the offset box, rejoins with Lead turning away and the G-warm use planned paths | Every 4-ship move is flown live, each wingman ends in position, and none comes within a wingspan of another |
| Training errors in the 4-ship | 2-ship only | An error can be given to a wingman in the 4-ship |
| Smoother fluid manoeuvring | #2 has his own separate pilot, and some joins are rough | No sudden jumps in roll or G. #2 still flies by the picture and does not copy Lead's pull |
| Smart wingman works on rejoins | Its settings are dropped when a rejoin starts | On and off, and each fix tool, change what #2 does, and the card describes what he did |
| Change your mind mid-move | A press during a live change waits until it ends, and a unit test expects the wait | The new formation or turn starts at once from where the aircraft are. That test changes with it |
| Cross turn ends in line abreast | #2 ends 170 ft ahead of Lead's wing line at 5,000 ft | He ends 0 to 10° back at any spacing from 4,000 to 6,000 ft, both ways |
| Judge the box as it is flown | #4 flies off #3 but is judged off Lead | The card measures #4 off #3 and says so |
| Judge by the shared standards | The bands are fixed in the code | Editing a standard in the Debrief changes the verdict here |
| Retire the older planned paths | Still used by the 4-ship, lag roll and break | Nothing calls them. List what each one did before deleting it |

## Traffic Pattern Sim

| Work | Today | Done when |
|---|---|---|
| Pilot sign-off | Never completed. The avoidance and smoothing fixes and the current T-6 numbers have only been simulated | A pilot runs the owner's checklist in the app, from the first screen, and the owner accepts the result |
| One look for every button and folding menu | The main bar and panels look alike. Not every menu has been checked | Three button ranks, one style, and one open or closed marker on the right, everywhere |

## EP Tabletop

Nothing approved yet.

## SOF Dashboard

| Work | Today | Done when |
|---|---|---|
| Show "Incomplete" when approaches or landing minima are not filled in | Under the Moose Jaw rules it reads "Meets minima" with a small note. US bases already say "Incomplete" | It reads amber "Incomplete", including when a PROB is below the alternate minima, and never a tick |
| Fill in the usual alternates' approaches and minima | Nothing is filled in | CYQR, CYYN and CYXE open with published minima and a "checked on" date, and the SOF can mark an approach out by NOTAM for the day |
| Show a decoded line beside each raw METAR and TAF | Raw text and a limits result only | Wind, visibility and ceiling read at a glance |
| Add the remaining everyday extras | World clocks are built | A one-hour radar loop, tapping an airfield centres the map, and "Other airfields" and "About this screen" buttons |
| Run the sign-off checklist | Never run | Every line is checked in the app against NAV CANADA's reports for the same day, and the result goes to the owner |

## Model Showcase

| Work | Today | Done when |
|---|---|---|
| Second round of model shape fixes, made in the private model repository: full seats, air intakes, canopy det cord and handle, gear handle detail, canopy gaps, footwell | A later delivery is in the app. Which of these it holds has not been checked | Each item is checked on the current model, any missing one is delivered, and the owner has looked |
