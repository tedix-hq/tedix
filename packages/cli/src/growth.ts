import { resolveCodeResult, truncationErrorMessage } from "./code-result";
import { errorText } from "./format-trace-inspect";
import {
	callGatewayTool,
	readGatewayProjection,
	type GatewayProjectionClient,
} from "./gateway-projection";
import { looksLikeUuid } from "./shared";

export interface GrowthContext {
	client: GatewayProjectionClient;
	json: boolean;
	positionals: string[];
	limit?: number;
}

export function growthUsage(): string {
	return [
		"tedix growth — growth snapshots of a tedi's memory, skills and autonomy",
		"",
		"  tedix growth list <tediId> [--limit <n>] [--json]",
		"        Compact trend table, newest first. --json adds expertise levels.",
		"  tedix growth latest <tediId> [--json]",
		"        The most recent snapshot.",
		"  tedix growth record <tediId> <orgId> <YYYY-MM-DD> '<metrics json>'",
		"        Record a snapshot (upserts on tedi and date). Needs platform:admin.",
		"",
		"Metrics JSON: facts, avgConfidence, skills, avgRevision, muscles, avgUsage,",
		"domains, autonomyRate (numbers) and expertiseLevels (object of strings).",
	].join("\n");
}

interface Snapshot {
	snapshotDate: string;
	metrics: Record<string, unknown> & { expertiseLevels?: unknown };
}

const COLUMNS: [string, string][] = [
	["facts", "facts"],
	["avgConfidence", "conf"],
	["skills", "skills"],
	["avgRevision", "rev"],
	["muscles", "muscles"],
	["avgUsage", "usage"],
	["domains", "domains"],
	["autonomyRate", "autonomy"],
];

/** Expertise levels alone can exceed the gateway's result cap; no column needs them. */
const tableFields = (prefix = "") => [
	`${prefix}snapshotDate`,
	...COLUMNS.map(([key]) => `${prefix}metrics.${key}`),
];

/** Read every page of a result the gateway kept because it was too large. */
function pagedClient(client: GatewayProjectionClient): GatewayProjectionClient {
	const runCode = (source: string) => client.runCode(source);
	return {
		runCode: async (source) => {
			const result = await resolveCodeResult(runCode, await runCode(source));
			if (result.truncated) throw new Error(truncationErrorMessage(result));
			return result.value;
		},
	};
}

function cell(value: unknown): string {
	if (typeof value !== "number") return "-";
	return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

export function renderGrowthTable(rows: Snapshot[]): string {
	if (rows.length === 0) return "No growth snapshots.";
	const header = ["date", ...COLUMNS.map(([, label]) => label)];
	const body = rows.map((row) => [
		row.snapshotDate,
		...COLUMNS.map(([key]) => cell(row.metrics?.[key])),
	]);
	const widths = header.map((h, i) =>
		Math.max(h.length, ...body.map((r) => r[i]?.length ?? 0)),
	);
	const line = (cols: string[]) =>
		cols
			.map((c, i) => c.padEnd(widths[i] ?? 0))
			.join("  ")
			.trimEnd();
	return [line(header), ...body.map(line)].join("\n");
}

function requireTedi(id: string | undefined): string {
	if (!id || !looksLikeUuid(id)) {
		throw new Error("Pass the tedi UUID, e.g. tedix growth list <tediId>");
	}
	return id;
}

function permissionError(error: unknown): boolean {
	return /platform:admin|scope|forbidden|not authorized|permission/i.test(
		errorText(error),
	);
}

export async function runGrowthCommand(ctx: GrowthContext): Promise<number> {
	const [verb, ...rest] = ctx.positionals;
	try {
		if (verb === "list") {
			const input: Record<string, unknown> = { tediId: requireTedi(rest[0]) };
			if (ctx.limit !== undefined) input.limit = ctx.limit;
			if (!ctx.json) input._fields = tableFields("data.");
			const value = (await readGatewayProjection(
				pagedClient(ctx.client),
				"memory.list_growth_snapshots",
				input,
			)) as { data?: Snapshot[] };
			const rows = Array.isArray(value?.data) ? value.data : [];
			console.log(
				ctx.json ? JSON.stringify(value, null, 2) : renderGrowthTable(rows),
			);
			return 0;
		}
		if (verb === "latest") {
			const input: Record<string, unknown> = { tediId: requireTedi(rest[0]) };
			if (!ctx.json) input._fields = tableFields();
			const value = (await readGatewayProjection(
				pagedClient(ctx.client),
				"memory.get_latest_growth_snapshot",
				input,
			)) as Partial<Snapshot> | null;
			if (ctx.json) console.log(JSON.stringify(value, null, 2));
			// The gateway wraps a missing snapshot as { data: null }.
			else
				console.log(
					renderGrowthTable(value?.snapshotDate ? [value as Snapshot] : []),
				);
			return 0;
		}
		if (verb === "record") {
			const [tediId, orgId, snapshotDate, metricsText] = rest;
			requireTedi(tediId);
			if (!orgId || !looksLikeUuid(orgId)) throw new Error("Pass the org UUID");
			if (!snapshotDate || !/^\d{4}-\d{2}-\d{2}$/.test(snapshotDate)) {
				throw new Error("Pass the snapshot date as YYYY-MM-DD");
			}
			let metrics: unknown;
			try {
				metrics = JSON.parse(metricsText ?? "");
			} catch {
				throw new Error("The metrics must be a JSON object");
			}
			let value: unknown;
			try {
				value = await callGatewayTool(
					ctx.client,
					"platform.create_growth_snapshots",
					{ tediId, orgId, snapshotDate, metrics },
				);
			} catch (error) {
				if (permissionError(error)) {
					throw new Error(
						"tedix growth record needs the platform:admin scope; this session does not have it.",
					);
				}
				throw error;
			}
			console.log(
				ctx.json
					? JSON.stringify(value, null, 2)
					: `Recorded growth snapshot for ${snapshotDate}.`,
			);
			return 0;
		}
		console.error(growthUsage());
		return 2;
	} catch (error) {
		console.error(errorText(error));
		return 1;
	}
}
