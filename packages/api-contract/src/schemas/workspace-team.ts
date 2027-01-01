import * as z from "zod";
import {
	RemovalCheckInputSchema,
	RemovalScheduleRefSchema,
} from "./member-removal";
import { MemberRoleSchema } from "./organization";
import {
	CancelOsTediScheduleInputSchema,
	ControlOsTediScheduleInputSchema,
	CreateOsTediScheduleInputSchema,
	OsScheduleListInputSchema,
	UpdateOsTediScheduleInputSchema,
	WorkspaceSkillRunsAtSchema,
} from "./os-workspace-schedules";

/**
 * The Team, tedi and skill actions a workspace chat offers its sender. Each
 * one is listed here with only the fields a chat may set: a tedi's tool
 * policy, model, budgets, channels and secrets stay on its Settings page.
 */
const id = z.string().trim().min(1).max(200);
const search = z.string().trim().min(1).max(120).optional();
const offset = z.number().int().min(0).max(10_000).optional();
const name = z.string().trim().min(1).max(200);
const appRole = z.enum(["operator", "observer"]);
const what = <T extends string>(value: T) => z.literal(value);

/** Past records: mail, skill runs, decisions with reasons and suggestions. */
const WorkspaceTeamRecordReadSchema = z.discriminatedUnion("what", [
	z.strictObject({
		what: what("tediInbox"),
		tediId: id,
		search,
		unread: z.boolean().optional(),
		status: z.enum(["open", "archived", "spam", "all"]).optional(),
		cursor: z.string().max(500).optional(),
	}),
	z.strictObject({ what: what("tediEmailThread"), tediId: id, threadId: id }),
	z.strictObject({
		what: what("skillRuns"),
		tediId: id.optional(),
		skillId: id.optional(),
		offset,
	}),
	z.strictObject({ what: what("skillRunTimeline"), runId: id }),
	z.strictObject({
		what: what("skillRevisions"),
		skillId: id,
		tediId: id.optional(),
	}),
	z.strictObject({ what: what("skillRevision"), runId: id }),
	z.strictObject({
		what: what("savedSkillVersion"),
		skillId: id,
		revision: z.number().int().positive(),
	}),
	z.strictObject({
		what: what("skillRevisionChanges"),
		baselineRunId: id,
		candidateRunId: id,
	}),
	z.strictObject({
		what: what("reasons"),
		tediId: id.optional(),
		search,
		offset,
	}),
	z.strictObject({ what: what("reason"), reasonId: id }),
	z.strictObject({ what: what("decisionHistory"), cardId: id }),
	z.strictObject({ what: what("suggestions"), tediId: id.optional() }),
	z.strictObject({ what: what("membershipCheck") }),
]);
export type WorkspaceTeamRecordRead = z.infer<
	typeof WorkspaceTeamRecordReadSchema
>;

export const WorkspaceTeamReadSchema = z.discriminatedUnion("what", [
	...WorkspaceTeamRecordReadSchema.options,
	z.strictObject({ what: what("members"), search, offset }),
	z.strictObject({ what: what("memberRemoval"), memberId: id }),
	z.strictObject({ what: what("memberRemovals"), search, offset }),
	z.strictObject({ what: what("memberHandover"), removalId: id }),
	z.strictObject({ what: what("tedis"), search, offset }),
	z.strictObject({ what: what("tedi"), tediId: id }),
	OsScheduleListInputSchema.extend({ what: what("tediSchedules") }),
	z.strictObject({ what: what("apps"), search, offset }),
	z.strictObject({ what: what("assignments"), tediId: id }),
	z.strictObject({
		what: what("skills"),
		search,
		offset,
		tediId: id.optional(),
	}),
	z.strictObject({ what: what("skill"), skillId: id }),
	z.strictObject({ what: what("skillRun"), runId: id }),
	z.strictObject({
		what: what("skillSchedules"),
		tediId: id.optional(),
		skillId: id.optional(),
	}),
	z.strictObject({ what: what("goals"), tediId: id.optional(), offset }),
	z.strictObject({ what: what("feedback"), tediId: id.optional() }),
	z.strictObject({ what: what("tediMemory"), tediId: id }),
	z.strictObject({ what: what("tediEmail"), tediId: id }),
	z.strictObject({ what: what("capabilities"), offset }),
	z.strictObject({ what: what("decisions") }),
]);
export type WorkspaceTeamRead = z.infer<typeof WorkspaceTeamReadSchema>;

const action = what;
/** The card shows the title, and the API refuses one that is not the skill's own. */
const namedSkill = { skillId: id, skillTitle: name };
const goalText = {
	description: z.string().max(5_000).optional(),
	successCriteria: z.string().max(5_000).optional(),
};

export const WorkspaceTeamChangeSchema = z.discriminatedUnion("action", [
	z.strictObject({
		action: action("recordRemovalCheck"),
		removalId: z.string().min(1).max(128),
		result: RemovalCheckInputSchema.describe(
			"Record the observed outcome and cite the source. Leave unverified results unchecked.",
		),
	}),
	CreateOsTediScheduleInputSchema.extend({
		action: action("createTediSchedule"),
	}),
	UpdateOsTediScheduleInputSchema.pick({ tediId: true, id: true }).extend({
		action: action("renewTediSchedule"),
	}),
	CancelOsTediScheduleInputSchema.extend({
		action: action("controlTediSchedule"),
		operation: ControlOsTediScheduleInputSchema.shape.action,
	}),
	UpdateOsTediScheduleInputSchema.omit({ keepGoing: true }).extend({
		action: action("updateTediSchedule"),
	}),
	CancelOsTediScheduleInputSchema.extend({
		action: action("cancelTediSchedule"),
	}),
	z.strictObject({
		action: action("updateTedi"),
		tediId: id,
		displayName: z.string().trim().min(1).max(100).optional(),
		personality: z.string().max(5_000).optional(),
		timezone: z.string().max(50).optional(),
		language: z.string().max(10).optional(),
		status: z.enum(["active", "paused"]).optional(),
	}),
	z.strictObject({
		action: action("editTediMemory"),
		tediId: id,
		section: z.enum(["people", "project", "lessons", "open_threads"]),
		mode: z.enum(["replace", "append"]),
		text: z.string().max(5_000),
	}),
	z.strictObject({
		action: action("proposeSkill"),
		title: z.string().trim().min(1).max(200),
		description: z.string().trim().min(1).max(1_000),
		content: z.string().trim().min(1).max(50_000),
		tediId: id.optional(),
	}),
	z.strictObject({ action: action("archiveSkill"), ...namedSkill }),
	z.strictObject({ action: action("restoreSkill"), ...namedSkill }),
	z.strictObject({
		action: action("moveSkill"),
		...namedSkill,
		folderPath: z.string().max(255).nullable(),
	}),
	z.strictObject({ action: action("pauseSkillSchedule"), ...namedSkill }),
	z.strictObject({ action: action("resumeSkillSchedule"), ...namedSkill }),
	z.strictObject({
		action: action("runSkill"),
		...namedSkill,
		tediId: id,
		params: z.record(z.string(), z.json()).optional(),
	}),
	z.strictObject({
		action: action("cancelSkillRun"),
		runId: id,
		reason: z.string().trim().min(1).max(300),
	}),
	z.strictObject({
		action: action("createGoal"),
		title: z.string().trim().min(1).max(500),
		tediId: id.optional(),
		...goalText,
	}),
	z.strictObject({
		action: action("updateGoal"),
		goalId: id,
		accountableOwnerType: z.enum(["user", "tedi"]).optional(),
		accountableOwnerId: id.optional(),
		title: z.string().trim().min(1).max(500).optional(),
		status: z.enum(["active", "paused", "completed", "failed"]).optional(),
		...goalText,
	}),
	z.strictObject({
		action: action("giveFeedback"),
		verdict: z.enum(["accepted", "edited", "rejected"]),
		targetType: z.enum(["tedi", "skill", "skill_run", "work_item"]),
		targetId: id,
		tediId: id.optional(),
		note: z.string().trim().min(1).max(1_000),
	}),
]);
export type WorkspaceTeamChange = z.infer<typeof WorkspaceTeamChangeSchema>;

/**
 * Who and what may act in the organization, and when. A person decides each one, so a
 * target always carries the name shown on the card; the API refuses the call
 * when that name is not the target's own.
 */
export const WorkspaceTeamAccessSchema = z.discriminatedUnion("action", [
	z.strictObject({
		action: action("inviteMember"),
		email: z.email(),
		role: MemberRoleSchema,
	}),
	z.strictObject({
		action: action("changeMemberRole"),
		memberId: id,
		memberEmail: z.email(),
		role: MemberRoleSchema,
	}),
	z.strictObject({
		action: action("pauseRemovalSchedule"),
		memberId: id,
		memberEmail: z.email(),
		schedule: RemovalScheduleRefSchema,
		scheduleTitle: name,
	}),
	z.strictObject({
		action: action("removeMember"),
		memberId: id,
		memberEmail: z.email(),
		transfer: z
			.strictObject({
				newOwnerMemberId: id,
				newOwnerEmail: z.email(),
				reviewedInventory: z.string().min(1).max(128),
			})
			.optional(),
		uncheckedScheduleReview: z
			.strictObject({
				reviewedInventory: z.string().min(1).max(128),
			})
			.describe(
				"Include only if the admin explicitly accepts removal with the unchecked tedi hosts from this inventory.",
			)
			.optional(),
	}),
	z.strictObject({
		action: action("createTedi"),
		name: z.string().trim().min(1).max(100),
		personality: z.string().max(1_500).optional(),
		scope: z.enum(["personal", "organization"]),
	}),
	z.strictObject({
		action: action("assignApp"),
		tediId: id,
		tediName: name,
		appId: id,
		appName: name,
		role: appRole,
	}),
	z.strictObject({
		action: action("unassignApp"),
		tediId: id,
		tediName: name,
		appId: id,
		appName: name,
	}),
	z.strictObject({
		action: action("changeAppRole"),
		tediId: id,
		tediName: name,
		appId: id,
		appName: name,
		role: appRole,
	}),
	z.strictObject({
		action: action("addTediEmail"),
		tediId: id,
		tediName: name,
		address: z.email(),
	}),
	z.strictObject({
		action: action("setTediEmailStatus"),
		tediId: id,
		tediName: name,
		address: z.email(),
		status: z.enum(["active", "paused"]),
	}),
	z.strictObject({
		action: action("removeTediEmail"),
		tediId: id,
		tediName: name,
		address: z.email(),
	}),
	z.strictObject({
		action: action("setSkillSchedule"),
		skillId: id,
		skillTitle: name,
		tedi: z.strictObject({ id, name }).optional(),
		/** Five fields, UTC. */
		cron: z.string().trim().min(1).max(200),
		runsAt: WorkspaceSkillRunsAtSchema.optional(),
	}),
	z.strictObject({
		action: action("removeSkillSchedule"),
		skillId: id,
		skillTitle: name,
	}),
	z.strictObject({
		action: action("editSkill"),
		skillId: id,
		skillTitle: name,
		title: z.string().trim().min(1).max(200).optional(),
		content: z.string().trim().min(1).max(1_500).optional(),
		reason: z.string().trim().min(1).max(300),
	}),
	z.strictObject({
		action: action("moveSkillToTedi"),
		skillId: id,
		skillTitle: name,
		tediId: id,
		tediName: name,
	}),
	z.strictObject({
		action: action("restoreSkillVersion"),
		skillId: id,
		skillTitle: name,
		revision: z.number().int().positive(),
		expectedRevision: z.number().int().positive(),
	}),
]);
export type WorkspaceTeamAccess = z.infer<typeof WorkspaceTeamAccessSchema>;

export const WorkspaceTeamInputSchema = z.object({
	organizationId: z.string().min(1),
	workspaceId: z.string().min(1),
	/** The signed-in person who sent the turn. */
	userId: z.string().min(1),
	turnId: z.string().min(1),
	request: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("read"), input: WorkspaceTeamReadSchema }),
		z.object({ kind: z.literal("change"), input: WorkspaceTeamChangeSchema }),
		z.object({ kind: z.literal("access"), input: WorkspaceTeamAccessSchema }),
	]),
});
export type WorkspaceTeamInput = z.infer<typeof WorkspaceTeamInputSchema>;

export type WorkspaceTeamResult =
	| { status: "ok"; result: unknown }
	/** Nothing changed; the message says why. */
	| { status: "refused"; message: string };
