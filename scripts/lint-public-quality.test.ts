import { describe, expect, test } from "bun:test";
import { compileRules, readRules, scanContent } from "./lint-public-quality";

const rules = compileRules(readRules());
const ids = (path: string, content: string) =>
	scanContent(path, content, rules).map((finding) => finding.rule);

describe("internal rules", () => {
	test("flag developer paths, private links and machine names", () => {
		expect(ids("docs/public/a.md", "run /Users/jane/repo/x.sh")).toEqual([
			"internal-local-path",
		]);
		expect(
			ids("docs/public/a.md", "see https://plan.ref.tools/abc for proof"),
		).toEqual(["internal-private-links"]);
		expect(ids("scripts/x.ts", "host janes-mbp-2")).toEqual([
			"internal-machine-identity",
		]);
	});
});

describe("config rules", () => {
	test("flag hardcoded hosts, tenants and model ids in source", () => {
		expect(ids("apps/api/src/cors.ts", '"https://os.tedix.dev",')).toEqual([
			"config-hardcoded-product-host",
		]);
		expect(ids("apps/api/src/x.ts", 'orgId: "org_tedix",')).toEqual([
			"config-literal-organization-id",
		]);
		expect(ids("apps/api/src/x.ts", 'if (orgId === "org_tedix")')).toEqual([
			"config-literal-organization-id",
			"config-tenant-branch",
		]);
		expect(ids("apps/api/src/x.ts", 'const MODEL = "gpt-5-mini";')).toEqual([
			"config-hardcoded-model-id",
		]);
	});
});
