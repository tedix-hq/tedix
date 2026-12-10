import { describe, expect, test } from "bun:test";
import { selectBunTestFiles } from "./preflight-bun-test-selection.mjs";

/**
 * A small stand-in repo: one shared package with an `exports` map, and one
 * bun-runner workspace whose tests reach it through different kinds of
 * import. Paths are repo-relative, as the gate sees them.
 */
const FILES: Record<string, string> = {
	"packages/shared/package.json": JSON.stringify({
		name: "@tedix/shared",
		exports: {
			"./util": "./src/util.ts",
			"./schema/*": { import: "./src/schema/*.ts" },
		},
	}),
	"packages/shared/src/util.ts": 'export { deep } from "./deep.js";',
	"packages/shared/src/deep.ts": "export const deep = 1;",
	"packages/shared/src/schema/work.ts": "export const work = 1;",

	"packages/tool/package.json": JSON.stringify({ name: "@tedix/tool" }),
	"packages/tool/bunfig.toml": '[test]\npreload = ["./src/test-env.ts"]\n',
	"packages/tool/src/test-env.ts": "process.env.X = '';",
	"packages/tool/src/a.ts": 'import { deep } from "@tedix/shared/util";',
	"packages/tool/src/a.test.ts": 'import "./a";',
	"packages/tool/src/b.ts":
		'import type { work } from "@tedix/shared/schema/work";',
	"packages/tool/src/b.test.ts": 'import "./b";',
	"packages/tool/src/c.ts": 'export const c = await import("./assets/c.json");',
	"packages/tool/src/assets/c.json": "{}",
	"packages/tool/src/c.test.ts": 'import "./c";',
	"packages/tool/src/d.test.ts": 'import "node:fs"; import "zod";',
	"packages/tool/src/guard.test.ts":
		'import { readFileSync } from "node:fs"; readFileSync(import.meta.dirname + "/a.ts");',
};

const PACKAGE_DIRS: Record<string, string> = {
	"@tedix/shared": "packages/shared",
	"@tedix/tool": "packages/tool",
};

function makeIo(files: Record<string, string> = FILES) {
	return {
		isFile: (file: string) => file in files,
		readSource: (file: string) => files[file] ?? null,
		packageDir: (name: string) => PACKAGE_DIRS[name],
		readManifest: (dir: string) => {
			const raw = files[`${dir}/package.json`];
			return raw ? JSON.parse(raw) : null;
		},
		listTestFiles: (dir: string) =>
			Object.keys(files)
				.filter(
					(f) =>
						f.startsWith(`${dir}/`) && /\.(test|spec)\.[cm]?[jt]sx?$/.test(f),
				)
				.sort(),
	};
}

const select = (changedFiles: string[], io = makeIo()) =>
	selectBunTestFiles({ workspaceDir: "packages/tool", changedFiles, io });

describe("selectBunTestFiles", () => {
	/*
	 * THE POINT. A change to the shared package used to run the consumer's
	 * whole suite; only the tests whose import graph reaches the change run
	 * now. guard.test.ts reads the checkout as data, so it always runs.
	 */
	test("a changed shared-package file selects the tests that reach it", () => {
		expect(select(["packages/shared/src/deep.ts"])).toEqual({
			mode: "files",
			files: ["src/a.test.ts", "src/guard.test.ts"],
			total: 5,
		});
	});

	test("suite infrastructure resets to the whole suite", () => {
		expect(select(["packages/tool/bunfig.toml"])).toEqual({
			mode: "all",
			reason: "packages/tool/bunfig.toml changed",
		});
		expect(select(["bun.lock"])).toEqual({
			mode: "all",
			reason: "bun.lock changed",
		});
		expect(
			select(["packages/tool/tsconfig.json", "packages/tool/src/b.ts"]),
		).toEqual({ mode: "all", reason: "packages/tool/tsconfig.json changed" });
		expect(select(["packages/tool/scripts/run-tests.ts"])).toEqual({
			mode: "all",
			reason: "packages/tool/scripts/run-tests.ts changed",
		});
	});

	/*
	 * An edge the walker cannot follow would silently drop a test, so an
	 * unresolvable import or an unparseable file is never "no test".
	 */
	test("an unresolvable import falls back to the whole suite, naming it", () => {
		const io = makeIo({
			...FILES,
			"packages/tool/src/a.ts": 'import "@tedix/shared/missing";',
		});
		expect(select(["packages/shared/src/deep.ts"], io)).toEqual({
			mode: "all",
			reason:
				"import graph incomplete: packages/tool/src/a.ts imports @tedix/shared/missing: @tedix/shared does not export ./missing",
		});
		const unknown = makeIo({
			...FILES,
			"packages/tool/src/a.ts": 'import "@tedix/nowhere/x";',
		});
		expect(select(["packages/shared/src/deep.ts"], unknown).mode).toBe("all");
		const relative = makeIo({
			...FILES,
			"packages/tool/src/a.ts": 'import "./gone";',
		});
		expect(select(["packages/shared/src/deep.ts"], relative)).toEqual({
			mode: "all",
			reason:
				"import graph incomplete: packages/tool/src/a.ts imports ./gone: no file resolves it",
		});
	});
});
