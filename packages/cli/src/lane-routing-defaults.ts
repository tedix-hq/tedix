import type { RoutingPolicy } from "@tedix/api-contract/schemas/runner-routing";

export const defaultRoutingPolicy: RoutingPolicy = {
	version: 1,
	nearLimitPercent: 10,
	signalMaxAgeMs: 300_000,
	rules: [{ name: "unconfigured", tags: [], sizes: [], risks: [], routes: [] }],
	budgetFiles: {},
};
