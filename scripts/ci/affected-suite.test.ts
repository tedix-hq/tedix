import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suiteSelection, certificationFiles } from "./full-suite-hourly.mjs";

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "affected-suite-"));
	for (const [dir, name, dependencies, scripts] of [
		[
			"packages/core",
			"core",
			{ bridge: "workspace:*" },
			{ "test:run": "tests" },
		],
		["packages/bridge", "bridge", { core: "workspace:*" }, {}],
		[
			"apps/ui",
			"ui",
			{ bridge: "workspace:*" },
			{
				"test:run": "bun run test:a && bun run test:b",
				"test:a": "tests",
				"test:b": "tests",
				"type-check": "tsc",
			},
		],
		["apps/api", "api", {}, { "test:run": "tests" }],
	] as const) {
		mkdirSync(join(root, dir), { recursive: true });
		writeFileSync(
			join(root, dir, "package.json"),
			JSON.stringify({
				name,
				dependencies,
				scripts,
				tedixCi: { splitTestScripts: true },
			}),
		);
	}
	return root;
}

test("global changes and unknown paths/ranges run everything; schedule and manual never reuse push certification", () => {
	const root = fixture();
	try {
		for (const file of [
			"bun.lock",
			"package.json",
			"tsconfig.base.json",
			"vite.config.ts",
			"vitest.config.mts",
			".oxlintrc.json",
			".github/README.md",
			"scripts/ci/x.mjs",
			"packages/api-contract/src/x.ts",
			"packages/db/src/schema/x.ts",
			"packages/db/migrations/001.sql",
			"packages/db/drizzle/001/migration.sql",
			"apps/api/wrangler.jsonc",
			"apps/os/cloudflare.config.ts",
			"fixtures/shared.json",
			"unknown.txt",
			"apps/deleted/src/x.ts",
		]) {
			const plan = suiteSelection(root, { eventName: "push", files: [file] });
			expect(plan.repository).toBe(true);
			expect(plan.matrix.include).toHaveLength(4);
		}
		for (const eventName of ["schedule", "workflow_dispatch", "push"]) {
			expect(suiteSelection(root, { eventName, files: null }).repository).toBe(
				true,
			);
		}
		expect(
			suiteSelection(root, { eventName: "schedule", files: ["README.md"] })
				.matrix.include,
		).toHaveLength(4);
	} finally {
		rmSync(root, { recursive: true });
	}
});

test("certification history is paginated and only a main ancestor with a successful aggregate is inherited", async () => {
	const head = "a".repeat(40),
		base = "c".repeat(40),
		other = "d".repeat(40);
	for (const conclusion of ["success", "skipped", "failure"]) {
		const pages: string[] = [];
		const result = await certificationFiles({
			repository: "example/product",
			sha: head,
			runId: "9",
			request: async (path: string) => {
				pages.push(path);
				if (path.includes("/jobs?"))
					return { jobs: [{ name: "Main CI", conclusion }] };
				const run = {
					id: 1,
					head_sha: other,
					conclusion: "success",
					status: "completed",
					head_branch: "main",
					head_repository: { full_name: "example/product" },
					run_attempt: 2,
				};
				return {
					workflow_runs: path.endsWith("page=1")
						? Array.from({ length: 100 }, () => run)
						: [{ ...run, id: 2, head_sha: base }],
				};
			},
			git: (args: string[]) =>
				args[0] === "rev-list" ? `${head}\n${base}\n` : "README.md\0",
		});
		expect(pages.some((path) => path.endsWith("page=2"))).toBe(true);
		expect(pages.some((path) => path.includes("/runs/1/"))).toBe(false);
		expect(result).toEqual(conclusion === "success" ? ["README.md"] : null);
	}
	await expect(
		certificationFiles({
			repository: "example/product",
			sha: head,
			runId: "9",
			request: async () => {
				throw new Error("unavailable");
			},
			git: () => head,
		}),
	).rejects.toThrow("unavailable");
});
