# Vendored anti-slop rules

These six Oxlint rules come from [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop), copied from its `src/` at upstream commit `63dbb09f73438e550a6991dc6d778f979ffbf183` (2026-12-02). The files are byte-for-byte copies except `index.ts`, which this repository wrote to register only the six rules below. The upstream installer skill was not run.

Copied rules (in `rules/`):

- `no-module-mocking`
- `no-runtime-typeof`
- `no-shape-in-symbol-names`
- `no-unknown-parameters`
- `require-readable-spacing`
- `require-safety-comment-for-type-assertion`

Left out on purpose. The other twelve generic anti-slop rules are enabled by `@cloudflare/oxlint-config`, which builds on `@nkzw/oxlint-config`. The Effect rules are not vendored because this project does not use Effect.

The upstream tests for these rules are not vendored either. Upstream keeps each rule's test file beside its source in `src/rules/` (for example `src/rules/no-module-mocking.test.ts`), and this copy takes only the rule sources. So nothing in this repository runs a test against these six rules. The Run's check command counts the six rule names in `npx oxlint --print-config`, and `npm run lint` runs the rules over the project, but neither compares what a rule reports with the expected findings, so neither shows that a rule reports correctly.

`shared/scope.ts` and `shared/function-parameters.ts` are the only shared helpers these six rules import. `vendor/eslint-stylistic/` holds the ESLint Stylistic padding-line code that `require-readable-spacing` needs, with its own `LICENSE` and `UPSTREAM.md`. `LICENSE` here is anti-slop's MIT license.

`vendor/eslint-stylistic/UPSTREAM.md` is copied verbatim from upstream, so its pointers to `../../rules/*.test.ts` and its `pnpm` commands describe upstream's repository. Those test files and the `pnpm` scripts do not exist in this repository, and this repository uses npm.

The plugin is registered as `anti-slop` in `oxlint.config.ts` and needs `@oxlint/plugins` at the same version as `oxlint` (1.96.0).

To update, copy the same files again from a newer upstream commit, check the diff by hand, and change the commit hash above.
