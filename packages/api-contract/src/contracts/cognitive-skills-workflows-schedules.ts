import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { SkillLifecycleStateSchema } from "@tedix/api-contract/schemas/skill-lifecycle-schemas";
import {
	SkillScheduleRecipientsSchema,
	SkillScheduleSchema,
} from "@tedix/api-contract/schemas/skill-run-schemas";
import { SkillReportDeliverySchema } from "@tedix/api-contract/schemas/os-workspace-schedules";
import {
	SkillScheduleControlInputSchema,
	SkillScheduleControlResultSchema,
	SkillScheduleUpdateInputSchema,
	SkillScheduleUpdateResultSchema,
} from "@tedix/api-contract/schemas/cognitive-skills";

export function createSkillWorkflowScheduleListProcedures() {
	return {
		listWorkflowSchedules: oc
			.route({
				mcp: { tool: "list_skill_workflow_schedules", kind: "read" },
				method: "GET",
				path: "/skills/list-workflow-schedules",
				tags: ["cognitive"],
				summary: "List manifest-owned skill workflow schedules",
			})
			.input(
				z.strictObject({
					skillId: z.string().optional(),
					slug: z.string().optional(),
					tediId: z.string().optional(),
					enabled: z.boolean().optional(),
					limit: z.number().int().min(1).max(200).optional().default(100),
					offset: z
						.number()
						.int()
						.min(0)
						.optional()
						.default(0)
						.describe("Zero-based page offset; omitted by legacy callers"),
					query: z
						.string()
						.trim()
						.max(120)
						.optional()
						.describe("Optional cron or linked-skill metadata search"),
				}),
			)
			.output(
				z.object({
					schedules: z.array(
						SkillScheduleSchema.extend({
							skillTitle: z.string().nullable(),
							lifecycleState: SkillLifecycleStateSchema.nullable(),
							pausedTediName: z.string().nullish(),
							reportDelivery: SkillReportDeliverySchema.optional(),
							/** Returned when one skill is asked for. */
							failureRecipients: SkillScheduleRecipientsSchema.optional(),
						}),
					),
					total: z.number().int().nonnegative(),
					offset: z.number().int().nonnegative(),
					limit: z.number().int().positive(),
					nextOffset: z
						.number()
						.int()
						.nonnegative()
						.nullable()
						.describe("Next page offset, or null when this is the last page"),
				}),
			),
	};
}

export function createSkillWorkflowScheduleControlProcedures() {
	return {
		listReportRecipients: oc
			.route({
				method: "GET",
				tags: ["cognitive"],
				summary: "List permitted recipients for a scheduled report",
				mcp: { tool: "list_skill_report_recipients", kind: "read" },
			})
			.input(
				z.strictObject({
					tediId: z.string().min(1),
					workspaceId: z.uuid(),
					search: z.string().trim().max(120).optional(),
				}),
			)
			.output(
				z.object({
					items: z.array(z.object({ id: z.string(), name: z.string() })),
				}),
			),

		saveScheduledReport: oc
			.route({
				method: "POST",
				tags: ["internal"],
				summary: "Save a scheduled workflow's report from the internal runtime",
				mcp: { hidden: true },
			})
			.input(
				z.strictObject({
					runId: z.uuid(),
					executionEpoch: z.number().int().nonnegative(),
					markdown: z.string().trim().min(1).max(25_000),
				}),
			)
			.output(z.object({ outputId: z.uuid().nullable() })),

		setScheduleCover: oc
			.route({
				mcp: { tool: "set_skill_schedule_cover", kind: "write" },
				method: "POST",
				path: "/skills/set-schedule-cover",
				tags: ["cognitive"],
				summary: "Name who covers a schedule's failures for a while",
				description:
					"Owner/admin only, as a signed-in person. Use for 'have <teammate> cover this schedule until <date>'. Until `until`, notices about failed or paused runs go to that person; the cover then ends by itself. cover: null ends it now. The tedi, the cadence, personal connections and approval routing do not change. userId is an active member of the organization (list them first).",
			})
			.input(
				z.strictObject({
					organizationId: z.uuid().optional(),
					id: z.string().min(1).describe("The scheduled skill"),
					cover: z
						.strictObject({
							userId: z.string().min(1),
							until: z.iso
								.datetime()
								.describe("When the cover ends, at most a year ahead"),
						})
						.nullable(),
				}),
			)
			.output(
				z.object({
					skillId: z.string(),
					failureRecipients: SkillScheduleRecipientsSchema,
				}),
			),

		removeSchedule: oc
			.route({
				mcp: { tool: "remove_skill_schedule", kind: "write" },
				method: "POST",
				path: "/skills/remove-schedule",
				tags: ["cognitive"],
				summary: "Remove a skill schedule",
				description:
					"Owner/admin only. Removes capabilities.schedule from the skill revision and deletes its timer. Does not cancel runs already dispatched. Repeating the call is safe.",
			})
			.input(SkillScheduleControlInputSchema)
			.output(z.object({ skillId: z.string(), removed: z.boolean() })),

		pauseSchedule: oc
			.route({
				mcp: { tool: "pause_skill_schedule", kind: "write" },
				method: "POST",
				path: "/skills/pause-schedule",
				tags: ["cognitive"],
				summary: "Pause a skill's schedule",
				description:
					"Turn off future scheduled runs of one skill (capabilities.schedule.enabled: false) and nothing else: cron, params, workflow and body stay as they are, so resume_skill_schedule restores the same cadence. Use for 'pause the schedule of skill <id>'. Idempotent: an already paused schedule records no revision. Does not cancel an in-flight run; a factory lane is paused with pause_factory.",
			})
			.input(SkillScheduleControlInputSchema)
			.output(SkillScheduleControlResultSchema),

		resumeSchedule: oc
			.route({
				mcp: { tool: "resume_skill_schedule", kind: "write" },
				method: "POST",
				path: "/skills/resume-schedule",
				tags: ["cognitive"],
				summary: "Resume a skill's schedule",
				description:
					"Turn a paused skill schedule back on (capabilities.schedule.enabled: true) with its existing cron and params; does not run it immediately. Idempotent. The skill must be active to fire.",
			})
			.input(SkillScheduleControlInputSchema)
			.output(SkillScheduleControlResultSchema),

		updateSchedule: oc
			.route({
				mcp: { tool: "update_skill_schedule", kind: "write" },
				method: "POST",
				path: "/skills/update-schedule",
				tags: ["cognitive"],
				summary: "Update a skill's schedule",
				description:
					"Change one skill's schedule policy (UTC cron, local runsAt slots, and/or enabled) in a single skill revision; Existing params, workflow and instructions stay as they are. Use for 'run skill <id> at a different time' or a combined retime-and-toggle. Idempotent: an unchanged policy records no revision. A plain on/off flip can also use pause_skill_schedule/resume_skill_schedule. For a skill with no schedule, giving cron adds one (add runsAt to keep a local time across clock changes; runsAt then decides the run times); only a signed-in owner or admin can do that. Provide tediId if the skill has no owning tedi. For an instructions-only skill, the tedi follows the written instructions in a tool-free run, and its answer is the result.",
			})
			.input(SkillScheduleUpdateInputSchema)
			.output(SkillScheduleUpdateResultSchema),
	};
}
