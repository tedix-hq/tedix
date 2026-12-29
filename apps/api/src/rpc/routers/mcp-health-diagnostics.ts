import type { CheckResult } from "./mcp-health-probe";

export function credentialLookupUnavailableResult(
	appSlug: string,
	mcpHost: string,
	detail: string,
) {
	return {
		app: appSlug,
		url: `https://${mcpHost}/mcp`,
		toolCount: null,
		status: "unavailable" as const,
		allPassed: false,
		passCount: 0,
		failCount: 1,
		totalDurationMs: 0,
		checks: [
			{
				name: "credential-lookup",
				passed: false,
				detail,
				durationMs: 0,
			},
		],
	};
}

export function checkedProbeResult(
	appSlug: string,
	mcpHost: string,
	checks: CheckResult[],
	totalDurationMs: number,
) {
	const passCount = checks.filter((c) => c.passed).length;
	const failCount = checks.filter((c) => !c.passed).length;
	const listToolsCheck = checks.find((check) => check.name === "list-tools");
	const toolCount =
		listToolsCheck?.passed && typeof listToolsCheck.data?.toolCount === "number"
			? listToolsCheck.data.toolCount
			: null;

	return {
		app: appSlug,
		url: `https://${mcpHost}/mcp`,
		toolCount,
		status: "checked" as const,
		allPassed: failCount === 0,
		passCount,
		failCount,
		totalDurationMs,
		checks: checks.map(({ inventory: _inventory, ...check }) => check),
		...(listToolsCheck?.inventory
			? { inventory: listToolsCheck.inventory }
			: {}),
	};
}
