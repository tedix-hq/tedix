import { z } from "zod";

export const cronToolFields = {
	action: z.enum([
		"list",
		"add",
		"edit",
		"update",
		"renew",
		"pause",
		"resume",
		"remove",
		"status",
		"run",
	]),
	job: z
		.object({
			name: z.string().optional(),
			schedule: z
				.object({
					kind: z.enum(["at", "every", "cron"]).optional(),
					at: z.string().optional(),
					everyMs: z.number().optional(),
					expr: z.string().optional(),
					tz: z
						.string()
						.optional()
						.describe(
							"IANA time zone for cron, e.g. Europe/Berlin. Defaults to UTC.",
						),
				})
				.optional(),
			payload: z
				.object({
					kind: z.enum(["agentTurn", "systemEvent"]).optional(),
					message: z.string().optional(),
					text: z.string().optional(),
				})
				.optional(),
			message: z.string().optional(),
			sessionTarget: z
				.string()
				.optional()
				.describe(
					"Session key for an MCP cron add or edit, e.g. night-shadow.",
				),
			session: z.string().optional().describe("Alias for sessionTarget."),
			expiresAt: z.string().optional(),
		})
		.optional(),
	id: z.string().optional(),
	jobId: z.string().optional(),
};

export const cronToolInput = z.object(cronToolFields);
export type CronToolInput = z.infer<typeof cronToolInput>;

export const CRON_TOOL_DESCRIPTION = `Manage this tedi's scheduled jobs. List or status shows jobs. Add requires job.message and job.schedule: {kind:"at",at:ISO}, {kind:"every",everyMs}, or {kind:"cron",expr,tz?}. Use "0 9 * * 1-5" with tz "Europe/Berlin" for 9:00 local on weekdays. Omit tz for UTC. A job added in chat fires in that conversation. Through MCP, set job.sessionTarget (or job.session) to choose a session on add or edit. Recurring jobs expire after 30 days by default; job.expiresAt can extend this up to 365 days from now.

When you confirm a recurring job was created or renewed, include its returned stopNotice in your reply. To keep an existing recurring job going, list the jobs, then use action "renew" with its id; this moves the stop date by 30 days within the 365-day ceiling. Edit (also called update) requires id and the job fields to change (for example job.message or job.schedule.expr). Pause and resume require id and keep the same job. A paused job can be edited. Run (fire now) and remove (delete) also require id. Policy-protected jobs cannot be changed here.`;
