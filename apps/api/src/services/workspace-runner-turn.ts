import { ORPCError } from "@orpc/server";
import {
	MACHINE_CHAT_TURN_TOOL,
	parseMachineToolInput,
} from "@tedix/api-contract/schemas/machines";
import {
	RUNNER_CHAT_TURN_BUSY,
	RunnerChatTurnInputSchema,
	type RunnerChatTurnResult,
} from "@tedix/api-contract/schemas/runner-chat-turn";
import { coreDb } from "@tedix/db/core-store/scope";
import { listMachineOwners } from "@tedix/db/queries/machines";
import { getMemberByUserId } from "@tedix/db/queries/organization-members";
import { readWorkspaceSessionRole } from "@tedix/db/queries/os-workspace-access";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { getTedixCreditsOff } from "@tedix/db/queries/runner-policy";
import { pushMachineToolCalls } from "./machine-connections";
import { listOrganizationMachines } from "./machine-tool-calls";
import {
	createQueuedMachineCall,
	readQueuedMachineCall,
} from "./organization-machine";

const refused = (message: string): RunnerChatTurnResult => ({
	status: "refused",
	message,
});

export const NO_RUNNER_FOR_CHAT =
	"Tedix credits are off, so chat answers through Claude Code signed in on your own computer, and none of your computers offers that yet. Start the Tedix runner on your Mac with Claude Code signed in (tedix supervise), or switch Tedix credits back on under Providers.";

/**
 * Queue a workspace chat turn for the sender's own computer, or read its
 * answer. Called only by the workspace store's entrypoint, which asserts who
 * sent the turn. Used only while the organization has Tedix credits off:
 * the turn then runs on the signed-in coding agent there, never on Tedix's
 * model accounts. Only a computer whose runners all sign in as the sender
 * answers, so nobody's turn runs on another person's subscription.
 */
export async function useRunnerChatTurn(
	env: CloudflareEnv,
	input: unknown,
): Promise<RunnerChatTurnResult> {
	const parsed = RunnerChatTurnInputSchema.safeParse(input);
	if (!parsed.success) return refused("The chat turn request is invalid.");
	const request = parsed.data;
	const orgId = request.organizationId;
	const deps = { db: coreDb(env), env };
	try {
		const member = await getMemberByUserId(deps.db, orgId, request.userId);
		if (member?.status !== "active" || !member.userId)
			return refused("An active organization membership is required.");
		if (request.op === "read") {
			const call = await readQueuedMachineCall(deps, {
				orgId,
				id: request.callId,
			});
			// One answer for "no such call" and "not yours": a call id tells nothing.
			if (
				!call ||
				call.tool !== MACHINE_CHAT_TURN_TOOL ||
				call.requestedByType !== "user" ||
				call.requestedById !== member.userId
			)
				return refused("This chat turn was not found.");
			return {
				status: "call",
				callStatus: call.status,
				...(call.result === null ? {} : { result: call.result }),
				...(call.error === null ? {} : { error: call.error }),
			};
		}
		if (!(await getTedixCreditsOff(deps.db, orgId)))
			return refused(
				"Tedix credits are on for this organization, so chat does not use your computer.",
			);
		const workspace = await getOsWorkspace(deps.db, request);
		if (!workspace || workspace.status !== "active")
			return refused("This workspace is unavailable.");
		if (
			!(await readWorkspaceSessionRole(
				deps.db,
				request.workspaceId,
				member.userId,
			))
		)
			return refused("You do not have access to this workspace.");
		const checked = parseMachineToolInput(MACHINE_CHAT_TURN_TOOL, request.turn);
		if (!checked.ok) return refused(`The chat turn: ${checked.message}`);
		const [machines, owners] = await Promise.all([
			listOrganizationMachines(deps, orgId),
			listMachineOwners(deps.db, { orgId }),
		]);
		const own = `user:${member.userId}`;
		const machine = machines
			.filter(
				(candidate) =>
					owners.get(candidate.machineName.toLowerCase()) === own &&
					candidate.machineTools.includes(MACHINE_CHAT_TURN_TOOL),
			)
			.sort(
				(a, b) =>
					Number(b.online) - Number(a.online) ||
					b.lastSeenAt.localeCompare(a.lastSeenAt),
			)[0];
		if (!machine) return refused(NO_RUNNER_FOR_CHAT);
		const call = await createQueuedMachineCall(deps, {
			id: crypto.randomUUID(),
			orgId,
			machineName: machine.machineName,
			tool: MACHINE_CHAT_TURN_TOOL,
			input: JSON.stringify(checked.input),
			requestedBy: { type: "user", id: member.userId },
		});
		if (!call)
			return refused(
				`Too many requests are waiting for ${machine.machineName}; try again in a minute.`,
			);
		// With an open connection the machine gets the turn now; else at its next poll.
		await pushMachineToolCalls(env, {
			orgId,
			machineName: machine.machineName,
		});
		return {
			status: "queued",
			callId: call.id,
			machine: machine.machineName,
			online: machine.online,
		};
	} catch (error) {
		// The machine rules refuse in words meant for the person; anything else exposes no internals.
		if (error instanceof ORPCError && typeof error.message === "string")
			return refused(error.message);
		return refused(RUNNER_CHAT_TURN_BUSY);
	}
}
