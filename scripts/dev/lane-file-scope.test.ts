import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

type Case = [changed: string[], scope: string[], covered: boolean];

function scopeCovers(cases: Case[]): boolean[] {
	const result = spawnSync(
		"python3",
		[
			"-B",
			"-c",
			"import json, sys; from lane_file_scope import scope_covers; print(json.dumps([scope_covers(c, s) for c, s in json.load(sys.stdin)]))",
		],
		{
			cwd: fileURLToPath(new URL(".", import.meta.url)),
			input: JSON.stringify(cases.map(([changed, scope]) => [changed, scope])),
			encoding: "utf8",
		},
	);
	if (result.status !== 0) {
		throw new Error(result.error?.message ?? result.stderr);
	}
	return JSON.parse(result.stdout) as boolean[];
}

test("File scope covers a change set only when every changed file is in scope", () => {
	const cases: Case[] = [
		[
			["apps/os/src/a.ts", "packages/cli/src/a.ts"],
			["apps/", "packages/"],
			true,
		],
		// One path outside the scope refuses the whole push.
		[
			["apps/os/src/a.ts", ".github/workflows/ci.yml"],
			["apps/", "packages/"],
			false,
		],
		// A shared name prefix is not containment.
		[["apps-legacy/a.ts"], ["apps"], false],
		// An exact file entry does not cover its siblings.
		[["apps/os/src/b.ts"], ["apps/os/src/a.ts"], false],
		[["apps/os/src/a.ts"], [], false],
		// Whole-repository and escaping entries cover nothing.
		[["apps/os/src/a.ts"], ["."], false],
		[["apps/os/src/a.ts"], ["**"], false],
		[["apps/os/src/a.ts"], ["apps/../apps"], false],
		[["apps/../package.json"], ["apps/"], false],
		// Quoted, unusual Git paths fail closed instead of matching by accident.
		[['"apps/caf\\303\\251.ts"'], ["apps/"], false],
	];
	expect(scopeCovers(cases)).toEqual(cases.map(([, , covered]) => covered));
});
