import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cacheDir, readCache, writeCache } from "./context-cache";

const writtenAt = new Date("2026-10-21T12:00:00.000Z");
const keys: [string, string] = [
	"organization:fictional-alpha/workspace:one",
	"organization:fictional-beta/workspace:two",
];
const kinds = [
	"organization",
	"lessons",
	"next-work",
	"recall",
	"recall-last",
] as const;

function withConfig(run: (env: NodeJS.ProcessEnv) => void): void {
	const config = mkdtempSync(join(tmpdir(), "tedix-context-cache-"));
	try {
		run({ TEDIX_CONFIG_DIR: config });
	} finally {
		rmSync(config, { recursive: true, force: true });
	}
}

test("round trips every cache kind and keeps organization/workspace scopes isolated", () => {
	withConfig((env) => {
		for (const kind of kinds) {
			writeCache(env, kind, keys[0], { kind, scope: "alpha" }, writtenAt);
			writeCache(env, kind, keys[1], { kind, scope: "beta" }, writtenAt);

			expect(readCache(env, kind, keys[0], writtenAt)).toEqual({
				value: { kind, scope: "alpha" },
				ageMs: 0,
				fresh: true,
			});
			expect(readCache(env, kind, keys[1], writtenAt)?.value).toEqual({
				kind,
				scope: "beta",
			});
		}

		const names = readdirSync(cacheDir(env));
		expect(names).toHaveLength(kinds.length * keys.length);
		for (const name of names) {
			expect(name).not.toContain(keys[0]);
			expect(name).not.toContain(keys[1]);
			expect(name).toMatch(
				/^(organization|lessons|next-work|recall|recall-last)-[0-9a-f]{32}\.json$/,
			);
		}
	});
});
