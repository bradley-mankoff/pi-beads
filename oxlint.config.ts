import cloudflare from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: [
    ...cloudflare.ignorePatterns,
    // Agent and tool folders hold generated or third-party files, not code this project owns.
    '.agents/**',
    '.archon/**',
    '.beads/**',
    '.gitnexus/**',
    // Vendored from dmmulroy/anti-slop; see tools/oxlint/anti-slop/README.md.
    'tools/oxlint/anti-slop/**',
  ],
  jsPlugins: [
    { name: 'anti-slop', specifier: './tools/oxlint/anti-slop/index.ts' },
  ],
  rules: {
    'anti-slop/no-module-mocking': 'error',
    // Schema-free project: typeof probes stay inside `data is T` type guards at the I/O boundary.
    'anti-slop/no-runtime-typeof': ['error', { allowInTypeGuards: true }],
    'anti-slop/no-shape-in-symbol-names': 'error',
    'anti-slop/no-unknown-parameters': 'error',
    'anti-slop/require-readable-spacing': 'error',
    'anti-slop/require-safety-comment-for-type-assertion': 'error',
  },
  overrides: [
    {
      files: ['bd-capture-shared.mjs', 'runner/bd-capture-runner.mjs'],
      rules: {
        // Plain JS has no type predicates for the rule's guard exception to see, and the typeof
        // uses in those files narrow untyped values rather than sitting only in is* guards parsing
        // JSON (isString, isWaitingRecord, isAuthFile): captureBeadsEnv, beadsEnvForRun and
        // beadsSecretValues check environment entries, holderIsRunner and runBdCheck check
        // child-process output, and capturedBeadsDir checks a record's beadsDir. Both files are
        // plain JS so the runner starts from node_modules too, where node refuses type stripping.
        'anti-slop/no-runtime-typeof': 'off',
      },
    },
  ],
});
