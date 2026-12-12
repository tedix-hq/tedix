import { expect, test } from "bun:test";
import { procedureParityGates } from "./preflight-profiles.mjs";

test("procedure parity runs the checks whose inputs changed", () => {
	const all = procedureParityGates(null).map((gate) => gate.name);
	const [api, reviewed, capability, native] = all;
	if (!api || !reviewed || !capability || !native)
		throw new Error("Expected four parity checks");
	const cases = [
		[null, all],
		["scripts/ci/preflight-gates.mjs", all],
		["packages/api-contract/src/contracts/os-app-runtime.ts", all],
		["packages/api-contract/src/utils/contract-routers.ts", all],
		[
			"packages/api-contract/src/schemas/mcp-capability-scopes.ts",
			[api, reviewed, capability, native],
		],
		["packages/api-contract/src/schemas/runner-policy.ts", [native]],
		[
			"packages/mcp-shared/src/auth/reviewed-rpc-endpoint-scopes.ts",
			[api, reviewed],
		],
		["apps/mcp/src/mcp/aggregate-tedi-catalog.generated.json", [native]],
		["apps/mcp/src/mcp/home-surface-tools.ts", [native]],
		["apps/api/src/rpc/routers/connections.ts", [api]],
		["apps/api/src/rpc/os-audit.ts", [api]],
		["apps/api/src/rpc/fleet-authority-guards.json", [api]],
		["apps/api/src/services/tool-schema-projection.ts", [api]],
		["apps/api/src/rpc/routers/contract-parity.test.ts", [api]],
		["apps/api/src/rpc/routers/projects.portfolio-access.test.ts", []],
		["README.md", []],
	] as const;
	for (const [file, expected] of cases) {
		const selected = procedureParityGates(file === null ? null : [file])
			.filter((gate) => gate.when)
			.map((gate) => gate.name);
		expect(selected).toEqual([...expected]);
	}
});
