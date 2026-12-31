# pi-beads

Beads in pi: bd prime in the first prompt, and lasting lessons saved with bd remember when a session ends.

When a pi session ends or compacts in a Beads project, bd-capture writes the part of the conversation that has not been captured yet to a temporary folder and starts a detached pi run in the background, so the session closes without waiting. That run uses Muse Ember 1.1 at high on OpenCode Go (`opencode-go/muse-ember-1.1:high`). If that run fails, the same model through the person's own Muse sign-in (`muse-sdk/muse-ember-1.1:high`) reads the same conversation instead, with the Muse add-on loaded from pi's agent folder and no training setting passed, so the add-on uses the training choice saved in the person's Muse settings. Where the Muse add-on is not installed in the agent folder, there is no backup run. Each run saves only lasting lessons with `bd remember`, or nothing, and its output goes to `bd-capture.log` in pi's agent folder for review.

Moved out of the Factory (github.com/bradley-mankoff/factory) at its commit 9aaed8d on 2026-11-08, because pi extensions and herdr plugins are tools of the Human's own setup rather than parts of the Factory (Factory Bead fac-qpv.8). The Factory installs it as a dependency.

Install: `pi install git:github.com/bradley-mankoff/pi-beads`

Lint and test: run `npm ci` once, then `npm run lint` and `npm test`. Linting runs Oxlint with the config in `oxlint.config.ts`, which is Cloudflare's preset (`@cloudflare/oxlint-config`) plus six anti-slop rules vendored under `tools/oxlint/anti-slop/`; Oxlint prints each finding with its file, line and rule name, and exits 1 when there are any. Testing runs the bd-capture tests with Node's own test runner (`node --test`), using a stand-in pi command that records its arguments and a temporary agent folder; no test calls a real model.
