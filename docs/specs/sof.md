# SOF Dashboard

**What it is today.** Confirmed against `main` V2.686 on 27 Dec 2026. What we want it to become is in [`open-work.md`](../open-work.md#sof-dashboard), never here.

The weather screen a Supervisor of Flying leaves open on a desk: weather now and forecast at home and the alternates, today's waves, and cautions. It is a planning aid only; the SOF decides.

Code: `src/modules/sof/`, `src/wx/`, `src/airfields/` and `relay/` (a small server). See the [module README](../../src/modules/sof/README.md) and [`shared.md`](shared.md).

**How sure we are.** *Tested*: a unit test checks the main behaviour. *Run*: seen working in a browser or by running the code. *Read*: code only.

No pilot sign-off is recorded, and the sign-off checklist has not been run. The home screen marks this tool PROTOTYPE.

**Stored data runs out.** Airspace, US approaches and US runways are kept in the app, and each edition has an end date. After it, the app says "out of date". See [Stored airfield and airspace data](#stored-airfield-and-airspace-data).

## First screen

Home is CYMJ with alternates CYQR, CYYN and CYXE: a row per airfield, the map, a 24-hour forecast strip, notes and the sign-out log. No waves are entered. With outside services blocked, it opens, says what failed and shows "Lightning: can't tell". *Run*

## Weather sources and their age

| Data | Source | Asked | Too old | When missing, old or failed |
|---|---|---|---|---|
| METAR | MET Norway; NOAA NWS through Datamask only for a station MET Norway returns nothing for | 5 min | Over 75 min from the report time | Missing: "No METAR". Old: "STALE" with its age. Failed: last report stays, "Last refresh failed". *Tested* |
| TAF | Same | 5 min | Valid period over | "STALE". Wave calls say so and never show a plain tick. *Tested in part* |
| Lightning, Canada | Environment Canada 2.5 km, last 10 minutes | 10 min | 40 min | "Can't tell", never clear. *Tested* |
| Lightning strikes | NOAA NLDN. The only source at US bases; a labelled backup in Canada | 2 min | 10 min | Same. *Tested* |
| Radar | Environment Canada, RainViewer after two failures; NOAA MRMS at US bases | 6 min | 20 min | Drawn faint and marked "STALE", or "failed". *Read* |
| Satellite cloud | GOES | | 60 min | Marked stale. *Read* |
| NOTAMs | NAV CANADA or the FAA, through the relay | 5 min | 30 min | "NOTAMs unavailable", with the last good time. If one can't be read: "NOTAMs incomplete", how many, and where to check, never "No NOTAMs". Region-wide ones are listed under each airfield. *Unreadable and region-wide NOTAMs Tested, the rest Read* |
| SIGMETs, PIREPs | Through the relay, within 100 NM | 10 min | 30 min | "Unavailable", never "none". *Read* |

The METAR, TAF, radar, lightning and satellite ages are the owner's ruling; the rest are estimates. The header reads "STALE" after 15 minutes with no good fetch. When every weather feed fails, a line says which and when. Last good reports are kept up to 3 days and shown with their age. *Tested*

NOTAMs, SIGMETs, fronts and traffic come through the owners' relay. Its address is filled in under SOF settings; emptying the box turns all four off. US NOTAMs also need FAA keys.

## Limits and calls

Strictly below a limit is red. Exactly on it is yellow. An unknown ceiling or visibility is never "within". *Tested*

| Check | Limit | Source |
|---|---|---|
| Home needs an alternate, Canada | Below 2,000 ft or 3 SM ("Local", default), or below 3,000 ft or 3 SM ("Cross-country"). Editable | Gen Book p.7 |
| Home window | Takeoff to landing plus 1 hour | Owner's ruling |
| Alternate window | Landing time, 1 hour either side | Owner's ruling |
| Alternate minima, approaches not set | 600 ft and 2 SM | Canada Air Pilot general pages; Gen Book p.7 |
| Alternate minima by approach type | Two precision 400-1; one precision 600-2, 700-1.5 or 800-1; non-precision or GPS only 800-2, 900-1.5 or 1000-1; raised for high landing minima | Same |
| GPS-only descent from the MEA (minimum en route altitude) | Ceiling 500 ft above it, 3 SM | Owner's ruling |
| Home, USAF T-6 bases | Below 2,000 ft or 3 SM, or forecast crosswind over 25 kt on every runway, landing time 1 hour either side | AFMAN 11-202V3 4.16 |
| Alternate, USAF bases | Higher of 1,000 ft or approach height plus 500 ft, and higher of 2 SM or approach visibility plus 1 SM | AFMAN 11-202V3 4.16 |

A wave (up to five, in home local time, today or tomorrow) reads **No alternate needed**, **ALTERNATE REQUIRED**, **At the limit**, **TAF doesn't cover the wave**, **No TAF** or **Can't tell**. TEMPO, BECMG and PROB count at home. PROB at an alternate is judged against its landing minima when entered. Two GPS approaches, home and alternate under 100 NM apart, raise a warning. *Tested*

At the Navy T-6 bases, and any US field with no rules loaded, the screen says **Limits not set** and checks nothing against a limit. San Angelo uses the Moose Jaw rules. *Tested in part*

**Crosswind**, from the METAR wind (degrees true, knots) and true runway headings. A gust counts, and a variable wind counts in full. An old METAR is not checked. *Tested*

| Level | Canada | USAF bases | Source |
|---|---|---|---|
| Amber | Over 15 kt dry, 10 wet, 5 icy | Over 20 kt dry, 10 wet, 5 icy | Canada: owner's ruling, from the school's orders for formation crosswind by runway state. USAF: co-author's ruling, no manual page |
| Red | Over 25 kt | Over 25 kt | Same |

The runway state is set by hand. Only red on every home runway raises a caution.

## Cautions and lightning

- Below limits, thunderstorm, CB or TCU, fog, freezing precipitation, hail and similar dangerous weather raise a caution. *Tested*
- **Acknowledge** lasts the home-local day. The caution returns if it clears and comes back. A failed feed does not clear it. *Tested; buttons Read*
- Lightning within 20 NM of home (adjustable, 5 to 50) raises a caution, even with the map layer off. A live one stays through an outage, marked "can't tell now". Owner's ruling. *Tested*

## Sign-out log and SOF notes

- A member books an area (Walrus, Sable, Eagle) and block (Low 6,000 to 10,000 ft, Mid 10,500 to 15,500, High 16,000 to 19,000, above sea level, Gen Book p.12), or a nav route with takeoff time and ground speed (240 kt default, estimate).
- A conflict is one area and block at overlapping times, or two routes within 5 NM and 5 minutes more than 10 NM from home (estimates). Routes are not checked against areas, or for height.
- SOF notes are one shared box; the last save wins.
- **Sharing is off until set up**, so both stay on this computer. It needs a database and a unit code on the relay, and the code on each screen. The repository has no database connected.

*Read; no unit tests*

## Map and 3D

Cloud, warnings, routes and traffic start off. An ADS-B Exchange view and a 3D view are behind buttons. 3D is a picture only: it decides no call or caution, and many heights in it are estimates. *Run for the 2D first screen, Read for the rest*

## Stored airfield and airspace data

| Data | Edition | Status on 27 Dec 2026 |
|---|---|---|
| Canadian airspace | NAV CANADA Designated Airspace Handbook, 24 Dec 2026 to 18 Feb 2027 | Current |
| US training routes | FAA open data, 24 Dec 2026 to 18 Feb 2027 | Current |
| US class and special use airspace | FAA open data, last edited 23 Dec 2026 | Current. The FAA gives no end date; the app uses 18 Feb 2027 |
| US approaches and runway thresholds | FAA CIFP cycle 2613, 24 Dec 2026 to 21 Jan 2027 | Current |
| Canadian runways | OurAirports; Moose Jaw from points measured by the owner | No effective date; not checked against the Canada Flight Supplement |

From 0901Z on the end date, two warnings show. New data has to be loaded by hand. *Run*

| Warning | Where |
|---|---|
| "Airspace out of date: its edition ended 18 Feb 2027." | The 3D view's airspace panel, and beside the count of aircraft in watched airspace |
| "US approaches and runways out of date: FAA cycle ended 21 Jan 2027." | At US bases: the same panel, and the cards of home and each alternate |

Never navigate by it.

## Data, privacy and failure

- Waves, reports, acknowledgements, settings, bookings, notes and the unit code (plain text) stay in this browser.
- Shared bookings (with names, kept 60 days) and notes sit on the relay.
- Treat every report, NOTAM and reply as untrusted. Show text as text, never HTML.
- To deploy your own relay, set its allowed origin and contact address to yours first. Never allow all origins.

## Deliberate: don't "fix" these

| It looks wrong, but | Why |
|---|---|
| A field closed overnight reads "Within limits at last observation" from an old METAR | The report says when observing resumes; it is closed, not stale |
| There is no switch to force "alternate required" | The call always follows the forecast and shows its reasons |
| An acknowledged caution stays quiet while the weather persists | A repeat of the same thing is not news |
| A stale METAR below limits stays red, one within reads Unknown | Old good news can't be trusted |
| Taxiway closures are not shown as critical | Only runway, aerodrome, approach aid and lighting outages are |
| Crosswind levels and home limits are editable | Orders are references, not walls |
| The relay address is built in | Owner's ruling: no computer should need it typed. In your own copy, change it in `src/wx/relay.js`, where the sign-out and notes address is too, before typing a unit code |
| NOAA strikes are off by default at Moose Jaw | They are not yet checked against Environment Canada there |
| At USAF bases, TEMPO thunderstorms and rain or snow showers don't count against an alternate | AFMAN 11-202V3 4.16.4.1 |
| At USAF bases, an alternate with only GPS approaches is not suitable | AFMAN 11-202V3 4.17.3; co-author's ruling that the T-6 can't rely on GPS |
| At USAF bases, a crosswind over 15 kt only adds a note about solo students | Co-author's ruling |
| There are no VNC charts | Licence |
| The SOF's home base does not move the Traffic sim | Traffic always opens at Moose Jaw |

## Known faults

1. **A NOTAM the app can't read is counted, not shown,** even "AD CLSD". This happens when its number or start time is not in the expected form. Whether NAV CANADA sends such text is not known. Always check NOTAMs at source. *Tested*
2. **Long NOTAMs are cut silently** at 4,000 characters, and accented letters are removed. *Read*
3. **An alternate with no approaches entered can read "Meets minima"**, with only a note that 600-2 was used. A PROB below that does not change the call. It should read "Incomplete". *Run*
4. **NOTAMs never change a wave call.** A closed alternate can read "Meets minima". *Read*
5. **The sign-out log hides earlier local bookings once sharing is on.** *Read*
6. **Some US training routes have no altitudes.** The app then draws them on the ground and says so. Some widths read "0 NM". *Read*

## Not checked

- No unit tests: NOTAMs apart from unreadable ones, SIGMETs, fronts, sign-out, notes, timeline, banner buttons, most of the map.
- Not run: live services, a deployed relay, 3D, wave entry, US bases, offline reopening.
- NOAA radar heights and lightning against Canadian sources.
- Terms of use for automated NOTAM reading.

## Checking a change

    node --test tests/unit/sof/*.test.js tests/unit/wx/*.test.js tests/unit/airfields/*.test.js tests/unit/relay/*.test.js

492 tests, 488 passed, none failed, 4 marked "todo" (they wait for the "Incomplete" rule), in about 8 seconds. Then enter a wave and check one card against the official site.
