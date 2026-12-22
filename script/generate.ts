#!/usr/bin/env bun

import { $ } from "bun"

// Regenerates packages/sdk/js/src/v2/gen/ from a temp spec. No openapi.json
// snapshot is committed: nothing consumes one, and `bun dev generate`
// reproduces the spec on demand.
await $`bun ./packages/sdk/js/script/build.ts`

await $`./script/format.ts`
