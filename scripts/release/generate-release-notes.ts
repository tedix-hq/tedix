#!/usr/bin/env bun

/**
 * Generate Markdown release notes from a range of conventional commits:
 *
 *   bun scripts/release/generate-release-notes.ts \
 *     --from v0.1.0 --to v0.2.0 --version v0.2.0 --out RELEASE_NOTES.md
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
	SHORT_SHA_LENGTH,
	checkCommits,
	defaultFromRef,
	readCommitRange,
} from "./release-commits.ts";
import {
	DEFAULT_REPOSITORY_URL,
	renderReleaseNotes,
} from "./release-notes-format.ts";

if (import.meta.main) {
	const { values } = parseArgs({
		args: process.argv.slice(2),
		options: {
			from: { type: "string" },
			to: { type: "string", default: "HEAD" },
			version: { type: "string" },
			out: { type: "string" },
			full: { type: "boolean", default: false },
			check: { type: "boolean", default: false },
			"repo-url": { type: "string", default: DEFAULT_REPOSITORY_URL },
			"repo-root": { type: "string" },
		},
	});
	const repositoryRoot = values["repo-root"]
		? resolve(values["repo-root"])
		: resolve(import.meta.dirname, "../..");
	const to = values.to as string;
	const from = values.from ?? defaultFromRef(repositoryRoot, to);
	const records = readCommitRange(repositoryRoot, from, to);

	if (values.check) {
		const { ok, offenders } = checkCommits(records);
		if (ok) {
			process.stdout.write(
				`release-notes check: all ${records.length} commits in ${from}..${to} match the conventional-commit shape\n`,
			);
			process.exit(0);
		}
		for (const offender of offenders) {
			process.stderr.write(
				`${offender.sha.slice(0, SHORT_SHA_LENGTH)} ${offender.subject} — ${offender.reason}\n`,
			);
		}
		process.stderr.write(
			`release-notes check: ${offenders.length} of ${records.length} commits in ${from}..${to} fail the conventional-commit shape\n`,
		);
		process.exit(1);
	}

	const markdown = renderReleaseNotes(records, {
		version: values.version ?? to,
		from,
		to,
		full: values.full as boolean,
		repositoryUrl: values["repo-url"] as string,
	});
	if (values.out) {
		const outPath = resolve(values.out);
		mkdirSync(dirname(outPath), { recursive: true });
		writeFileSync(outPath, markdown);
		process.stdout.write(`wrote ${outPath}\n`);
	} else {
		process.stdout.write(markdown);
	}
}
