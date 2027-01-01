import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	certificationFiles,
	certificationFilesOrFull,
	suiteSelection,
} from "./full-suite-hourly.mjs";

test("shared changes and unknown push ranges run the full suite", () => {
	const root = mkdtempSync(join(tmpdir(), "affected-suite-"));
	try {
		const workspaces = ["apps/api", "packages/db"];
		for (const workspace of workspaces) {
			mkdirSync(join(root, workspace), { recursive: true });
			writeFileSync(
				join(root, workspace, "package.json"),
				JSON.stringify({ scripts: { "test:run": "tests" } }),
			);
		}

		for (const input of [
			{ eventName: "push", files: ["scripts/ci/planner.mjs"] },
			{ eventName: "push", files: ["packages/db/drizzle/001/migration.sql"] },
			{ eventName: "push", files: ["apps/api/wrangler.jsonc"] },
			{ eventName: "push", files: ["apps/deleted/src/index.ts"] },
			{ eventName: "push", files: null },
			{ eventName: "schedule", files: ["README.md"] },
		]) {
			const plan = suiteSelection(root, input);
			expect(plan.scope).toBe("full");
			expect(plan.repository).toBe(true);
			expect(plan.matrix.include.map((job) => job.workspace)).toEqual(
				workspaces,
			);
		}
	} finally {
		rmSync(root, { recursive: true });
	}
});

test.each(["success", "skipped"])(
	"only a main ancestor with aggregate %s can certify changes beyond the first page",
	async (conclusion) => {
		const head = "a".repeat(40),
			base = "c".repeat(40),
			other = "d".repeat(40);
		const result = await certificationFiles({
			repository: "example/product",
			sha: head,
			runId: "9",
			request: async (path: string) => {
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
			git: (args: string[]) => {
				if (args[0] === "rev-list") return `${head}\n${base}\n`;
				expect(args).toContain(base);
				expect(args).toContain(head);
				return "apps/api/src/index.ts\0README.md\0";
			},
		});
		expect(result).toEqual(
			conclusion === "success" ? ["apps/api/src/index.ts", "README.md"] : null,
		);
	},
);

test("an unavailable certification lookup falls back to the full suite", async () => {
	const head = "a".repeat(40);
	expect(
		await certificationFilesOrFull({
			repository: "example/product",
			sha: head,
			runId: "9",
			request: async () => {
				throw new Error("unavailable");
			},
			git: () => head,
		}),
	).toBeNull();
});

test("the office editor and Tedix OS build checks follow what Tedix OS bundles", () => {
	const root = mkdtempSync(join(tmpdir(), "affected-suite-"));
	try {
		const manifests = {
			"apps/os": { name: "@x/os", dependencies: { "@x/ui": "*" } },
			"apps/api": { name: "@x/api" },
			"packages/ui": { name: "@x/ui", dependencies: { "@x/core": "*" } },
			"packages/core": { name: "@x/core" },
		};
		for (const [workspace, manifest] of Object.entries(manifests)) {
			mkdirSync(join(root, workspace), { recursive: true });
			writeFileSync(
				join(root, workspace, "package.json"),
				JSON.stringify({ ...manifest, scripts: { "test:run": "tests" } }),
			);
		}
		const checked = (files: string[] | null) =>
			suiteSelection(root, { eventName: "push", files }).officeEditors;
		expect(checked(["apps/os/src/app.tsx"])).toBe(true);
		// A package Tedix OS reaches only through another package.
		expect(checked(["packages/core/src/index.ts"])).toBe(true);
		expect(checked(["bun.lock"])).toBe(true);
		expect(checked(null)).toBe(true);
		expect(checked(["apps/api/src/index.ts"])).toBe(false);
		expect(checked(["docs/public/index.md"])).toBe(false);
	} finally {
		rmSync(root, { recursive: true });
	}
});
