import {
	WorkspaceTeamAccessSchema,
	WorkspaceTeamChangeSchema,
	type WorkspaceTeamInput,
	WorkspaceTeamReadSchema,
	type WorkspaceTeamResult,
} from "@tedix/api-contract/schemas/workspace-team";
import { CallNotApplied, parseInput } from "./call-failure";
import type { WorkspaceScope } from "./env";

export const TEAM_UNAVAILABLE =
	"Team, tedi and skill actions need a message a signed-in person sent directly in their own private workspace. In a shared workspace, open the Team or Skills page, or ask in a private chat.";

export interface TeamService {
	workspaceTeam(input: WorkspaceTeamInput): Promise<WorkspaceTeamResult>;
}

/**
 * Team, tedi and skill actions as the person who sent the turn. The API reads
 * their membership, role and the workspace's privacy again on every call.
 */
export function workspaceTeam(deps: {
	scope: WorkspaceScope;
	userId: string;
	turnId: string;
	onlyOpenableBySender: () => Promise<boolean>;
	api: TeamService;
}) {
	async function run(request: WorkspaceTeamInput["request"]): Promise<unknown> {
		if (!(await deps.onlyOpenableBySender()))
			throw new CallNotApplied(TEAM_UNAVAILABLE);
		const result = await deps.api.workspaceTeam({
			organizationId: deps.scope.organizationId,
			workspaceId: deps.scope.workspaceId,
			userId: deps.userId,
			turnId: deps.turnId,
			request,
		});
		if (result.status === "refused") throw new CallNotApplied(result.message);
		return result.result;
	}
	return {
		read: async (input: unknown) =>
			run({ kind: "read", input: parseInput(WorkspaceTeamReadSchema, input) }),
		change: async (input: unknown) =>
			run({
				kind: "change",
				input: parseInput(WorkspaceTeamChangeSchema, input),
			}),
		changeAccess: async (input: unknown) =>
			run({
				kind: "access",
				input: parseInput(WorkspaceTeamAccessSchema, input),
			}),
	};
}

const ACTION_LABELS: Record<string, string> = {
	recordRemovalCheck: "Recording a removal follow-up check",
	updateTedi: "Changing a tedi's setup",
	createTediSchedule: "Scheduling a repeating job for a tedi",
	renewTediSchedule: "Keeping a tedi's repeating job going",
	controlTediSchedule: "Pausing, resuming or running a tedi's repeating job",
	updateTediSchedule: "Editing a tedi's repeating job",
	cancelTediSchedule: "Deleting a tedi's repeating job",
	editTediMemory: "Changing a tedi's memory",
	proposeSkill: "Saving a skill draft",
	archiveSkill: "Archiving a skill",
	restoreSkill: "Restoring a skill",
	moveSkill: "Moving a skill",
	pauseSkillSchedule: "Pausing a skill's schedule",
	resumeSkillSchedule: "Resuming a skill's schedule",
	runSkill: "Running a skill",
	cancelSkillRun: "Stopping a skill run",
	createGoal: "Creating a goal",
	updateGoal: "Changing a goal",
	giveFeedback: "Saving your feedback",
	inviteMember: "Inviting a person to the organization",
	changeMemberRole: "Changing a person's role",
	pauseRemovalSchedule: "Pausing a repeating task before removal",
	removeMember: "Removing a person from the organization",
	createTedi: "Creating a tedi",
	assignApp: "Giving a tedi access to an app",
	unassignApp: "Removing a tedi's access to an app",
	changeAppRole: "Changing a tedi's role in an app",
	addTediEmail: "Giving a tedi an email address",
	setTediEmailStatus: "Pausing or resuming a tedi's email address",
	removeTediEmail: "Removing a tedi's email address",
	setSkillSchedule: "Setting when a skill runs",
	removeSkillSchedule: "Removing a skill's schedule",
	editSkill: "Changing a skill",
	restoreSkillVersion: "Restoring an earlier skill version",
	moveSkillToTedi: "Moving a skill to another tedi",
};

/** Who and what a change a person decides is about, so the card can be judged by its title. */
function accessLabel(input: unknown): string | undefined {
	const call = input as Record<string, unknown>;
	const named = (key: string) => String(call[key] ?? "").slice(0, 80);
	const tedi = named("tediName");
	const app = named("appName");
	const skill = named("skillTitle");
	const transfer = call.transfer as { newOwnerEmail?: string } | undefined;
	const scheduleNote = call.uncheckedScheduleReview
		? " without checking all repeating tasks"
		: "";
	const labels: Record<string, [needs: string[], label: string]> = {
		inviteMember: [
			["email", "role"],
			`Inviting ${named("email")} to the organization as ${named("role")}`,
		],
		changeMemberRole: [
			["memberEmail", "role"],
			`Changing ${named("memberEmail")}'s role to ${named("role")}`,
		],
		pauseRemovalSchedule: [
			["memberEmail", "scheduleTitle"],
			`Pausing ${named("scheduleTitle")} before removing ${named("memberEmail")}`,
		],
		removeMember: [
			["memberEmail"],
			typeof transfer?.newOwnerEmail === "string" && transfer.newOwnerEmail
				? `Removing ${named("memberEmail")} and handing their things to ${transfer.newOwnerEmail.slice(0, 80)}${scheduleNote}`
				: `Removing ${named("memberEmail")} from the organization${scheduleNote}`,
		],
		createTedi: [["name"], `Creating the tedi ${named("name")}`],
		assignApp: [
			["tediName", "appName", "role"],
			`Giving ${tedi} access to ${app} as ${named("role")}`,
		],
		unassignApp: [
			["tediName", "appName"],
			`Removing ${tedi}'s access to ${app}`,
		],
		changeAppRole: [
			["tediName", "appName", "role"],
			`Changing ${tedi}'s role in ${app} to ${named("role")}`,
		],
		addTediEmail: [
			["tediName", "address"],
			`Giving ${tedi} the email address ${named("address")}`,
		],
		setTediEmailStatus: [
			["tediName", "address", "status"],
			`${call.status === "paused" ? "Pausing" : "Resuming"} ${tedi}'s email address ${named("address")}`,
		],
		removeTediEmail: [
			["tediName", "address"],
			`Removing ${tedi}'s email address ${named("address")}`,
		],
		archiveSkill: [["skillTitle"], `Archiving the skill ${skill}`],
		restoreSkill: [["skillTitle"], `Restoring the skill ${skill}`],
		moveSkill: [["skillTitle"], `Moving the skill ${skill}`],
		runSkill: [["skillTitle"], `Running the skill ${skill}`],
		pauseSkillSchedule: [["skillTitle"], `Pausing the schedule of ${skill}`],
		resumeSkillSchedule: [["skillTitle"], `Resuming the schedule of ${skill}`],
		setSkillSchedule: [["skillTitle"], `Setting when ${skill} runs`],
		removeSkillSchedule: [["skillTitle"], `Removing the schedule of ${skill}`],
		editSkill: [["skillTitle"], `Changing the skill ${skill}`],
		restoreSkillVersion: [
			["skillTitle", "revision"],
			`Restoring version ${named("revision")} of the skill ${skill}`,
		],
		moveSkillToTedi: [
			["skillTitle", "tediName"],
			`Moving the skill ${skill} to ${tedi}`,
		],
	};
	const action = String(call.action);
	const entry = Object.hasOwn(labels, action) ? labels[action] : undefined;
	return entry?.[0].every((key) => named(key)) ? entry[1] : undefined;
}

export function teamActionLabel(input: unknown): string | undefined {
	const action = (input as { action?: unknown } | null | undefined)?.action;
	return typeof action === "string" && Object.hasOwn(ACTION_LABELS, action)
		? (accessLabel(input) ?? ACTION_LABELS[action])
		: undefined;
}
