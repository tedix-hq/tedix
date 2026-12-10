import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { shardSpecs } from "../../apps/os/browser-tests/spec-shards";

const manifest = JSON.parse(
	readFileSync(new URL("../../apps/os/package.json", import.meta.url), "utf8"),
);
const shards: Record<string, number> = manifest.tedixCi.testScriptShards;

test("each sharded run-specs suite assigns every spec to exactly one shard", () => {
	for (const [script, count] of Object.entries(shards)) {
		const command: string = manifest.scripts[script];
		if (!command.includes("run-specs.ts")) continue;
		const specs = command
			.split(/\s+/)
			.filter((part) => part.endsWith(".spec.ts"));
		// A spec listed twice would run twice even without sharding.
		expect(new Set(specs).size).toBe(specs.length);
		expect(specs.length).toBeGreaterThanOrEqual(count);
		const run: string[] = [];
		for (let shard = 1; shard <= count; shard++)
			run.push(...shardSpecs(specs, `${shard}/${count}`));
		expect(run.length).toBe(specs.length);
		expect(new Set(run).size).toBe(run.length);
	}
});
