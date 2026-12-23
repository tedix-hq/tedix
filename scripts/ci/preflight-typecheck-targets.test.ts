import { expect, test } from "bun:test";
import { typeCheckTargets } from "./preflight-typecheck-targets.mjs";

test("selects database tests and nested CMS inputs while skipping root prose and deleted workspaces", () => {
	const targets = typeCheckTargets(
		[
			"packages/db/src/queries/items.test.ts",
			"apps/cms/templates/tedix/README.md",
			"apps/os/README.md",
			"packages/removed/src/gone.ts",
			"scripts/ci/preflight-gates.mjs",
		],
		(dir) => dir !== "packages/removed",
	);

	expect(new Set(targets)).toEqual(new Set(["apps/cms", "packages/db"]));
});

test("leaves workspace selection to full preflight when there is no changed-file list", () => {
	expect(typeCheckTargets(null, () => true)).toEqual([]);
});
