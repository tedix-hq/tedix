import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePluginRepo } from "./build-plugin-repo";

describe("public plugin repository", () => {
	test("the published validator rejects hook source and local dotenv files", () => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-plugin-repo-"));
		try {
			writePluginRepo(dir);
			mkdirSync(join(dir, "hooks"));
			writeFileSync(join(dir, "hooks/local.js"), "export {};\n");
			writeFileSync(join(dir, ".env.local"), "EXAMPLE=value\n");
			const result = Bun.spawnSync([
				"node",
				join(dir, ".github/scripts/validate.mjs"),
				dir,
			]);
			expect(result.exitCode).toBe(1);
			expect(result.stderr.toString()).toContain(
				"hooks: must not be published",
			);
			expect(result.stderr.toString()).toContain(
				".env.local: must not be published",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
