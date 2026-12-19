import { ORPCError } from "@orpc/server";
import {
	isMachineChatTurn,
	MACHINE_CHAT_TURN_TOOL,
	MACHINE_LOCAL_CHAT_TURN_TOOL,
} from "@tedix/api-contract/schemas/machine-tool-names";
import {
	LocalChatServerSchema,
	parseMachineToolInput,
} from "@tedix/api-contract/schemas/machine-tool-inputs";
import {
	isLocalChatModelId,
	localChatModelId,
	RUNNER_CHAT_TURN_BUSY,
	RunnerChatTurnInputSchema,
	type RunnerChatTurnResult,
} from "@tedix/api-contract/schemas/runner-chat-turn";
import { coreDb } from "@tedix/db/core-store/scope";
import {
	listMachines,
	listMachineOwners,
} from "@tedix/db/queries/machines/reports";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { readWorkspaceSessionRole } from "@tedix/db/queries/os-workspace-access/roles";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import {
	getOrganizationProviders,
	getTedixCreditsOff,
} from "@tedix/db/queries/runner-policy";
import { listDispatcherHealthReports } from "@tedix/db/queries/work-items/dispatcher-health-reports";
import { authorizeRouteResidency, DataResidencyError } from "./data-residency";
import { pushMachineToolCalls } from "./machine-connections";
import {
	createQueuedMachineCall,
	readQueuedMachineCall,
} from "./organization-machine";
import { listOrganizationMachines } from "./organization-machine-list";

const refused = (message: string): RunnerChatTurnResult => ({
	status: "refused",
	message,
});

export const NO_RUNNER_FOR_CHAT =
	"Tedix credits are off, so chat answers through Claude Code signed in on your own computer, and none of your computers offers that yet. Start the Tedix runner on your Mac with Claude Code signed in (tedix supervise), or switch Tedix credits back on under Providers.";

export const CLAUDE_SUBSCRIPTION_OFF =
	"Claude is turned off for this organization under Providers, so chat cannot answer through Claude Code on your computer. Turn Claude on under Providers.";

const CLAUDE_SUBSCRIPTION_LIMIT_UNVERIFIABLE =
	"Claude has a monthly spend limit in Providers, but computer chat cannot verify subscription spend against it. Chat is paused to avoid exceeding the limit.";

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

async function routeResidencyRefusal(
	db: ReturnType<typeof coreDb>,
	orgId: string,
	local: boolean,
	model: string,
) {
	try {
		await authorizeRouteResidency({
			db,
			organizationId: orgId,
			execution: local
				? {
						provider: "local-openai",
						requestModel: model,
						providerOrigin: null,
						providerResource: null,
						deployment: null,
						gatewayAccountId: null,
						gatewayId: null,
					}
				: {
						provider: "anthropic",
						requestModel: "claudeAgent",
						providerOrigin: "https://api.anthropic.com",
						providerResource: null,
						deployment: null,
						gatewayAccountId: null,
						gatewayId: null,
					},
			now: Date.now(),
			modalities: ["text"],
		});
		return null;
	} catch (error) {
		return error instanceof DataResidencyError
			? error.message
			: "The organization's data residency setting could not be verified. No model request was sent.";
	}
}

function localModelFromCall(input: string | null) {
	try {
		const value: unknown = JSON.parse(input ?? "");
		if (
			value &&
			typeof value === "object" &&
			"server" in value &&
			typeof value.server === "string" &&
			"model" in value &&
			typeof value.model === "string"
		)
			return `${value.server}/${value.model}`;
	} catch {
		// An invalid stored input cannot change the completed call's identity.
	}
	return "local/unknown";
}

/** Record one completed computer-chat turn without inventing token or cost data. */
async function recordWorkspaceChatUsage(
	db: ReturnType<typeof coreDb>,
	orgId: string,
	call: NonNullable<Awaited<ReturnType<typeof readQueuedMachineCall>>>,
) {
	if (call.status !== "done") return;
	const local = call.tool === MACHINE_LOCAL_CHAT_TURN_TOOL;
	await insertCallCosts(db, [
		{
			id: crypto.randomUUID(),
			orgId,
			tediId: null,
			gatewayLogId: `workspace-chat:${call.id}`,
			gatewayId: "workspace-chat",
			snapshotAt: call.finishedAt ?? new Date().toISOString(),
			model: local ? localModelFromCall(call.input) : "claudeAgent",
			provider: local ? "local" : "anthropic",
			providerResource: null,
			providerBaseUrl: local ? null : "https://api.anthropic.com",
			deployment: null,
			runId: call.id,
			workItemId: null,
			billingReservationId: null,
			sessionType: "unattributed",
			source: local
				? "workspace_chat:local_no_charge"
				: "workspace_chat:subscription_no_tenant_charge",
			usageKind: "workspace_chat_turn",
			usageUnit: "turn",
			usageQuantity: 1,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: 0,
			estimatedCostUsd: null,
			executionId: null,
			callDurationMs: null,
			rawReportedCostUsd: null,
			rateVersionId: null,
			costBasis: "unknown",
			costReason: local
				? "local_no_charge"
				: "personal_subscription_no_tenant_charge",
			sessionCount: 1,
			success: true,
			cached: false,
			dataQuality: "ok",
		},
	]);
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
			if (call.status === "done") {
				try {
					await recordWorkspaceChatUsage(deps.db, orgId, call);
				} catch (error) {
					console.error("[workspace chat] usage record failed", {
						exception: error instanceof Error ? error.name : "unknown",
					});
				}
			}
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
			const claudeId = enabledClaudeSubscription(providers);
			if (!claudeId) return refused(CLAUDE_SUBSCRIPTION_OFF);
			if (providers[claudeId]?.monthlySpendLimitUsd !== undefined)
				return refused(CLAUDE_SUBSCRIPTION_LIMIT_UNVERIFIABLE);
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
							({ id, kind, connected, allowanceLeftPercent, backoffUntil }) =>
								id === claudeId &&
								kind === "subscription" &&
								connected &&
								allowanceLeftPercent !== 0 &&
								!(backoffUntil && Date.parse(backoffUntil) > Date.now()),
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
		const residencyRefusal = await routeResidencyRefusal(
			deps.db,
			orgId,
			local,
			local ? String((turn as { model?: unknown }).model ?? "unknown") : "",
		);
		if (residencyRefusal) return refused(residencyRefusal);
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
