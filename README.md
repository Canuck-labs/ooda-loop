# OODA LOOP

Flight-training and debrief tools for the T-6 / CT-156 Harvard II. They run in a web browser, with nothing to install.

**For training and discussion only.** Not for flight planning or real flying. The orders, manuals and weather services in force always come first.

**Not yet flown by a pilot:** the new T-6 performance numbers, the Traffic fixes and the Formation 4-ship. So far only checked by computer.

## What's in it

- **Debrief Viewer:** load GPS tracks and replay a flight in 2D and 3D.
- **Formation Simulator:** tactical turns, rejoins and station changes.
- **Fight and Turn Sim:** one-circle and two-circle fights.
- **Traffic Pattern Sim:** the Moose Jaw circuit with other traffic.
- **EP Tabletop:** talk through an emergency, with student and instructor screens.
- **Advanced Mission Sets:** run-ins, drops and flypasts, for training only.
- **SOF Dashboard:** weather, radar and sign-out for the duty desk.
- **Model Showcase:** the Harvard II 3D model on its own.

## Run it on a computer

You need Node 22.12 or newer.

    npm install      # once
    npm run dev      # open the tool while working on it
    npm run build    # make the finished site in dist/
    npm test         # run the unit tests

The code is in `src/`, pictures and 3D models in `public/`, and the small weather server the SOF Dashboard uses in `relay/`. Labels such as TR-12 or TS-40 in the code comments point to private design notes.

## Help build it

- [`docs/specs/`](docs/specs/README.md): what each tool does now.
- [`docs/open-work.md`](docs/open-work.md): what we want it to do next.
- [`CONTRIBUTING.md`](CONTRIBUTING.md): how to send a change.
- [`AGENTS.md`](AGENTS.md): what an AI agent must read first.
- [`CHANGELOG.md`](CHANGELOG.md): what changed in each version.

## Licence

Copyright © 2026 the authors of OODA Loop. You may change the code to send improvements here; any other use needs our written permission (see `LICENSE`). Outside packages, maps, weather data and pictures keep their own terms: see [`THIRD-PARTY.md`](THIRD-PARTY.md).
