import { ORPCError } from "@orpc/server";
import {
	isMachineChatTurn,
	LocalChatServerSchema,
	MACHINE_CHAT_TURN_TOOL,
	MACHINE_LOCAL_CHAT_TURN_TOOL,
	parseMachineToolInput,
} from "@tedix/api-contract/schemas/machines";
import {
	isLocalChatModelId,
	localChatModelId,
	RUNNER_CHAT_TURN_BUSY,
	RunnerChatTurnInputSchema,
	type RunnerChatTurnResult,
} from "@tedix/api-contract/schemas/runner-chat-turn";
import { coreDb } from "@tedix/db/core-store/scope";
import { listMachines, listMachineOwners } from "@tedix/db/queries/machines";
import { getMemberByUserId } from "@tedix/db/queries/organization-members";
import { readWorkspaceSessionRole } from "@tedix/db/queries/os-workspace-access";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import {
	getOrganizationProviders,
	getTedixCreditsOff,
} from "@tedix/db/queries/runner-policy";
import { listDispatcherHealthReports } from "@tedix/db/queries/work-items/dispatcher-health";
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

export const CLAUDE_SUBSCRIPTION_OFF =
	"Claude is turned off for this organization under Providers, so chat cannot answer through Claude Code on your computer. Turn Claude on under Providers.";

/** The organization's enabled Claude subscription provider, by its Providers id. */
function enabledClaudeSubscription(
	providers: Awaited<ReturnType<typeof getOrganizationProviders>>,
): string | null {
	return (
		Object.entries(providers).find(
			([, provider]) =>
				provider.enabled &&
				provider.kind === "subscription" &&
				provider.executor === "claude-code",
		)?.[0] ?? null
	);
}

/** The providers a person's computer reported in its newest health report. */
function reportedProviders(
	reports: Awaited<ReturnType<typeof listDispatcherHealthReports>>,
	machineName: string,
	account: string,
) {
	const key = machineName.toLowerCase();
	// An offline runner still has a last reported inventory and can claim a queued turn.
	const newest = reports
		.filter(
			(report) =>
				report.machineName?.toLowerCase() === key &&
				report.reportedBy === account &&
				report.duty?.providers !== undefined,
		)
		.sort((a, b) => b.reportedAt.localeCompare(a.reportedAt))[0];
	return newest?.duty?.providers ?? [];
}

async function localChatModels(
	db: ReturnType<typeof coreDb>,
	orgId: string,
	userId: string,
) {
	const policy = await getOrganizationProviders(db, orgId);
	const enabled = LocalChatServerSchema.options.filter((server) => {
		const provider = policy[`opencode/${server}`];
		return provider?.kind === "local" && provider.enabled;
	});
	if (!enabled.length) return [];

	const [machines, owners, reports] = await Promise.all([
		listMachines(db, { orgId }),
		listMachineOwners(db, { orgId }),
		listDispatcherHealthReports(db, orgId),
	]);
	const choices = new Map<
		string,
		{
			id: string;
			label: string;
			machine: string;
			server: "lmstudio" | "ollama";
			model: string;
			online: boolean;
		}
	>();
	const account = `user:${userId}`;
	for (const machine of machines) {
		if (
			owners.get(machine.machineName.toLowerCase()) !== account ||
			!machine.machineTools.includes(MACHINE_LOCAL_CHAT_TURN_TOOL)
		)
			continue;
		const providers = reportedProviders(reports, machine.machineName, account);
		for (const server of enabled) {
			const providerId = `opencode/${server}`;
			const provider = providers.find(
				({ id, kind }) => id === providerId && kind === "local",
			);
			if (!provider?.connected) continue;
			for (const { id: model } of provider.models ?? []) {
				if (policy[providerId]?.models[model]?.hidden) continue;
				const id = localChatModelId(machine.machineName, server, model);
				choices.set(id, {
					id,
					label: `${server}/${model} (${machine.machineName})`,
					machine: machine.machineName,
					server,
					model,
					online: machine.online,
				});
			}
		}
	}
	return [...choices.values()];
}

/** List, queue, and read chat turns for a signed-in member's own computer. */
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
				!isMachineChatTurn(call.tool) ||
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
		const workspace = await getOsWorkspace(deps.db, request);
		if (!workspace || workspace.status !== "active")
			return refused("This workspace is unavailable.");
		if (
			!(await readWorkspaceSessionRole(
				deps.db,
				request.workspaceId,
				request.userId,
			))
		)
			return refused("You do not have access to this workspace.");
		if (request.op === "list") {
			const choices = await localChatModels(deps.db, orgId, member.userId);
			return {
				status: "models",
				models: choices.map(({ id, label }) => ({ id, label })),
			};
		}
		const local = isLocalChatModelId(request.modelId);
		let machine: { machineName: string; online: boolean };
		let tool:
			| typeof MACHINE_CHAT_TURN_TOOL
			| typeof MACHINE_LOCAL_CHAT_TURN_TOOL;
		let turn: unknown;
		if (local) {
			const selected = (
				await localChatModels(deps.db, orgId, member.userId)
			).find((choice) => choice.id === request.modelId);
			if (!selected)
				return refused("This local model is no longer available on your Mac.");
			machine = { machineName: selected.machine, online: selected.online };
			tool = MACHINE_LOCAL_CHAT_TURN_TOOL;
			turn = {
				...request.turn,
				server: selected.server,
				model: selected.model,
			};
		} else {
			if (!(await getTedixCreditsOff(deps.db, orgId)))
				return refused(
					"Tedix credits are on for this organization, so chat does not use Claude Code on your computer.",
				);
			const providers = await getOrganizationProviders(deps.db, orgId);
			const claude = enabledClaudeSubscription(providers);
			if (!claude) return refused(CLAUDE_SUBSCRIPTION_OFF);
			const [machines, owners, reports] = await Promise.all([
				listOrganizationMachines(deps, orgId),
				listMachineOwners(deps.db, { orgId }),
				listDispatcherHealthReports(deps.db, orgId),
			]);
			const account = `user:${member.userId}`;
			const selected = machines
				.filter(
					(candidate) =>
						owners.get(candidate.machineName.toLowerCase()) === account &&
						candidate.machineTools.includes(MACHINE_CHAT_TURN_TOOL) &&
						reportedProviders(reports, candidate.machineName, account).some(
							({ id, kind, connected }) =>
								id === claude && kind === "subscription" && connected,
						),
				)
				.sort(
					(a, b) =>
						Number(b.online) - Number(a.online) ||
						b.lastSeenAt.localeCompare(a.lastSeenAt),
				)[0];
			if (!selected) return refused(NO_RUNNER_FOR_CHAT);
			machine = selected;
			tool = MACHINE_CHAT_TURN_TOOL;
			turn = request.turn;
		}
		const checked = parseMachineToolInput(tool, turn);
		if (!checked.ok) return refused(`The chat turn: ${checked.message}`);
		const call = await createQueuedMachineCall(deps, {
			id: crypto.randomUUID(),
			orgId,
			machineName: machine.machineName,
			tool,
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
