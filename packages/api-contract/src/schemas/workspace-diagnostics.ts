import * as z from "zod";
const uuid = z.uuid();
const id = z.string().min(1).max(200);
const range = { from: z.iso.datetime(), to: z.iso.datetime() };
export const DiagnosticsReadSchema = z
	.discriminatedUnion("action", [
		z.strictObject({
			action: z.literal("getAppSummary"),
			filters: z.strictObject({ appId: uuid, ...range }),
		}),
		z.strictObject({
			action: z.literal("getAppFreshness"),
			filters: z.strictObject({ appId: uuid }),
		}),
		z.strictObject({
			action: z.literal("listToolMetrics"),
			filters: z.strictObject({ appId: uuid, ...range }),
		}),
		z.strictObject({
			action: z.literal("getAppTimeSeries"),
			filters: z.strictObject({ appId: uuid, ...range }),
		}),
		z.strictObject({
			action: z.literal("getValidationHealth"),
			filters: z.strictObject({ ...range }),
		}),
		z.strictObject({
			action: z.literal("getWidgetHealth"),
			filters: z.strictObject({ ...range }),
		}),
		z.strictObject({
			action: z.literal("getCaptureHealth"),
			filters: z.strictObject({ since: z.iso.datetime() }),
		}),
		z.strictObject({
			action: z.literal("getReplyDraftAcceptance"),
			filters: z.strictObject({ since: z.iso.datetime() }),
		}),
		z.strictObject({
			action: z.literal("getLessonEffectiveness"),
			filters: z.strictObject({ weeks: z.number().int().min(1).max(8) }),
		}),
		z.strictObject({
			action: z.literal("getRunnerThroughput"),
			filters: z.strictObject({
				machineName: id,
				hours: z.number().int().min(1).max(48),
			}),
		}),
		z.strictObject({
			action: z.literal("getFactLifecycle"),
			filters: z.strictObject({ tediId: uuid.optional() }),
		}),
		z.strictObject({
			action: z.literal("getProducerQuality"),
			filters: z.strictObject({
				tediId: uuid,
				windowDays: z.number().int().min(7).max(90),
			}),
		}),
		z.strictObject({
			action: z.literal("listGrowthSnapshots"),
			filters: z.strictObject({ tediId: uuid }),
		}),
		z.strictObject({
			action: z.literal("listEvaluations"),
			filters: z.strictObject({}),
		}),
		z.strictObject({
			action: z.literal("listEvaluationRuns"),
			filters: z.strictObject({ definitionId: id.optional() }),
		}),
		z.strictObject({
			action: z.literal("getEvaluationRun"),
			filters: z.strictObject({ runId: id }),
		}),
		z.strictObject({
			action: z.literal("checkMcpHealth"),
			filters: z.strictObject({
				appSlug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,99}$/),
			}),
		}),
	])
	.refine(({ filters }) => {
		if (!("from" in filters)) return true;
		const ms = Date.parse(filters.to) - Date.parse(filters.from);
		return ms > 0 && ms <= 31 * 86400000;
	}, "Choose a positive time range of up to 31 days.");
export const DiagnosticsRequestSchema = z.strictObject({
	organizationId: z.string().min(1),
	workspaceId: z.string().min(1),
	senderSubject: z.string().min(1),
	read: DiagnosticsReadSchema,
});
export type DiagnosticsRequest = z.output<typeof DiagnosticsRequestSchema>;
