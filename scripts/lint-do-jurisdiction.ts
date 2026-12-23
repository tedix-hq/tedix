#!/usr/bin/env bun

/**
 * Durable Object jurisdiction lint.
 *
 * A Durable Object only stays inside a jurisdiction when the code asks for it:
 * `namespace.jurisdiction("eu").idFromName(name)` and the unrestricted
 * `namespace.idFromName(name)` resolve DIFFERENT objects, and feeding an id
 * from one into the other's `get` misroutes or rejects. Every addressing call
 * — `idFromName`, `idFromString`, `newUniqueId`, `getByName`, and direct
 * `jurisdiction()` selection — must therefore go through
 * `@tedix/worker-kit/durable-objects`, which applies `env.DO_JURISDICTION`
 * (eu on the EU installation, unset elsewhere so existing ids stay stable).
 *
 * This gate scans apps/* /src and packages/* /src and rejects any addressing
 * call outside that module. Bracket-notation access (`ns["idFromName"](x)`)
 * is rejected too — it bypasses the method-name scan with identical effect.
 * Test files, generated `.d.ts` declarations, and code carried inside string
 * literals (generated Worker/plugin source, which runs in another isolate and
 * cannot share this helper) are out of scope. Run directly to print findings;
 * `--strict` (what `lint:repo` uses) exits 1 on any finding.
 */

import { collectFindings } from "./lint-do-jurisdiction-scanner.ts";

if (import.meta.main) {
	const strict = process.argv.includes("--strict");
	const findings = collectFindings();
	if (findings.length === 0) {
		console.log(
			"lint-do-jurisdiction: no Durable Object addressing outside " +
				"@tedix/worker-kit/durable-objects",
		);
	} else {
		console.error(
			"Durable Object namespace addressed outside @tedix/worker-kit/durable-objects:",
		);
		for (const finding of findings) {
			console.error(`  ${finding.file}:${finding.line}  .${finding.method}(`);
		}
		console.error(
			`\n${findings.length} bypass(es). Route every idFromName / idFromString / ` +
				"newUniqueId / getByName / jurisdiction() through the durable-objects " +
				"helper so env.DO_JURISDICTION applies.",
		);
	}
	process.exit(strict && findings.length > 0 ? 1 : 0);
}
