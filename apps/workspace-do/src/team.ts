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
	updateTedi: "Changing a tedi's setup",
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

export function teamActionLabel(input: unknown): string | undefined {
	const action = (input as { action?: unknown } | null | undefined)?.action;
	return typeof action === "string" && Object.hasOwn(ACTION_LABELS, action)
		? ACTION_LABELS[action]
		: undefined;
}
