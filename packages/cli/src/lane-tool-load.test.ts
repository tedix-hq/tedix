import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readToolLoad } from "./lane-tool-load";

const directories: string[] = [];
afterEach(() => {
	for (const dir of directories.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

it("does not count a run refused for capacity as a failed run", () => {
	const root = mkdtempSync(join(tmpdir(), "tool-load-"));
	directories.push(root);
	const now = Date.now();
	const receipt = (name: string, outcome: string, capacityRefused: boolean) =>
		writeFileSync(
			join(root, name),
			JSON.stringify({
				itemId: name,
				version: 1,
				phase: "settled",
				outcome,
				attemptId: `attempt-${name}`,
				routing: {
					executor: "opencode",
					at: new Date(now - 60_000).toISOString(),
					providerKey: "bedrock",
					capacityRefused,
				},
			}),
		);
	receipt("refused.json", "failed", true);
	receipt("failed.json", "failed", false);
	receipt("done.json", "succeeded", false);

	const load = readToolLoad(root, now, true, ["opencode"]);
	expect(load.opencode.recent).toEqual({ finished: 1, failed: 1, total: 2 });
});
