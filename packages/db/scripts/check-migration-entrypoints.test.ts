import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
const packageRoot = fileURLToPath(new URL("../", import.meta.url));

describe("migration checker executable entrypoints", () => {
	it("importing safety and live drift helpers does not execute either checker", () => {
		const result = spawnSync(
			"node",
			[
				"--input-type=module",
				"-e",
				`import {createJiti} from 'jiti';const j=createJiti(import.meta.url);await j.import('./scripts/check-migrations.ts');await j.import('./scripts/check-live-drift.ts');console.log('imports-only');`,
			],
			{ cwd: packageRoot, encoding: "utf8", timeout: 30_000 },
		);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe("imports-only");
	});
});
