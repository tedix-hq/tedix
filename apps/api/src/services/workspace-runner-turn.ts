import { ORPCError } from "@orpc/server";
import {
	isMachineChatTurn,
	MACHINE_CHAT_FILES_FEATURE,
	MACHINE_LOCAL_CHAT_TURN_TOOL,
} from "@tedix/api-contract/schemas/machine-tool-names";
import { parseMachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import {
	isLocalChatModelId,
	isOwnPlanModelId,
	OWN_CLAUDE_MODEL_ID,
	OWN_PLAN_MODELS,
	type OwnPlanModelId,
	RUNNER_CHAT_TURN_BUSY,
	RunnerChatTurnInputSchema,
	type RunnerChatTurnResult,
} from "@tedix/api-contract/schemas/runner-chat-turn";
import { cleanSavedText } from "@tedix/api-contract/utils/withhold-quoting-rows";
import { coreDb } from "@tedix/db/core-store/scope";
import { listMachineOwners } from "@tedix/db/queries/machines/reports";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { readWorkspaceSessionRole } from "@tedix/db/queries/os-workspace-access/roles";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import {
	getOrganizationProviders,
	getTedixCreditsOff,
} from "@tedix/db/queries/runner-policy";
import { listDispatcherHealthReports } from "@tedix/db/queries/work-items/dispatcher-health-reports";
import { storeChatFiles } from "./machine-chat-files";
import { machineConnected, pushMachineToolCalls } from "./machine-connections";
import {
	createQueuedMachineCall,
	readQueuedMachineCall,
	stopQueuedMachineCommand,
} from "./organization-machine";
import { listOrganizationMachines } from "./organization-machine-list";
import {
	enabledSubscription,
	localChatModels,
	OWN_PLAN_ROUTES,
	ownPlanChoices,
	planOn,
	recordWorkspaceChatUsage,
	routeResidencyRefusal,
} from "./workspace-runner-models";

const refused = (message: string, code?: string): RunnerChatTurnResult => ({
	status: "refused",
	message,
	...(code ? { code } : {}),
});

export const NO_RUNNER_FOR_CHAT =
	"Tedix credits are off and none of your computers can run Claude Code right now. In Chat settings, choose a model connected to your own key or gateway, or connect Claude Code in Tedix Desktop.";

const ownPlanUnavailable = (agent: string) =>
	`None of your computers can run ${agent} right now. Check in Tedix Desktop that ${agent} is connected and has allowance left, or choose another model in Chat settings.`;

/** Claude or Codex, as the Providers page names them. */
const providerName = (plan: OwnPlanModelId) =>
	plan === "codex" ? "Codex" : "Claude";

const subscriptionOff = (plan: OwnPlanModelId) =>
	`${providerName(plan)} is turned off for this organization under Providers, so chat cannot answer through ${OWN_PLAN_MODELS[plan].agent} on your computer. Turn ${providerName(plan)} on under Providers.`;

const subscriptionLimitUnverifiable = (plan: OwnPlanModelId) =>
	`${providerName(plan)} has a monthly spend limit in Providers, but computer chat cannot verify subscription spend against it. Chat is paused to avoid exceeding the limit.`;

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
			return refused(
				"An active organization membership is required.",
				"FORBIDDEN",
			);
		if (request.op === "read" || request.op === "stop") {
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
			// Takes the turn back; a computer that answers it asks and ends its program.
			if (request.op === "stop") {
				await stopQueuedMachineCommand(deps, { orgId, id: call.id });
				return { status: "call", callStatus: call.status };
			}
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
				...(call.status === "claimed"
					? {
							connected: await machineConnected(env, {
								orgId,
								machineName: call.machineName,
							}),
						}
					: {}),
				...(call.result === null
					? {}
					: { result: cleanSavedText(call.result) }),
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
			return refused("You do not have access to this workspace.", "FORBIDDEN");
		if (request.op === "list") {
			const choices = (
				await Promise.all([
					localChatModels(deps.db, orgId, member.userId),
					ownPlanChoices(deps.db, orgId, member.userId),
				])
			).flat();
			return {
				status: "models",
				models: choices.map(({ id, label }) => ({ id, label })),
			};
		}
		const local = isLocalChatModelId(request.modelId);
		const ownChoice = isOwnPlanModelId(request.modelId);
		const plan = isOwnPlanModelId(request.modelId)
			? request.modelId
			: OWN_CLAUDE_MODEL_ID;
		let machine: { machineName: string; online: boolean };
		let tool:
			| (typeof OWN_PLAN_ROUTES)[OwnPlanModelId]["tool"]
			| typeof MACHINE_LOCAL_CHAT_TURN_TOOL;
		let turn: unknown;
		if (local) {
			const selected = (
				await localChatModels(deps.db, orgId, member.userId)
			).find((choice) => choice.id === request.modelId);
			if (!selected)
				return refused(
					"This local model is no longer available on your computer.",
					"model_unavailable",
				);
			machine = { machineName: selected.machine, online: selected.online };
			tool = MACHINE_LOCAL_CHAT_TURN_TOOL;
			turn = {
				...request.turn,
				server: selected.server,
				model: selected.model,
			};
		} else {
			// A person may choose their own computer for a chat; otherwise it answers
			// only when the organization has switched Tedix credits off.
			if (!ownChoice && !(await getTedixCreditsOff(deps.db, orgId)))
				return refused(
					"Tedix credits are on for this organization, so chat does not use Claude Code on your computer.",
					"FORBIDDEN",
				);
			const providers = await getOrganizationProviders(deps.db, orgId);
			const providerId = enabledSubscription(providers, plan);
			if (!providerId) return refused(subscriptionOff(plan), "FORBIDDEN");
			if (providers[providerId]?.monthlySpendLimitUsd !== undefined)
				return refused(
					subscriptionLimitUnverifiable(plan),
					"provider_spend_limit_unverifiable",
				);
			const [machines, owners, reports] = await Promise.all([
				listOrganizationMachines(deps, orgId),
				listMachineOwners(deps.db, { orgId }),
				listDispatcherHealthReports(deps.db, orgId),
			]);
			const account = `user:${member.userId}`;
			const selected = machines
				.filter((candidate) =>
					planOn(candidate, plan, providerId, owners, reports, account),
				)
				.sort(
					(a, b) =>
						Number(b.online) - Number(a.online) ||
						b.lastSeenAt.localeCompare(a.lastSeenAt),
				)[0];
			if (!selected)
				return ownChoice
					? refused(
							ownPlanUnavailable(OWN_PLAN_MODELS[plan].agent),
							"model_unavailable",
						)
					: refused(NO_RUNNER_FOR_CHAT, "tedix_credits_off");
			const name = selected.machineName;
			if (
				request.files?.length &&
				!reports.some(
					(report) =>
						report.machineName?.toLowerCase() === name.toLowerCase() &&
						report.machineTools?.includes(MACHINE_CHAT_FILES_FEATURE),
				)
			)
				return refused(
					`${name} cannot receive pictures from a chat yet. Open Tedix there, choose Update ready, and try again.`,
				);
			machine = selected;
			tool = OWN_PLAN_ROUTES[plan].tool;
			turn = request.turn;
		}
		const residencyRefusal = await routeResidencyRefusal(
			deps.db,
			orgId,
			local
				? {
						localModel: String(
							(turn as { model?: unknown }).model ?? "unknown",
						),
					}
				: { plan },
		);
		if (residencyRefusal)
			return refused(residencyRefusal.message, residencyRefusal.code);
		const checked = parseMachineToolInput(tool, turn);
		if (!checked.ok) return refused(`The chat turn: ${checked.message}`);
		const call = await createQueuedMachineCall(deps, {
			id: crypto.randomUUID(),
			orgId,
			machineName: machine.machineName,
			tool,
			input: JSON.stringify({
				...checked.input,
				...(request.files?.length && !local
					? { chatFiles: storeChatFiles(request.workspaceId, request.files) }
					: {}),
			}),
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
			return refused(error.message, error.code);
		return refused(RUNNER_CHAT_TURN_BUSY);
	}
}
