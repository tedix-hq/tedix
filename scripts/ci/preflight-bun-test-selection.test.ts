import { describe, expect, test } from "bun:test";
import {
	selectBunTestFiles,
	selectBunTestWorkspaces,
} from "./preflight-bun-test-selection.mjs";

const TEST_SOURCES = {
	"packages/tool/src/guard.test.ts":
		'import { readFileSync } from "node:fs"; readFileSync(import.meta.dirname + "/a.ts");',
	"packages/tool/src/a.test.ts": 'import "./a";',
	"packages/tool/src/unrelated.test.ts": 'import "node:fs"; import "zod";',
};

const FILES: Record<string, string> = {
	...TEST_SOURCES,
	"packages/shared/package.json": JSON.stringify({
		exports: { "./util": "./src/util.ts" },
	}),
	"packages/shared/src/util.ts": 'export { deep } from "./deep.js";',
	"packages/shared/src/deep.ts": "export const deep = 1;",
	"packages/tool/src/a.ts": 'import { deep } from "@tedix/shared/util";',
};

const select = (changedFiles: string[], files = FILES) =>
	selectBunTestFiles({
		workspaceDir: "packages/tool",
		changedFiles,
		io: {
			isFile: (file) => file in files,
			readSource: (file) => files[file] ?? null,
			packageDir: (name) =>
				name === "@tedix/shared" ? "packages/shared" : undefined,
			readManifest: (dir) => {
				const raw = files[`${dir}/package.json`];
				return raw ? JSON.parse(raw) : null;
			},
			listTestFiles: () => Object.keys(TEST_SOURCES),
		},
	});

describe("selectBunTestFiles", () => {
	test("selects transitive consumers and tests that read the checkout directly", () => {
		expect(select(["packages/shared/src/deep.ts"])).toEqual({
			mode: "files",
			files: ["src/a.test.ts", "src/guard.test.ts"],
			total: 3,
		});
	});

	test.each(["bun.lock", "packages/tool/scripts/run-tests.ts"])(
		"runs the whole suite when %s changes alongside source",
		(file) => {
			expect(select([file, "packages/tool/src/a.ts"]).mode).toBe("all");
		},
	);

	test.each(["@tedix/shared/missing", "./gone"])(
		"runs the whole suite when %s cannot be resolved",
		(specifier) => {
			expect(
				select(["packages/shared/src/deep.ts"], {
					...FILES,
					"packages/tool/src/a.ts": `import "${specifier}";`,
				}),
			).toMatchObject({
				mode: "all",
				reason: expect.stringContaining(specifier),
			});
		},
	);
});

describe("selectBunTestWorkspaces", () => {
	const bunWorkspaces = ["packages/tool", "apps/runner"];

	test("root compiler config selects Bun workspaces without import-graph targets", () => {
		expect(
			selectBunTestWorkspaces(["tsconfig.base.json"], [], bunWorkspaces),
		).toEqual(bunWorkspaces);
	});

	test("workspace compiler config keeps only affected Bun workspaces", () => {
		expect(
			selectBunTestWorkspaces(
				["packages/tool/tsconfig.json"],
				["packages/tool", "apps/vitest"],
				bunWorkspaces,
			),
		).toEqual(["packages/tool"]);
		expect(select(["packages/tool/tsconfig.json"]).mode).toBe("all");
	});
});
