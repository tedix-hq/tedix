import * as z from "zod";

/** Most log rows one call returns. */
export const PRODUCTION_LOG_ROW_LIMIT = 100;
/** Cloudflare keeps Worker logs for about a week. */
const MAX_WINDOW_MINUTES = 7 * 24 * 60;

const WorkerNameSchema = z
	.string()
	.regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, "Use a Worker name such as tedix-api");

export const QueryProductionLogsInputSchema = z.strictObject({
	service: WorkerNameSchema.optional().describe(
		"Worker name from list_production_workers, for example tedix-api. Omit it to search every Worker.",
	),
	text: z
		.string()
		.trim()
		.min(1)
		.max(200)
		.optional()
		.describe("Literal text an event must contain. Not a pattern."),
	traceId: z
		.string()
		.regex(/^[A-Za-z0-9-]{8,64}$/)
		.optional()
		.describe("Cloudflare trace id, the `trace` field of a returned row."),
	sinceMinutes: z.coerce
		.number()
		.int()
		.min(1)
		.max(MAX_WINDOW_MINUTES)
		.default(20)
		.describe("Length of the window in minutes, ending at `until`."),
	until: z.iso
		.datetime()
		.optional()
		.describe("End of the window. Defaults to now."),
	limit: z.coerce
		.number()
		.int()
		.min(1)
		.max(PRODUCTION_LOG_ROW_LIMIT)
		.default(20),
});
export type QueryProductionLogsInput = z.infer<
	typeof QueryProductionLogsInputSchema
>;

export const QueryProductionLogsOutputSchema = z.object({
	from: z.iso.datetime(),
	to: z.iso.datetime(),
	limitReached: z
		.boolean()
		.describe(
			"True when more events may match. Narrow the window before claiming absence.",
		),
	rows: z
		.array(z.record(z.string(), z.json()))
		.max(PRODUCTION_LOG_ROW_LIMIT)
		.describe(
			"One row per event: time, service, trace, event name, outcome, message, error and timings. Never the raw event.",
		),
});

export const ListProductionWorkersInputSchema = z.strictObject({});

export const ListProductionWorkersOutputSchema = z.object({
	workers: z.array(
		z.object({
			name: z.string(),
			createdAt: z.string().nullable(),
			updatedAt: z.string().nullable(),
			handlers: z.array(z.string()),
			compatibilityDate: z.string().nullable(),
		}),
	),
});
