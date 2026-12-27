# Contributing

Thanks for helping. This page is for people; if you use an AI agent, have it read [`AGENTS.md`](AGENTS.md) as well.

## Before you start

- Read the [`LICENSE`](LICENSE). You may change this code to send improvements here. Any other use needs the authors' written permission.
- Pick something from [`docs/open-work.md`](docs/open-work.md), or open an issue and describe your idea. Wait for a yes before a large change, or any change to how an aircraft flies.
- Read the module's spec in [`docs/specs/`](docs/specs/README.md).

## Making a change

1. Fork the repo and make a branch from `main`.
2. Keep to one topic per pull request.
3. If your change alters what the app does, update the module's spec and add a line under "Next" in `CHANGELOG.md` in the same pull request. If GitHub reports a conflict in `CHANGELOG.md`, merge `main` into your branch and keep both lines.
4. Run `npm run build` and `npm test`.
5. Open the module in a browser and look at your change working.
6. Open a pull request that says what changed, what you checked, and what you have not seen working.

GitHub builds the app and runs the unit tests on every pull request. Both must pass before an owner looks at it. If it's your first pull request here, an owner has to start that run, so it may take a while.

An owner reviews and merges every pull request. An owner who is a pilot decides whether the flying is right, even when the tests pass.

## What we can't accept

- Text, pictures, charts or values from any publication that isn't open to the public. A page reference is fine only if you may share it.
- A flying number with no source. If it is an estimate, label it as one.
- Passwords, keys, or anyone's personal details or flight tracks without their permission.
- Code, models or pictures that you don't have the right to give.

## What you agree to

By opening a pull request, you agree to section 4 of the [`LICENSE`](LICENSE). You keep your copyright, and the authors may use, change, publish and license what you sent. If you used an AI agent, you are still responsible for what it wrote.
