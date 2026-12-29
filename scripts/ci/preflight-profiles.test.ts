import { expect, test } from "bun:test";
import { procedureParityGates } from "./preflight-profiles.mjs";

test("procedure parity runs the checks whose inputs changed", () => {
	const api = "apps/api";
	const reviewed = "packages/mcp-shared";
	const capability = "packages/api-contract";
	const native = "apps/mcp";
	const all = [api, reviewed, capability, native];
	const cases = [
		[null, all],
		["packages/api-contract/src/contracts/os-app-runtime.ts", all],
		["packages/api-contract/src/schemas/mcp-capability-scopes.ts", all],
		// A schema-only push used to leave the generated catalog stale.
		[
			"packages/api-contract/src/schemas/runner-policy.ts",
			[capability, native],
		],
		[
			"packages/api-contract/src/generated/contract-mcp-routes.ts",
			[capability],
		],
		[
			"packages/mcp-shared/src/auth/reviewed-rpc-endpoint-scopes.ts",
			[api, reviewed],
		],
		["apps/mcp/src/mcp/aggregate-tedi-catalog.generated.json", [native]],
		["apps/api/src/rpc/routers/connections.ts", [api]],
		["apps/api/src/rpc/routers/contract-parity.test.ts", [api]],
		["apps/api/src/rpc/routers/projects.portfolio-access.test.ts", []],
	] as const;
	for (const [file, expected] of cases) {
		const selected = procedureParityGates(file === null ? null : [file])
			.filter((gate) => gate.when)
			.map(({ cmd }) => cmd[cmd.indexOf("--cwd") + 1]);
		expect(selected.sort(), file ?? "full preflight").toEqual(
			[...expected].sort(),
		);
	}
	const routeGate = procedureParityGates([
		"packages/api-contract/src/contracts/os-app-runtime.ts",
	]).find(({ cmd }) =>
		cmd.includes("src/generated/contract-mcp-routes.test.ts"),
	);
	expect(routeGate?.when).toBe(true);
});
