import { parseArgs } from "node:util";

const gatewayNeedle =
	"mcp_grant_timing|resolveSessionAuth|recordVerifiedMcpExecution|recordPolicyToolApproval|/audit/createEvent|/audit/createTelemetryBatch";

export const usage =
	"Usage: bun run logs -- [--service <name>] [--needle <text>] [--min-duration-ms <ms>] [--gateway] [--trace <id>] [--since <20m|ISO>] [--until <ISO>] [--limit <1-1000>]";

// Operators use the short Worker names; Cloudflare records the deployed ones.
const deployedServices: Record<string, string> = {
	"tedi-runtime": "tedix-tedi-runtime",
	"workspace-do": "tedix-workspace-do",
	"gateway-auth": "tedix-gateway-auth",
	api: "tedix-api",
	mcp: "tedix-mcp",
	os: "tedix-os",
};

const valueOptions = new Set([
	"--service",
	"--needle",
	"--min-duration-ms",
	"--trace",
	"--since",
	"--until",
	"--limit",
]);

function normalizeArgs(args: string[]) {
	const normalized = args[0] === "--" ? args.slice(1) : [...args];
	for (let index = 0; index < normalized.length; index++) {
		const arg = normalized[index]!;
		if (arg === "--") break;
		const next = normalized[index + 1];
		// parseArgs otherwise treats these separate string values as ambiguous.
		if (valueOptions.has(arg) && (next === "--help" || next === "-h")) {
			normalized.splice(index, 2, `${arg}=${next}`);
		}
	}
	return normalized;
}

export function wantsHelp(args: string[]) {
	for (const arg of normalizeArgs(args)) {
		if (arg === "--") break;
		if (arg === "--help" || arg === "-h") return true;
	}
	return false;
}

export function buildQuery(args: string[], now = Date.now()) {
	const { values } = parseArgs({
		args: normalizeArgs(args),
		options: {
			service: { type: "string" },
			needle: { type: "string" },
			"min-duration-ms": { type: "string" },
			trace: { type: "string" },
			since: { type: "string", default: "20m" },
			until: { type: "string" },
			limit: { type: "string", default: "100" },
			gateway: { type: "boolean" },
		},
	});
	const duration = /^(\d+)(s|m|h|d)$/.exec(values.since!);
	const to = values.until ? Date.parse(values.until) : now;
	const from = duration
		? to -
			Number(duration[1]) *
				{ s: 1000, m: 60000, h: 3600000, d: 86400000 }[duration[2]!]!
		: Date.parse(values.since!);
	const limit = Number(values.limit);
	if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to)
		throw new Error(
			"Use --since 20m or an ISO timestamp before --until (default: now).",
		);
	if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
		throw new Error("--limit must be an integer from 1 to 1000.");
	const service = values.service
		? (deployedServices[values.service] ?? values.service)
		: undefined;
	const filters = [];
	if (values["min-duration-ms"] !== undefined) {
		const value = Number(values["min-duration-ms"]);
		if (!Number.isSafeInteger(value) || value < 1)
			throw new Error("--min-duration-ms must be a positive integer.");
		filters.push({
			key: "durationMs",
			value,
			operation: "gte",
			type: "number",
		});
	}
	for (const [key, value] of [
		["$metadata.service", service],
		["$metadata.traceId", values.trace],
	] as const) {
		if (value) filters.push({ key, value, operation: "eq", type: "string" });
	}
	const query = {
		queryId: "local-worker-logs",
		view: "events",
		preview: true,
		limit,
		timeframe: { from, to },
		parameters: {
			datasets: ["cloudflare-workers"],
			filters,
			...(values.needle || values.gateway
				? {
						needle: {
							value: values.gateway ? gatewayNeedle : values.needle,
							isRegex: !!values.gateway,
						},
					}
				: {}),
		},
	};
	// Cloudflare accepts one full-text needle per query.
	return {
		query,
		service,
		gatewayText: values.gateway ? values.needle : undefined,
	};
}

export function filterGatewayEvents<T>(events: T[], text: string | undefined) {
	if (!text) return events;
	const needle = text.toLowerCase();
	const matches = (value: unknown): boolean => {
		if (typeof value === "string") return value.toLowerCase().includes(needle);
		if (value && typeof value === "object")
			return Object.values(value).some(matches);
		return false;
	};
	return events.filter(matches);
}
