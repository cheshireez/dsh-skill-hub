/**
 * Type-only bridge to `@deepseek-ai/dsh-client-ui-plugin-manager/client`.
 *
 * The plugin manager's published `plugins.bundle.config` slot contract is a
 * declaration merge into ui-renderer's `SlotMap`; importing it is what makes the
 * card's prop types resolve. It is kept in a file of its own so the build works
 * against two host lines:
 *
 *  - dsh ≤ 0.2.2 ships the package, and this import pulls its contract in;
 *  - dsh 0.3 dropped the plugin manager (the Plugins page and its slots are
 *    gone) and the package no longer resolves. `tsdown` (esbuild) erases the
 *    import regardless, but `tsc` — for declarations and `--noEmit` — cannot
 *    load a missing module type-only, so this file is excluded from the 0.3
 *    typecheck (`tsconfig.dsh030.json`). The runtime registration in
 *    `index.tsx` is untouched: an unknown slot key mounts nothing.
 */

import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
