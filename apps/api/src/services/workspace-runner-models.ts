import { LocalChatServerSchema } from "@tedix/api-contract/schemas/machine-tool-inputs";
import {
	MACHINE_CHAT_TURN_TOOL,
	MACHINE_LOCAL_CHAT_TURN_TOOL,
} from "@tedix/api-contract/schemas/machine-tool-names";
import {
	localChatModelId,
	OWN_CLAUDE_MODEL_ID,
} from "@tedix/api-contract/schemas/runner-chat-turn";
import type { coreDb } from "@tedix/db/core-store/scope";
import {
	listMachines,
	listMachineOwners,
} from "@tedix/db/queries/machines/reports";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import { listDispatcherHealthReports } from "@tedix/db/queries/work-items/dispatcher-health-reports";
import { authorizeRouteResidency, DataResidencyError } from "./data-residency";
import type { readQueuedMachineCall } from "./organization-machine";

/** The organization's enabled Claude subscription provider, by its Providers id. */
export function enabledClaudeSubscription(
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
export function reportedProviders(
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

/** Whether this person's computer can answer a chat with their own Claude plan. */
export function claudeOn(
	machine: { machineName: string; machineTools: readonly string[] },
	claudeId: string,
	owners: Awaited<ReturnType<typeof listMachineOwners>>,
	reports: Awaited<ReturnType<typeof listDispatcherHealthReports>>,
	account: string,
): boolean {
	return (
		owners.get(machine.machineName.toLowerCase()) === account &&
		machine.machineTools.includes(MACHINE_CHAT_TURN_TOOL) &&
		reportedProviders(reports, machine.machineName, account).some(
			({ id, kind, connected, allowanceLeftPercent, backoffUntil }) =>
				id === claudeId &&
				kind === "subscription" &&
				connected &&
				allowanceLeftPercent !== 0 &&
				!(backoffUntil && Date.parse(backoffUntil) > Date.now()),
		)
	);
}

/**
 * Claude Code on the person's own computer as a model for one chat. Nobody
 * else is offered it, and it is missing when the organization has Claude
 * turned off, limits its spend, or does not allow the data to go there.
 */
export async function ownClaudeChoice(
	db: ReturnType<typeof coreDb>,
	orgId: string,
	userId: string,
): Promise<{ id: string; label: string }[]> {
	const [providers, owners] = await Promise.all([
		getOrganizationProviders(db, orgId),
		listMachineOwners(db, { orgId }),
	]);
	const account = `user:${userId}`;
	const claudeId = enabledClaudeSubscription(providers);
	// Every opened chat asks; most people have no computer of their own here.
	if (
		!claudeId ||
		providers[claudeId]?.monthlySpendLimitUsd !== undefined ||
		![...owners.values()].includes(account)
	)
		return [];
	const [machines, reports, refusal] = await Promise.all([
		listMachines(db, { orgId }),
		listDispatcherHealthReports(db, orgId),
		routeResidencyRefusal(db, orgId, false, ""),
	]);
	return !refusal &&
		machines.some((machine) =>
			claudeOn(machine, claudeId, owners, reports, account),
		)
		? [{ id: OWN_CLAUDE_MODEL_ID, label: "Claude Code on your computer" }]
		: [];
}

export async function routeResidencyRefusal(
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
			? { message: error.message, code: error.code }
			: {
					message:
						"The organization's data residency setting could not be verified. No model request was sent.",
					code: "RESIDENCY_POLICY_UNAVAILABLE",
				};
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
export async function recordWorkspaceChatUsage(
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

export async function localChatModels(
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
