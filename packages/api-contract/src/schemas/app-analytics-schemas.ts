import * as z from "zod";
import { JsonValueSchema } from "./common";

export const WidgetEventSchema = z.object({
	id: z.uuid(),
	organizationId: z.uuid().optional(),
	appId: z.uuid(),
	sessionId: z.string().max(256),
	eventType: z.enum([
		"item_impression",
		"item_click",
		"external_cta_click",
		"checkout_start",
		"filter",
		"sort",
		"select_item",
		"attention_impression",
		"attention_open",
		"attention_review",
		"attention_still_open",
	]),
	itemId: z.string().max(256).optional(),
	itemPosition: z.number().int().min(0).max(10000).optional(),
	widgetKey: z.string().max(128).optional(),
	displayMode: z.enum(["inline", "fullscreen", "pip", "modal"]).optional(),
	metadata: z.record(z.string().max(64), JsonValueSchema).optional(),
	createdAt: z.string().datetime().optional(),
});

export type WidgetEvent = z.infer<typeof WidgetEventSchema>;

export const AppToolBreakdownItemSchema = z.object({
	toolName: z.string(),
	totalCalls: z.number(),
	successCalls: z.number(),
	failedCalls: z.number(),
	successRate: z.number(),
	avgDurationMs: z.number(),
	maxDurationMs: z.number(),
	/** Average request payload size in bytes (AE double3 toolInputSize). */
	avgInputBytes: z.number().default(0),
	/** Average response payload size in bytes (AE double4 toolOutputSize). */
	avgOutputBytes: z.number().default(0),
});

export const AppToolBreakdownSchema = z.object({
	tools: z.array(AppToolBreakdownItemSchema),
});

export const AppSummarySchema = z.object({
	totalEvents: z.number(),
	toolCalls: z.number(),
	promptCalls: z.number(),
	codeExecs: z.number(),
	successRate: z.number(),
	avgDurationMs: z.number(),
	uniqueUsers: z.number(),
	uniqueCallerTypes: z.array(z.string()),
});

export const TimeSeriesBucketSchema = z.object({
	bucket: z.string(),
	totalEvents: z.number(),
	successEvents: z.number(),
	failedEvents: z.number(),
	avgDurationMs: z.number(),
});

export const AppTimeSeriesSchema = z.object({
	buckets: z.array(TimeSeriesBucketSchema),
});

export const RecentExecutionSchema = z.object({
	executionId: z.string(),
	success: z.boolean(),
	durationMs: z.number(),
	timestamp: z.string(),
	toolCount: z.number(),
});

export const RecentExecutionsSchema = z.object({
	executions: z.array(RecentExecutionSchema),
});

export const AppActivityFreshnessSchema = z.object({
	windowStart: z.string().datetime(),
	windowEnd: z.string().datetime(),
	currentWindow: z.object({
		totalEvents: z.number(),
		toolExecutions: z.number(),
		codeExecutions: z.number(),
		toolErrors: z.number(),
	}),
	latestAuditEvent: z
		.object({
			action: z.string(),
			resourceId: z.string().nullable(),
			timestamp: z.string().datetime(),
			durationMs: z.number().nullable(),
			executionId: z.string().nullable(),
			traceId: z.string().nullable(),
			toolCount: z.number().nullable(),
			namespaceCount: z.number().nullable(),
		})
		.nullable(),
});

export const ExecutionEventSchema = z.object({
	toolName: z.string(),
	success: z.boolean(),
	durationMs: z.number(),
	timestamp: z.string(),
	eventType: z.string(),
	appSlug: z.string(),
	/** Error name/code for failed inner calls (audit-sourced; null when ok/unknown). */
	errorCode: z.string().nullish(),
});

export type ExecutionEvent = z.infer<typeof ExecutionEventSchema>;

export const AppDescriptorSchema = z.object({
	id: z.string(),
	label: z.string(),
	slug: z.string().nullable(),
	unresolved: z.boolean(),
});
export type AppDescriptor = z.infer<typeof AppDescriptorSchema>;
