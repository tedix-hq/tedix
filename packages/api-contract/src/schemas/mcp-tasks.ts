import * as z from "zod";
import { JsonValueSchema } from "./common";

export const McpTaskStatusSchema = z.enum([
	"working",
	"input_required",
	"completed",
	"cancelled",
	"failed",
]);

export const McpTaskJsonRpcErrorSchema = z.object({
	code: z.number().int(),
	message: z.string().min(1),
	data: JsonValueSchema.optional().describe(
		"Optional provider-specific error detail; JSON-RPC errors are valid with only code and message.",
	),
});
export type McpTaskJsonRpcError = z.infer<typeof McpTaskJsonRpcErrorSchema>;

export const McpTaskInputRequestsSchema = z.record(
	z.string().min(1),
	JsonValueSchema,
);
export type McpTaskInputRequests = z.infer<typeof McpTaskInputRequestsSchema>;

export const McpTaskInputResponsesSchema = z.record(
	z.string().min(1),
	JsonValueSchema,
);
export type McpTaskInputResponses = z.infer<typeof McpTaskInputResponsesSchema>;

export const McpTaskBaseSchema = z.object({
	taskId: z.string().min(1),
	status: McpTaskStatusSchema,
	statusMessage: z
		.string()
		.optional()
		.describe(
			"Optional status-specific progress detail; task state remains authoritative when a provider emits no message.",
		),
	createdAt: z.iso.datetime(),
	lastUpdatedAt: z.iso.datetime(),
	ttlMs: z
		.number()
		.int()
		.nonnegative()
		.nullable()
		.describe("Null when the task has no server-enforced expiry."),
	pollIntervalMs: z
		.number()
		.int()
		.positive()
		.optional()
		.describe(
			"Optional server polling hint; clients choose their bounded default when it is absent.",
		),
});

export const McpWorkingTaskSchema = McpTaskBaseSchema.extend({
	status: z.literal("working"),
});

export const McpInputRequiredTaskSchema = McpTaskBaseSchema.extend({
	status: z.literal("input_required"),
	inputRequests: McpTaskInputRequestsSchema,
});

export const McpCompletedTaskSchema = McpTaskBaseSchema.extend({
	status: z.literal("completed"),
	result: z.record(z.string(), JsonValueSchema),
});

export const McpFailedTaskSchema = McpTaskBaseSchema.extend({
	status: z.literal("failed"),
	error: McpTaskJsonRpcErrorSchema,
});

export const McpCancelledTaskSchema = McpTaskBaseSchema.extend({
	status: z.literal("cancelled"),
});

export const McpDetailedTaskSchema = z.discriminatedUnion("status", [
	McpWorkingTaskSchema,
	McpInputRequiredTaskSchema,
	McpCompletedTaskSchema,
	McpFailedTaskSchema,
	McpCancelledTaskSchema,
]);

export const McpCreateTaskResultSchema = McpDetailedTaskSchema.and(
	z.object({ resultType: z.literal("task") }),
);

export const McpGetTaskResultSchema = McpDetailedTaskSchema.and(
	z.object({ resultType: z.literal("complete") }),
);
export type McpGetTaskResult = z.infer<typeof McpGetTaskResultSchema>;

export const McpUpdateTaskResultSchema = z.object({
	resultType: z.literal("complete"),
});

export const McpCancelTaskResultSchema = z.object({
	resultType: z.literal("complete"),
});
