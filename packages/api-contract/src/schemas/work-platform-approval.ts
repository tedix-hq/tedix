import * as z from "zod";

export const REQUEST_WORK_PLATFORM_APPROVAL =
	"workItems/requestPlatformApproval";
export const PLATFORM_APPROVAL_TRANSPORT = "platform_rpc";

// Keep the initial replay surface to one endpoint and the safe, single-row
// projection form. Adding a tool requires an explicit schema and executor.
export const WorkPlatformCallSchema = z.strictObject({
	tool: z.literal("run_tool_schema_sync"),
	args: z.strictObject({
		mode: z.literal("projection"),
		endpoints: z.tuple([z.string().min(3).max(200)]),
		regenerateToolIds: z.literal(true),
		apply: z.literal(true),
		incremental: z.literal(false),
	}),
});

export const RequestWorkPlatformApprovalSchema = WorkPlatformCallSchema.extend({
	id: z.uuid(),
	reason: z.string().trim().min(1).max(1000),
});

export const WorkPlatformApprovalResultSchema = z.object({
	approvalRequestId: z.uuid(),
	status: z.literal("pending"),
	url: z.url(),
});
