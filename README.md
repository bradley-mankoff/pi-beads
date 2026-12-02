# pi-beads

Beads in pi: bd prime in the first prompt, and lasting lessons saved with bd remember when a session ends.

Moved out of the Factory (github.com/bradley-mankoff/factory) at its commit 9aaed8d on 2026-11-08, because pi extensions and herdr plugins are tools of the Human's own setup rather than parts of the Factory (Factory Bead fac-qpv.8). The Factory installs it as a dependency.

Install: `pi install git:github.com/bradley-mankoff/pi-beads`

Lint: run `npm ci` once, then `npm run lint`. This runs Oxlint with the config in `oxlint.config.ts`, which is Cloudflare's preset (`@cloudflare/oxlint-config`) plus six anti-slop rules vendored under `tools/oxlint/anti-slop/`. Oxlint prints each finding with its file, line and rule name, and exits 1 when there are any.
