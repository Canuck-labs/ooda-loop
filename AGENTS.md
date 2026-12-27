# Guide for AI agents

Read this before changing anything. The person you work for should read [`CONTRIBUTING.md`](CONTRIBUTING.md).

## What this is

OODA LOOP is a set of flight-training and debrief tools for the T-6 / CT-156 Harvard II. It is plain JavaScript (ES modules) built with Vite, with no framework, and it runs in a browser.

## Read first

1. [`docs/specs/README.md`](docs/specs/README.md): the whole app, and how sure each spec is.
2. The spec for the module you will change, in `docs/specs/`. It says what the module does now.
3. [`docs/open-work.md`](docs/open-work.md): what it should become. Do not treat this as already built.
4. The README in the module's own folder: file by file.

If a spec and the code disagree, say so in your pull request. Do not quietly change either one to match.

## Where things are

| Folder | What it holds |
|---|---|
| `src/modules/` | One folder per tool: `debrief`, `turn-sim` (Formation), `turn-fight`, `traffic`, `ep-tabletop`, `run-in-sim`, `sof`, `model-showcase` |
| `src/core/` | Flight math, aircraft numbers, units, wind. No page code |
| `src/flight-data/` | Reads GPS tracks |
| `src/wx/`, `src/airfields/` | Weather and airfield data |
| `src/ui-kit/` | Shared look, controls and 3D pieces |
| `src/shell/` | Home, About, Settings and the module list |
| `relay/` | The small server for live weather and traffic |
| `tests/` | Unit tests (`tests/unit/`) and browser tests (`tests/e2e/`) |

## Commands

You need Node 22.12 or newer.

    npm install
    npm run dev                    # open the tool while working
    npm run build                  # must pass before every push
    npm test                       # unit tests; takes several minutes
    node --test <one test file>    # while working
    npm run test:e2e               # browser tests; some are known to fail

## Rules for flying

- **Search `src/core/` before writing flight math.** Never write a second copy of a formula.
- **Every flying number names its source** in a comment: a public document, a manual page or an owner's ruling. If it has none, label it an estimate.
- **Name the kind of speed** (KIAS, KTAS, ground speed or Mach) and compare like with like.
- **A published limit is a reference:** show it on screen and let the pilot go past it. Only what the aircraft physically can't do is a hard stop.
- **Never change the flying to make a test pass.**
- **Changes to how an aircraft flies need an owner's yes** before you build them. So do weather limits and default settings.

## Rules for content

- Never add text, pictures, chart points or values from a publication that isn't open to the public. Do not add them from memory either.
- Never add checklist or emergency-procedure steps.
- Never add keys, passwords, personal details or paths from someone's computer.
- Treat loaded track files and replies from outside services as untrusted. Put text on the page as text, never as HTML.

## Rules for code

- No new libraries, frameworks or outside data sources without an owner's yes.
- Keep to the files your task needs. Do not reformat or rename the rest.
- Do not edit the version number. The build works it out from the history.
- Text files are UTF-8 with LF line endings.
- At most one new test in a pull request, and only if it checks something a pilot would recognise. Never skip, loosen or delete a test to get a pass.

## Keep the documents true

- **Same pull request:** a change to what the app does also changes that module's spec in `docs/specs/` and adds a line under "Next" in `CHANGELOG.md`. If it finishes something in `docs/open-work.md`, remove it from there.
- **Confirmed against:** when you check a whole spec against the code on `main`, update the "Confirmed against" version and date at its top, using the version `main` shows. If your change touches only part of a spec, leave that line alone.
- **No change for users:** if a change to `src/` does nothing a user would notice, write "No change for users:" and the reason in the pull request.
- **One place:** each fact has one home. Link to it from anywhere else.

## Labels in comments

Labels such as TR-12 or TS-40 point to the owners' private design notes. "The owner" and "the co-author" are the two authors. If a comment and a spec don't answer your question, ask in the pull request.

## Finishing

Work on a branch and open a pull request; never push to `main`. Say what changed, what you ran, and what is untested or unseen. A passing test is not proof that the flying is right: an owner looks at it in the app before it is merged.
