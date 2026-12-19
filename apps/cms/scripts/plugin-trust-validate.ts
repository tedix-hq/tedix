#!/usr/bin/env bun

import { parseArgs } from "node:util";
import { validatePluginTrust } from "./plugin-trust-runner.ts";

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			help: { default: false, type: "boolean" },
			json: { default: false, type: "boolean" },
		},
		strict: false,
	});

	if (values.help) {
		console.log(`Usage: bun run cms:plugin-trust:validate [--json]

	Validates the locked Tedix Emdash plugin trust surface:
	  - starter astro.config.mjs grants only the reviewed capabilities.
	  - the embedded template snapshot carries the same grants.
	  - docs describe the release gate for plugin declaredAccess reviews.
	`);
		return;
	}

	const result = await validatePluginTrust();
	if (values.json) {
		console.log(JSON.stringify(result, null, 2));
	} else {
		for (const check of result.checks) {
			console.log(`${check.ok ? "ok" : "fail"} ${check.name}: ${check.detail}`);
		}
	}

	if (!result.ok) process.exit(1);
}

if (import.meta.main) await main();
