import { call } from "@orpc/server";
import type { Objective } from "@tedix/api-contract/contracts/tedi-objectives";
import type {
	WorkspaceTeamAccess,
	WorkspaceTeamChange,
	WorkspaceTeamRead,
	WorkspaceTeamResult,
} from "@tedix/api-contract/schemas/workspace-team";
import { WorkspaceTeamInputSchema } from "@tedix/api-contract/schemas/workspace-team";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { workspaceOnlyOpenableBy } from "@tedix/api-contract/utils/os-collaborator-graph";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import { loadOsWorkspacePermissionRows } from "@tedix/db/queries/os-collaborators/permission-graph";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	type BaseContext,
	CLIENT_ERROR_CODES,
	createError,
	ErrorCodes,
} from "../rpc/orpc";
import { workspaceSenderContext } from "./workspace-sender";
import { readTeamRecords } from "./workspace-team-records";

const PAGE = 50;

const refused = (message: string): WorkspaceTeamResult => ({
	status: "refused",
	message,
});

/**
 * Team, tedi and skill actions for the person who sent a workspace chat turn.
 * Called only by the dedicated WorkerEntrypoint. The store asserts who sent
 * the turn and holds every access change for that person's decision; their
 * membership and the workspace's privacy are read live here, and each action
 * runs the same procedure as the Team and Skills pages, which checks the
 * person's role and writes the audit record.
 */
export async function workspaceTeam(
	env: CloudflareEnv,
	input: unknown,
): Promise<WorkspaceTeamResult> {
	const parsed = WorkspaceTeamInputSchema.safeParse(input);
	if (!parsed.success) return refused("The team request is invalid.");
	const { request, ...sender } = parsed.data;
	const resolved = await workspaceSenderContext(
		env,
		sender,
		"workspace-team",
	).catch((error: unknown) => {
		console.warn({
			component: "workspace_team",
			exception: safeExceptionTopology(error),
		});
		return null;
	});
	if (!resolved)
		return refused(
			"This needs an active member of this workspace's organization. Nothing was changed.",
		);
	const { context, workspace } = resolved;
	const permissions = await loadOsWorkspacePermissionRows(context.db, {
		organizationId: sender.organizationId,
		workspaceId: workspace.id,
		collaborators: false,
	});
	if (
		!workspaceOnlyOpenableBy({
			userId: sender.userId,
			workspace,
			edges: permissions.edges,
			links: permissions.links,
		})
	)
		return refused(
			"Team, tedi and skill actions work only in the sender's own private workspace. Nothing was changed.",
		);
	try {
		const result =
			request.kind === "read"
				? await read(context, sender.organizationId, request.input)
				: request.kind === "change"
					? await change(context, sender, request.input)
					: await changeAccess(context, sender.organizationId, request.input);
		return { status: "ok", result };
	} catch (error) {
		// A refusal by the procedure happens before it writes. Anything else may
		// have applied in part, so the chat must report the result as unknown.
		const code = (error as { code?: unknown } | null)?.code;
		if (
			error instanceof Error &&
			typeof code === "string" &&
			CLIENT_ERROR_CODES.has(code)
		)
			return refused(error.message);
		throw error;
	}
}

const routers = {
	members: () =>
		import("../rpc/routers/members").then((m) => m.membersContractRouter),
	tedis: () =>
		import("../rpc/routers/tedis").then((m) => m.tedisContractRouter),
	schedules: () =>
		import("../rpc/routers/os-workspace-schedules").then(
			(m) => m.osWorkspaceScheduleProcedures,
		),
	apps: () => import("../rpc/routers/apps").then((m) => m.appsContractRouter),
	assignments: () =>
		import("../rpc/routers/tedi-app-assignments").then(
			(m) => m.tediAppAssignmentsContractRouter,
		),
	skills: () =>
		import("../rpc/routers/cognitive").then((m) => m.skillsContractRouter),
	goals: () =>
		import("../rpc/routers/tedi-objectives").then(
			(m) => m.tediObjectivesContractRouter,
		),
	feedback: () =>
		import("../rpc/routers/learning-feedback").then(
			(m) => m.learningFeedbackContractRouter,
		),
	memory: () =>
		import("../rpc/routers/tedi-memory").then(
			(m) => m.tediMemoryContractRouter,
		),
	email: () =>
		import("../rpc/routers/tedi-email").then((m) => m.tediEmailContractRouter),
	capabilities: () =>
		import("../rpc/routers/capabilities").then(
			(m) => m.capabilitiesContractRouter,
		),
	decisions: () =>
		import("../rpc/routers/decision-graph").then(
			(m) => m.decisionGraphContractRouter,
		),
};

const memberView = (member: {
	id: string;
	userId?: string | null;
	email: string;
	name?: string | null;
	role: string;
	kind?: string | null;
	status: string | null;
}) => ({
	id: member.id,
	userId: member.userId ?? null,
	email: member.email,
	name: member.name ?? null,
	role: member.role,
	kind: member.kind ?? null,
	status: member.status,
});

const tediView = (tedi: {
	id: string;
	name: string;
	slug: string;
	displayName?: string | null;
	status: string | null;
	scope?: string | null;
}) => ({
	id: tedi.id,
	name: tedi.displayName ?? tedi.name,
	slug: tedi.slug,
	status: tedi.status,
	scope: tedi.scope ?? null,
});

const skillView = (skill: {
	id: string;
	title: string;
	slug?: string | null;
	summary?: string | null;
	description?: string | null;
	tediId?: string | null;
	lifecycleState?: string | null;
	revision: number;
	folderPath?: string | null;
}) => ({
	id: skill.id,
	title: skill.title,
	slug: skill.slug ?? null,
	about: skill.summary ?? skill.description ?? null,
	tediId: skill.tediId ?? null,
	state: skill.lifecycleState ?? null,
	revision: skill.revision,
	folderPath: skill.folderPath ?? null,
});

const goalView = (goal: Objective) => ({
	id: goal.id,
	accountableOwnerType: goal.accountableOwnerType,
	accountableOwnerId: goal.accountableOwnerId,
	title: goal.title,
	description: goal.description ?? null,
	successCriteria: goal.successCriteria ?? null,
	status: goal.status,
	tediId: goal.tediId ?? null,
});

async function read(
	context: BaseContext,
	organizationId: string,
	input: WorkspaceTeamRead,
): Promise<unknown> {
	const rpc = { context };
	switch (input.what) {
		case "members": {
			const { data, pagination } = await call(
				(await routers.members()).listMembers,
				{
					organizationId,
					limit: PAGE,
					offset: input.offset ?? 0,
					...(input.search ? { search: input.search } : {}),
				},
				rpc,
			);
			return { members: data.map(memberView), total: pagination.total };
		}
		case "memberRemoval":
			return call(
				(await routers.members()).removalPreview,
				{ organizationId, memberId: input.memberId },
				rpc,
			);
		case "memberRemovals":
			return call(
				(await routers.members()).listRemovals,
				{
					organizationId,
					limit: PAGE,
					offset: input.offset ?? 0,
					search: input.search,
				},
				rpc,
			);
		case "memberHandover": {
			const record = await call(
				(await routers.members()).getRemoval,
				{ organizationId, removalId: input.removalId },
				rpc,
			);
			return {
				...record,
				checks: record.checks?.map((check) => ({
					...check,
					source: wrapUntrustedInput(check.source, "removal_check_source"),
				})),
			};
		}
		case "tedis": {
			const { data, pagination } = await call(
				(await routers.tedis()).list,
				{
					limit: PAGE,
					offset: input.offset ?? 0,
					...(input.search ? { search: input.search } : {}),
				},
				rpc,
			);
			return { tedis: data.map(tediView), total: pagination.total };
		}
		case "tedi": {
			const router = await routers.tedis();
			const [tedi, setup] = await Promise.all([
				call(router.get, { tediId: input.tediId }, rpc),
				call(router.getSetup, { tediId: input.tediId }, rpc),
			]);
			return {
				...tediView(tedi),
				personality: tedi.personality
					? wrapUntrustedInput(tedi.personality, "tedi_personality")
					: null,
				timezone: tedi.timezone ?? null,
				language: tedi.language ?? null,
				setup: setup.items,
			};
		}
		case "tediSchedules": {
			const { items, nextPage, warnings } = await call(
				(await routers.schedules()).listAll,
				{ page: input.page },
				rpc,
			);
			return {
				schedules: items
					.filter((item) => item.kind === "tedi")
					.map(({ edit: _, ...schedule }) => schedule),
				nextPage,
				warnings,
			};
		}
		case "apps": {
			const { data, pagination } = await call(
				(await routers.apps()).list,
				{
					limit: PAGE,
					offset: input.offset ?? 0,
					...(input.search ? { query: input.search } : {}),
				},
				rpc,
			);
			return {
				apps: data.map(({ id, name, slug }) => ({ id, name, slug })),
				total: pagination.total,
			};
		}
		case "assignments": {
			const { data } = await call(
				(await routers.assignments()).listByTedi,
				{ tediId: input.tediId },
				rpc,
			);
			return {
				assignments: data.map(({ appId, tediId, role }) => ({
					appId,
					tediId,
					role,
				})),
			};
		}
		case "skills": {
			const { entries, total } = await call(
				(await routers.skills()).listByOrg,
				{
					limit: PAGE,
					offset: input.offset ?? 0,
					...(input.search ? { query: input.search } : {}),
					...(input.tediId ? { tediId: input.tediId } : {}),
				},
				rpc,
			);
			return { skills: entries.map(skillView), total };
		}
		case "skill": {
			const { entry, usedBy } = await call(
				(await routers.skills()).get,
				{ id: input.skillId },
				rpc,
			);
			if (!entry) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
			return {
				...skillView(entry),
				content: wrapUntrustedInput(entry.content, "skill_content"),
				usedBy: usedBy ?? [],
			};
		}
		case "skillRun": {
			const run = await call(
				(await routers.skills()).runWorkflowStatus,
				{ runId: input.runId },
				rpc,
			);
			const summary = isRecord(run.result) ? run.result.summary : run.result;
			return {
				id: run.id,
				skillId: run.skillId,
				...(typeof summary === "string"
					? {
							answer: wrapUntrustedInput(
								summary.slice(0, 8_000),
								"skill_run_answer",
							),
						}
					: {}),
				tediId: run.tediId,
				status: run.status,
				error: run.error
					? wrapUntrustedInput(JSON.stringify(run.error), "skill_run_error")
					: null,
				startedAt: run.startedAt,
				completedAt: run.completedAt,
			};
		}
		case "skillSchedules": {
			const { schedules, total } = await call(
				(await routers.skills()).listWorkflowSchedules,
				{
					limit: PAGE,
					...(input.tediId ? { tediId: input.tediId } : {}),
					...(input.skillId ? { skillId: input.skillId } : {}),
				},
				rpc,
			);
			return { schedules, total };
		}
		case "goals": {
			const { data } = await call(
				(await routers.goals()).list,
				{
					limit: PAGE,
					offset: input.offset ?? 0,
					...(input.tediId ? { tediId: input.tediId } : {}),
				},
				rpc,
			);
			return { goals: data.map(goalView) };
		}
		case "feedback": {
			const { events } = await call(
				(await routers.feedback()).listInteractions,
				{ limit: PAGE, ...(input.tediId ? { tediId: input.tediId } : {}) },
				rpc,
			);
			return {
				feedback: events.map((event) => ({
					id: event.id,
					verdict: event.eventKind,
					scope: event.scopeKind,
					targetType: event.targetType,
					targetId: event.targetId,
					occurredAt: event.occurredAt,
					note:
						typeof event.metadata?.note === "string"
							? wrapUntrustedInput(event.metadata.note, "feedback_note")
							: null,
				})),
			};
		}
		case "tediMemory": {
			const memory = await call(
				(await routers.memory()).readCore,
				{ tediId: input.tediId },
				rpc,
			);
			return {
				version: memory.version,
				usedChars: memory.usedChars,
				limitChars: memory.limitChars,
				sections: wrapUntrustedInput(
					JSON.stringify(memory.sections),
					"tedi_memory",
				),
			};
		}
		case "tediEmail": {
			const { addresses } = await call(
				(await routers.email()).listAddresses,
				{ tediId: input.tediId },
				rpc,
			);
			return {
				addresses: addresses.map(({ address, kind, status }) => ({
					address,
					kind,
					status,
				})),
			};
		}
		case "capabilities": {
			const { data } = await call(
				(await routers.capabilities()).list,
				{ limit: PAGE, offset: input.offset ?? 0 },
				rpc,
			);
			return {
				capabilities: data.map(({ id, name, description, status }) => ({
					id,
					name,
					description,
					status,
				})),
			};
		}
		case "decisions": {
			const { decisions } = await call(
				(await routers.decisions()).listAgentDecisions,
				{ limit: PAGE },
				rpc,
			);
			return {
				decisions: wrapUntrustedInput(
					JSON.stringify(decisions),
					"agent_decisions",
				),
			};
		}
		default:
			return readTeamRecords(context, organizationId, input);
	}
}

async function change(
	context: BaseContext,
	{ organizationId, turnId }: { organizationId: string; turnId: string },
	input: WorkspaceTeamChange,
): Promise<unknown> {
	const rpc = { context };
	switch (input.action) {
		case "recordRemovalCheck": {
			const check = await call(
				(await routers.members()).recordRemovalCheck,
				{ organizationId, removalId: input.removalId, result: input.result },
				rpc,
			);
			return {
				...check,
				source: wrapUntrustedInput(check.source, "removal_check_source"),
			};
		}
		case "createTediSchedule": {
			const { action: _, ...schedule } = input;
			return call((await routers.schedules()).createTedi, schedule, rpc);
		}
		case "renewTediSchedule":
			return call(
				(await routers.schedules()).updateTedi,
				{ tediId: input.tediId, id: input.id, keepGoing: true },
				rpc,
			);
		case "controlTediSchedule":
			return call(
				(await routers.schedules()).controlTedi,
				{ tediId: input.tediId, id: input.id, action: input.operation },
				rpc,
			);
		case "updateTediSchedule": {
			const { action: _, ...schedule } = input;
			return call((await routers.schedules()).updateTedi, schedule, rpc);
		}
		case "cancelTediSchedule":
			return call(
				(await routers.schedules()).cancelTedi,
				{ tediId: input.tediId, id: input.id },
				rpc,
			);
		case "updateTedi": {
			const { action: _, ...fields } = input;
			return tediView(await call((await routers.tedis()).update, fields, rpc));
		}
		case "editTediMemory": {
			const { action: _, ...edit } = input;
			const saved = await call((await routers.memory()).editCore, edit, rpc);
			return { status: saved.status, reason: saved.reason ?? null };
		}
		case "proposeSkill": {
			// A draft until a person turns it on from the Skills page.
			const { entry } = await call(
				(await routers.skills()).record,
				{
					title: input.title,
					description: input.description,
					content: input.content,
					...(input.tediId ? { tediId: input.tediId } : {}),
					lifecycleState: "draft",
					validate: "error",
				},
				rpc,
			);
			return skillView(entry);
		}
		case "archiveSkill":
		case "restoreSkill": {
			await requireNamedSkill(context, input.skillId, input.skillTitle);
			const skills = await routers.skills();
			const { entry } = await call(
				input.action === "archiveSkill" ? skills.archive : skills.restore,
				{ id: input.skillId },
				rpc,
			);
			return skillView(entry);
		}
		case "moveSkill": {
			await requireNamedSkill(context, input.skillId, input.skillTitle);
			const { entry } = await call(
				(await routers.skills()).move,
				{ id: input.skillId, folderPath: input.folderPath },
				rpc,
			);
			return skillView(entry);
		}
		case "pauseSkillSchedule":
		case "resumeSkillSchedule": {
			await requireNamedSkill(context, input.skillId, input.skillTitle);
			const skills = await routers.skills();
			return call(
				input.action === "pauseSkillSchedule"
					? skills.pauseSchedule
					: skills.resumeSchedule,
				{ id: input.skillId },
				rpc,
			);
		}
		case "runSkill": {
			await requireNamedSkill(context, input.skillId, input.skillTitle);
			const run = await call(
				(await routers.skills()).runWorkflow,
				{
					skillId: input.skillId,
					tediId: input.tediId,
					params: input.params,
					// A skill that deletes or overwrites is started on its own page.
					confirmDestructive: false,
					// One run per skill and turn, also when the agent asks again.
					idempotencyKey: `chat:${turnId}:${input.skillId}`.slice(0, 128),
				},
				rpc,
			);
			return { runId: run.runId, status: run.status };
		}
		case "cancelSkillRun": {
			const { runId, status, cancellation } = await call(
				(await routers.skills()).runWorkflowCancel,
				{ runId: input.runId, confirmDestructive: true, reason: input.reason },
				rpc,
			);
			// "stopping" is recorded but not confirmed; read the run again.
			return { runId, status, stopping: cancellation !== undefined };
		}
		case "createGoal": {
			const { action: _, ...goal } = input;
			return goalView(
				await call(
					(await routers.goals()).create,
					{ ...goal, orgId: organizationId },
					rpc,
				),
			);
		}
		case "updateGoal": {
			const { action: _, goalId, ...goal } = input;
			return goalView(
				await call(
					(await routers.goals()).update,
					{ id: goalId, ...goal },
					rpc,
				),
			);
		}
		case "giveFeedback": {
			const { event, duplicate } = await call(
				(await routers.feedback()).recordInteraction,
				{
					clientEventId: `chat:${turnId}:${input.targetId}`.slice(0, 128),
					eventKind: input.verdict,
					scope: { kind: "personal" },
					...(input.tediId ? { tediId: input.tediId } : {}),
					surface: "workspace_chat",
					targetType: input.targetType,
					targetId: input.targetId,
					metadata: { note: input.note },
				},
				rpc,
			);
			return { id: event.id, alreadySaved: duplicate };
		}
	}
}

/** The card named this target; refuse when the ID belongs to another one. */
function requireNamed(kind: string, shown: string, names: unknown[]) {
	const wanted = shown.trim().toLowerCase();
	if (
		!names.some(
			(name) =>
				typeof name === "string" && name.trim().toLowerCase() === wanted,
		)
	)
		throw createError(
			ErrorCodes.CONFLICT,
			`Nothing was changed: this ID is not the ${kind} named "${shown}". Look it up again.`,
		);
}

async function requireNamedSkill(
	context: BaseContext,
	id: string,
	shown: string,
) {
	const { entry } = await call(
		(await routers.skills()).get,
		{ id },
		{ context },
	);
	requireNamed("skill", shown, [entry?.title, entry?.slug]);
}

async function changeAccess(
	context: BaseContext,
	organizationId: string,
	input: WorkspaceTeamAccess,
): Promise<unknown> {
	const rpc = { context };
	const namedMember = async (memberId: string, email: string) => {
		const { data } = await call(
			(await routers.members()).getMember,
			{ organizationId, memberId },
			rpc,
		);
		requireNamed("member", email, [data.email]);
	};
	const namedTedi = async (tediId: string, shown: string) => {
		const tedi = await call((await routers.tedis()).get, { tediId }, rpc);
		requireNamed("tedi", shown, [tedi.displayName, tedi.name, tedi.slug]);
	};
	const namedApp = async (appId: string, shown: string) => {
		const app = await call((await routers.apps()).get, { appId }, rpc);
		requireNamed("app", shown, [app.name, app.slug]);
	};
	const namedSkill = (id: string, shown: string) =>
		requireNamedSkill(context, id, shown);
	/** A mailbox by the address on the card, among this tedi's own. */
	const tediAddress = async (tediId: string, shown: string) => {
		const { addresses } = await call(
			(await routers.email()).listAddresses,
			{ tediId, status: "all" },
			rpc,
		);
		const found = addresses.find(
			({ address }) => address.toLowerCase() === shown.toLowerCase(),
		);
		if (!found)
			throw createError(
				ErrorCodes.NOT_FOUND,
				`Nothing was changed: this tedi has no address ${shown}.`,
			);
		return found.id;
	};
	switch (input.action) {
		case "inviteMember": {
			const { data, inviteUrl } = await call(
				(await routers.members()).inviteMember,
				{ organizationId, email: input.email, role: input.role },
				rpc,
			);
			return { ...memberView(data), inviteUrl: inviteUrl ?? null };
		}
		case "changeMemberRole": {
			await namedMember(input.memberId, input.memberEmail);
			const { data } = await call(
				(await routers.members()).updateMemberRole,
				{ organizationId, memberId: input.memberId, role: input.role },
				rpc,
			);
			return memberView(data);
		}
		case "pauseRemovalSchedule": {
			await namedMember(input.memberId, input.memberEmail);
			return call(
				(await routers.members()).changeRemovalSchedule,
				{
					organizationId,
					memberId: input.memberId,
					change: {
						action: "pause",
						schedule: input.schedule,
					},
				},
				rpc,
			);
		}
		case "removeMember": {
			await namedMember(input.memberId, input.memberEmail);
			if (input.transfer) {
				await namedMember(
					input.transfer.newOwnerMemberId,
					input.transfer.newOwnerEmail,
				);
			}
			return call(
				(await routers.members()).removeMember,
				{
					organizationId,
					memberId: input.memberId,
					newOwnerMemberId: input.transfer?.newOwnerMemberId,
					reviewedInventory:
						input.uncheckedScheduleReview?.reviewedInventory ??
						input.transfer?.reviewedInventory,
					acceptUncheckedScheduleHosts: Boolean(input.uncheckedScheduleReview),
				},
				rpc,
			);
		}
		case "createTedi": {
			const { action: _, ...tedi } = input;
			return tediView(await call((await routers.tedis()).create, tedi, rpc));
		}
		case "assignApp": {
			await Promise.all([
				namedTedi(input.tediId, input.tediName),
				namedApp(input.appId, input.appName),
			]);
			const { appId, tediId, role } = await call(
				(await routers.assignments()).create,
				{ appId: input.appId, tediId: input.tediId, role: input.role },
				rpc,
			);
			return { appId, tediId, role };
		}
		case "unassignApp": {
			await Promise.all([
				namedTedi(input.tediId, input.tediName),
				namedApp(input.appId, input.appName),
			]);
			return call(
				(await routers.assignments()).delete,
				{ assignmentId: `fga:${input.tediId}:${input.appId}` },
				rpc,
			);
		}
		case "changeAppRole": {
			await Promise.all([
				namedTedi(input.tediId, input.tediName),
				namedApp(input.appId, input.appName),
			]);
			const { appId, tediId, role, aihClientSync } = await call(
				(await routers.assignments()).updateRole,
				{
					assignmentId: `fga:${input.tediId}:${input.appId}`,
					role: input.role,
				},
				rpc,
			);
			return { appId, tediId, role, appAccessUpdate: aihClientSync };
		}
		case "addTediEmail": {
			await namedTedi(input.tediId, input.tediName);
			const { address } = await call(
				(await routers.email()).createAddress,
				{
					tediId: input.tediId,
					address: input.address,
					kind: input.address.includes("+") ? "plus" : "primary",
				},
				rpc,
			);
			return { address: address.address, status: address.status };
		}
		case "setTediEmailStatus": {
			await namedTedi(input.tediId, input.tediName);
			const { address } = await call(
				(await routers.email()).updateAddress,
				{
					tediId: input.tediId,
					addressId: await tediAddress(input.tediId, input.address),
					status: input.status,
				},
				rpc,
			);
			return { address: address.address, status: address.status };
		}
		case "removeTediEmail": {
			await namedTedi(input.tediId, input.tediName);
			const { deleted, address } = await call(
				(await routers.email()).deleteAddress,
				{
					tediId: input.tediId,
					addressId: await tediAddress(input.tediId, input.address),
				},
				rpc,
			);
			return { deleted, address };
		}
		case "setSkillSchedule": {
			await namedSkill(input.skillId, input.skillTitle);
			if (input.tedi) await namedTedi(input.tedi.id, input.tedi.name);
			return call(
				(await routers.skills()).updateSchedule,
				{
					id: input.skillId,
					cron: input.cron,
					enabled: true,
					...(input.tedi ? { tediId: input.tedi.id } : {}),
					...(input.runsAt ? { runsAt: input.runsAt } : {}),
				},
				rpc,
			);
		}
		case "removeSkillSchedule": {
			await namedSkill(input.skillId, input.skillTitle);
			return call(
				(await routers.skills()).removeSchedule,
				{ id: input.skillId },
				rpc,
			);
		}
		case "editSkill": {
			await namedSkill(input.skillId, input.skillTitle);
			const { entry } = await call(
				(await routers.skills()).improve,
				{
					id: input.skillId,
					...(input.title ? { title: input.title } : {}),
					...(input.content ? { content: input.content } : {}),
					revisionReasoning: input.reason,
				},
				rpc,
			);
			return skillView(entry);
		}
		case "moveSkillToTedi": {
			await Promise.all([
				namedSkill(input.skillId, input.skillTitle),
				namedTedi(input.tediId, input.tediName),
			]);
			const moved = await call(
				(await routers.skills()).moveToTedi,
				{ skillId: input.skillId, targetTediId: input.tediId, dryRun: false },
				rpc,
			);
			return { status: moved.status, blockers: moved.blockers };
		}
		case "restoreSkillVersion": {
			await namedSkill(input.skillId, input.skillTitle);
			const { entry } = await call(
				(await routers.skills()).restoreSavedVersion,
				{
					id: input.skillId,
					revision: input.revision,
					expectedRevision: input.expectedRevision,
				},
				rpc,
			);
			return skillView(entry);
		}
	}
}
