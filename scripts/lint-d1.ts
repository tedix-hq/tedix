#!/usr/bin/env bun

/**
 * Run both static D1 checks (`bun run lint:d1`).
 *
 *   bun scripts/lint-d1.ts          # exit 0 clean, 1 findings, 2 could not run
 *   bun scripts/lint-d1.ts --json   # one JSON document per check
 */

import { boundParamsMain } from "./lint-d1-bound-params.ts";
import { columnsMain } from "./lint-d1-columns.ts";

if (import.meta.main) {
	const columns = columnsMain();
	const boundParams = boundParamsMain();
	process.exit(Math.max(columns, boundParams));
}
