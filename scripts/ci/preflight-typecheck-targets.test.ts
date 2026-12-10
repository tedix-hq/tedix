import { describe, expect, test } from "bun:test";
import { typeCheckTargets } from "./preflight-typecheck-targets.mjs";

const allWorkspacesExist = () => true;

describe("typeCheckTargets", () => {
	test("covers both roots at once, sorted and de-duplicated", () => {
		expect(
			typeCheckTargets(
				[
					"packages/db/src/schema/a.ts",
					"apps/os/src/main.tsx",
					"packages/cli/src/work.ts",
					"packages/cli/src/auth-resolve.ts",
				],
				allWorkspacesExist,
			),
		).toEqual(["apps/os", "packages/cli", "packages/db"]);
	});
});
