import type { QueryProductionLogsInput } from "@tedix/api-contract/schemas/production-logs";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	type LogEvent,
	workerLogRows,
} from "@tedix/api-contract/utils/worker-log-row";
import { scrubText } from "@tedix/context-core/trace-safety";
import { redactPersonalDataText } from "@tedix/mcp-shared/personal-data-redact";
import * as z from "zod";
import {
	hasWorkersObservabilityConfig,
	queryWorkerLogEvents,
} from "../lib/workers-observability";
import type { BaseContext } from "../rpc/context";
import { isProductionReportOperator } from "./production-reports";
import {
	cloudflareGet,
	cloudflareReportCredentials,
} from "./production-reports-cloudflare";

const MAX_TEXT_CHARS = 500;
/** Fields that hold free text rather than ids, so masking cannot damage an id. */
const FREE_TEXT_FIELDS = new Set(["message", "errorMessage", "dbMessage"]);

/** Why this caller cannot read the installation's Workers, or null. */
export function productionLogsUnavailableReason(
	kind: "logs" | "workers",
	env: BaseContext["env"],
	organizationId: string,
): string | null {
	if (!isProductionReportOperator(env, organizationId))
		return "Production Worker logs and lists are read only by the installation's operator organization (PRODUCTION_REPORT_OPERATOR_ORGS).";
	if (kind === "logs" && !hasWorkersObservabilityConfig(env))
		return "The installation has no read-only Workers logs token (CF_OBSERVABILITY_TOKEN) or account id.";
	if (kind === "workers" && !cloudflareReportCredentials(env))
		return "The installation has no read-only Cloudflare report token (PRODUCTION_REPORT_CF_API_TOKEN) or account id.";
	return null;
}

/** Plain JSON without credentials, personal data in messages, or long text. */
function safeRow(row: ReturnType<typeof workerLogRows>[number]) {
	return JSON.parse(
		JSON.stringify(row, (key, value: unknown) => {
			if (typeof value !== "string") return value;
			const text = scrubText(value);
			return (
				FREE_TEXT_FIELDS.has(key) ? redactPersonalDataText(text) : text
			).slice(0, MAX_TEXT_CHARS);
		}),
	);
}

const optionalText = z.string().optional().catch(undefined);
const optionalNumber = z.number().optional().catch(undefined);
/** A log event as Cloudflare returns it; only its time is required. */
const LogEventSchema = z.object({
	timestamp: z.number(),
	source: z.record(z.string(), z.unknown()).optional().catch(undefined),
	$metadata: z
		.object({
			service: optionalText,
			traceId: optionalText,
			requestId: optionalText,
		})
		.optional()
		.catch(undefined),
	$workers: z
		.object({
			wallTimeMs: optionalNumber,
			cpuTimeMs: optionalNumber,
			outcome: optionalText,
			event: z
				.object({
					response: z
						.object({ status: optionalNumber })
						.optional()
						.catch(undefined),
				})
				.optional()
				.catch(undefined),
		})
		.optional()
		.catch(undefined),
});

function logEvent(event: Record<string, unknown>): LogEvent {
	const parsed = LogEventSchema.safeParse(event);
	if (!parsed.success)
		throw new Error("Cloudflare returned a log event without a time");
	return parsed.data;
}

export async function queryProductionLogs(
	env: BaseContext["env"],
	input: QueryProductionLogsInput,
	now = Date.now(),
) {
	if (!hasWorkersObservabilityConfig(env))
		throw new Error("Workers logs token unavailable");
	const toMs = input.until ? Date.parse(input.until) : now;
	const fromMs = toMs - input.sinceMinutes * 60_000;
	const events = await queryWorkerLogEvents(env, {
		fromMs,
		toMs,
		service: input.service,
		traceId: input.traceId,
		text: input.text,
		limit: input.limit,
	});
	return {
		from: new Date(fromMs).toISOString(),
		to: new Date(toMs).toISOString(),
		limitReached: events.length >= input.limit,
		rows: workerLogRows(events.map(logEvent))
			.slice(0, input.limit)
			.map(safeRow),
	};
}

const textOrNull = (value: unknown) =>
	typeof value === "string" ? value : null;

export async function listProductionWorkers(env: BaseContext["env"]) {
	const credentials = cloudflareReportCredentials(env);
	if (!credentials) throw new Error("Cloudflare report token unavailable");
	const json = await cloudflareGet(credentials, "/workers/scripts", {});
	if (!Array.isArray(json.result))
		throw new Error("Cloudflare returned no Worker list");
	return {
		workers: json.result
			.filter(isRecord)
			.flatMap((script) =>
				typeof script.id === "string"
					? [
							{
								name: script.id,
								createdAt: textOrNull(script.created_on),
								updatedAt: textOrNull(script.modified_on),
								handlers: Array.isArray(script.handlers)
									? script.handlers.filter(
											(handler): handler is string =>
												typeof handler === "string",
										)
									: [],
								compatibilityDate: textOrNull(script.compatibility_date),
							},
						]
					: [],
			)
			.sort((a, b) => a.name.localeCompare(b.name)),
	};
}
