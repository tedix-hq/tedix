import { createHash } from "node:crypto";
import { CONTRACT_MCP_ROUTES } from "@tedix/api-contract/generated/contract-mcp-routes";
import { CURATED_MCP_TOOL_NAMES } from "@tedix/api-contract/generated/curated-mcp-tool-names";
import type { ProductionReportRow } from "@tedix/api-contract/schemas/production-reports";
import { MCP_ANALYTICS_BLOB } from "@tedix/api-contract/schemas/mcp-analytics-fields";
import { readStoredToolReferences } from "@tedix/db/queries/stored-tool-references-report";
import { codemodeDataset } from "../lib/analytics-engine-codemode";
import { escapeSql, queryAE } from "../lib/analytics-engine-query";
import { withMcpServiceDeadline } from "../lib/mcp-service-deadline";
import type { BaseContext } from "../rpc/context";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";

/** First complete UTC day after the gateway began counting tool calls. */
const FIRST_COUNTED_DAY = "2026-11-22";
const DAY_MS = 86_400_000;
/** Analytics Engine keeps three months; older days cannot be cross-checked. */
const MAX_DAYS = 60;
const DAY_READ_CONCURRENCY = 6;
const ANALYTICS_ROW_LIMIT = 10_000;
/** ProductionReportRowSchema allows this many strings in one cell. */
const NAMES_PER_ROW = 200;

const CONTRACT_TOOL_NAMES = new Set(
	[...CONTRACT_MCP_ROUTES].flatMap(([, { tool, renameFrom }]) =>
		[tool, renameFrom].filter((name) => name !== undefined),
	),
);

/** A gateway name without its mount prefix or Code Mode namespace. */
function bareToolName(name: string): string {
	return name.split(/__|\./).at(-1) || name;
}

/**
 * Tenants name their own tools, so only names in the API contract are shown.
 * Others keep a digest that a known name can be matched against.
 */
function reportedToolName(bare: string): string {
	return CONTRACT_TOOL_NAMES.has(bare)
		? bare
		: `sha256:${createHash("sha256").update(bare).digest("hex").slice(0, 16)}`;
}

interface DayCounters {
	databaseBytes: number;
	rows: { toolName: string; calls: number }[];
}

async function readDay(
	env: BaseContext["env"],
	day: string,
): Promise<DayCounters | null> {
	try {
		return await withMcpServiceDeadline(async (signal) => {
			const response = await env.MCP_SERVICE.fetch(
				new Request("https://mcp/__internal/tool-counts", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Service-Binding": "true",
					},
					body: JSON.stringify({ day }),
					signal,
				}),
			);
			return response.ok ? ((await response.json()) as DayCounters) : null;
		});
	} catch {
		return null;
	}
}

/**
 * Calls per tool name since counting began, from the gateway's daily counters,
 * next to the calls Analytics Engine recorded on its own path. The counters
 * drop a call when their store is unavailable, so a name is unused only when
 * both sources say so. A day that cannot be read is marked, never zero.
 */
export async function runGatewayToolCalls({
	context,
	now,
}: ProductionReportRunInput): Promise<ProductionReportRun> {
	const env = context.env;
	const end = Date.parse(now.toISOString().slice(0, 10));
	const start = Math.max(
		Date.parse(FIRST_COUNTED_DAY),
		end - MAX_DAYS * DAY_MS,
	);
	const days = Array.from({ length: (end - start) / DAY_MS }, (_, index) =>
		new Date(start + index * DAY_MS).toISOString().slice(0, 10),
	);

	const readAnalytics = (dataset: string, eventType: string) => {
		const select = (group: string) =>
			queryAE<{ name: string; calls: number }>(
				env,
				`SELECT ${group} AS name, SUM(_sample_interval) AS calls
				FROM ${dataset}
				WHERE ${MCP_ANALYTICS_BLOB.eventType} = '${eventType}'
					AND timestamp >= toDateTime('${escapeSql(`${days[0]} 00:00:00`)}')
					AND timestamp < toDateTime('${escapeSql(`${now.toISOString().slice(0, 10)} 00:00:00`)}')
				GROUP BY name
				LIMIT ${ANALYTICS_ROW_LIMIT}`,
				"gateway_tool_calls",
			);
		return Promise.all([
			select(MCP_ANALYTICS_BLOB.toolName),
			select("toStartOfDay(timestamp)"),
		]);
	};

	const counters = new Map<string, DayCounters | null>();
	const pending = [...days];
	const [[directNames, directDays], [codeNames, codeDays]] = await Promise.all([
		readAnalytics(env.ANALYTICS_ENGINE_DATASET, "tool_call"),
		readAnalytics(codemodeDataset(env) ?? "", "rpc"),
		...Array.from({ length: DAY_READ_CONCURRENCY }, async () => {
			for (let day = pending.shift(); day; day = pending.shift())
				counters.set(day, await readDay(env, day));
		}),
	]);

	const totals = new Map<
		string,
		{ counted: number; days: number; direct: number; codeMode: number }
	>();
	const total = (name: string) => {
		const bare = bareToolName(name);
		const entry = totals.get(bare) ?? {
			counted: 0,
			days: 0,
			direct: 0,
			codeMode: 0,
		};
		totals.set(bare, entry);
		return entry;
	};
	for (const day of counters.values()) {
		const seen = new Set<string>();
		for (const { toolName, calls } of day?.rows ?? []) {
			total(toolName).counted += calls;
			seen.add(bareToolName(toolName));
		}
		for (const bare of seen) total(bare).days += 1;
	}
	for (const row of directNames.data)
		total(row.name).direct += Number(row.calls);
	for (const row of codeNames.data)
		total(row.name).codeMode += Number(row.calls);

	const analyticsOn = (
		rows: { name: string; calls: number }[],
		day: string,
	): number =>
		Number(rows.find(({ name }) => String(name).startsWith(day))?.calls ?? 0);
	const rows: ProductionReportRow[] = days.map((day) => {
		const read = counters.get(day);
		return {
			day,
			counted: read ? read.rows.reduce((sum, row) => sum + row.calls, 0) : null,
			names: read?.rows.length ?? null,
			databaseBytes: read?.databaseBytes ?? null,
			analyticsDirect: analyticsOn(directDays.data, day),
			analyticsCodeMode: analyticsOn(codeDays.data, day),
		};
	});
	const names = [...totals]
		.map(
			([bare, { counted, days: used, direct, codeMode }]) =>
				`${reportedToolName(bare)} ${counted} ${used} ${direct} ${codeMode}`,
		)
		.sort();
	for (let index = 0; index < names.length; index += NAMES_PER_ROW)
		rows.push({
			columns: "name counted daysUsed analyticsDirect analyticsCodeMode",
			tools: names.slice(index, index + NAMES_PER_ROW),
		});

	return {
		rows,
		complete:
			days.every((day) => counters.get(day)) &&
			[directNames, codeNames].every(
				({ data }) => data.length < ANALYTICS_ROW_LIMIT,
			),
		nextCursor: null,
		store: null,
	};
}

/** Which Tedix tools saved skills, policies, apps and profiles still name. */
export async function runStoredToolReferences(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const page = await readStoredToolReferences(input.context.db, {
		names: [...new Set([...CONTRACT_TOOL_NAMES, ...CURATED_MCP_TOOL_NAMES])],
		cursor: input.cursor,
		deadline: input.deadline,
	});
	return { ...page, store: "postgres" };
}
