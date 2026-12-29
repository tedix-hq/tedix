import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	localChatModelId,
	type RunnerChatTurnInput,
} from "@tedix/api-contract/schemas/runner-chat-turn";

const mocks = vi.hoisted(() => ({
	getOrganizationProviders: vi.fn(),
	getTedixCreditsOff: vi.fn(),
	readWorkspaceSessionRole: vi.fn(),
	listMachines: vi.fn(),
	listDispatcherHealthReports: vi.fn(),
	createQueuedMachineCall: vi.fn(),
	stopQueuedMachineCommand: vi.fn(),
	readQueuedMachineCall: vi.fn(),
	insertCallCosts: vi.fn(),
	authorizeRouteResidency: vi.fn(),
}));

vi.mock("@tedix/db/core-store/scope", () => ({ coreDb: () => ({}) }));
vi.mock("@tedix/db/queries/member-reads", () => ({
	getMemberByUserId: async () => ({ status: "active", userId: "user-1" }),
}));
vi.mock("@tedix/db/queries/os-workspace-access/roles", () => ({
	readWorkspaceSessionRole: mocks.readWorkspaceSessionRole,
}));
vi.mock("@tedix/db/queries/os-workspaces/workspaces", () => ({
	getOsWorkspace: async () => ({ status: "active" }),
}));
vi.mock("@tedix/db/queries/machines/reports", () => ({
	listMachines: mocks.listMachines,
	listMachineOwners: async () => new Map([[MACHINE, "user:user-1"]]),
}));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationProviders: mocks.getOrganizationProviders,
	getTedixCreditsOff: mocks.getTedixCreditsOff,
}));
vi.mock("@tedix/db/queries/work-items/dispatcher-health-reports", () => ({
	listDispatcherHealthReports: mocks.listDispatcherHealthReports,
}));
vi.mock("@tedix/db/queries/tedi-usage", () => ({
	insertCallCosts: mocks.insertCallCosts,
}));
vi.mock("./data-residency", async (importOriginal) => ({
	...(await importOriginal<typeof import("./data-residency")>()),
	authorizeRouteResidency: mocks.authorizeRouteResidency,
}));
vi.mock("./machine-connections", () => ({
	machineConnected: vi.fn(async () => true),
	pushMachineToolCalls: vi.fn(),
}));
vi.mock("./organization-machine-list", () => ({
	listOrganizationMachines: async () => [
		{
			machineName: MACHINE,
			machineTools: ["run_chat_turn", "run_codex_chat_turn"],
			online: true,
		},
	],
}));
vi.mock("./organization-machine", () => ({
	createQueuedMachineCall: mocks.createQueuedMachineCall,
	readQueuedMachineCall: mocks.readQueuedMachineCall,
	stopQueuedMachineCommand: mocks.stopQueuedMachineCommand,
}));

const { DataResidencyError } = await import("./data-residency");
const { useRunnerChatTurn } = await import("./workspace-runner-turn");

const ENV = {} as CloudflareEnv;
const MACHINE = "test-mac";
const scope = {
	organizationId: "org-1",
	workspaceId: "ws-1",
	userId: "user-1",
};
const queue: RunnerChatTurnInput = {
	...scope,
	op: "queue",
	turn: { system: "Be brief.", prompt: "Hello" },
};
const subscription = {
	kind: "subscription",
	executor: "claude-code",
	enabled: true,
};
const connectedClaude = {
	id: "claudeAgent",
	kind: "subscription",
	connected: true,
};

function reportProvider(
	provider: typeof connectedClaude & {
		allowanceLeftPercent?: number;
		models?: { id: string }[];
	},
) {
	mocks.listDispatcherHealthReports.mockResolvedValue([
		{
			machineName: MACHINE,
			reportedBy: "user:user-1",
			reportedAt: "2026-12-14T19:00:00.000Z",
			duty: { providers: [provider] },
		},
	]);
}

async function expectRefused(reason: string) {
	expect(await useRunnerChatTurn(ENV, queue)).toMatchObject({
		status: "refused",
		message: expect.stringContaining(reason),
	});
	expect(mocks.createQueuedMachineCall).not.toHaveBeenCalled();
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.readWorkspaceSessionRole.mockResolvedValue("editor");
	mocks.getTedixCreditsOff.mockResolvedValue(true);
	mocks.getOrganizationProviders.mockResolvedValue({
		claudeAgent: subscription,
	});
	reportProvider(connectedClaude);
	mocks.createQueuedMachineCall.mockResolvedValue({ id: "call-1" });
});

describe("useRunnerChatTurn", () => {
	it("keeps structured access and missing-model refusals alongside the same message", async () => {
		mocks.readWorkspaceSessionRole.mockResolvedValue(null);
		expect(await useRunnerChatTurn(ENV, queue)).toEqual({
			status: "refused",
			message: "You do not have access to this workspace.",
			code: "FORBIDDEN",
		});
		mocks.readWorkspaceSessionRole.mockResolvedValue("editor");
		expect(
			await useRunnerChatTurn(ENV, {
				...queue,
				modelId: localChatModelId(MACHINE, "lmstudio", "gone"),
			}),
		).toEqual({
			status: "refused",
			message: "This local model is no longer available on your computer.",
			code: "model_unavailable",
		});
	});
	it.each([
		["disabled", { enabled: false }, "Claude is turned off"],
		[
			"spend-limited",
			{ monthlySpendLimitUsd: 10 },
			"cannot verify subscription spend",
		],
	] as const)("refuses a %s subscription", async (_, policy, reason) => {
		mocks.getOrganizationProviders.mockResolvedValue({
			claudeAgent: { ...subscription, ...policy },
		});
		await expectRefused(reason);
		expect(await useRunnerChatTurn(ENV, queue)).toMatchObject({
			code:
				"enabled" in policy ? "FORBIDDEN" : "provider_spend_limit_unverifiable",
		});
	});

	it.each([
		["disconnected", { connected: false }],
		["exhausted", { allowanceLeftPercent: 0 }],
	] as const)("does not dispatch to a %s subscription", async (_, health) => {
		reportProvider({ ...connectedClaude, ...health });
		await expectRefused("none of your computers");
		expect(await useRunnerChatTurn(ENV, queue)).toMatchObject({
			code: "tedix_credits_off",
		});
	});

	it("queues Claude on the person's computer using the Anthropic residency policy", async () => {
		expect(await useRunnerChatTurn(ENV, queue)).toMatchObject({
			status: "queued",
			callId: "call-1",
			machine: MACHINE,
			online: true,
		});
		expect(mocks.createQueuedMachineCall).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ machineName: MACHINE, tool: "run_chat_turn" }),
		);
		expect(mocks.authorizeRouteResidency).toHaveBeenCalledWith(
			expect.objectContaining({
				organizationId: scope.organizationId,
				execution: expect.objectContaining({
					provider: "anthropic",
					providerOrigin: "https://api.anthropic.com",
				}),
				modalities: ["text"],
			}),
		);
	});

	it("answers on the person's own plan with Tedix credits on only when they chose it and the organization allows it", async () => {
		mocks.getTedixCreditsOff.mockResolvedValue(false);
		mocks.listMachines.mockResolvedValue([
			{ machineName: MACHINE, machineTools: ["run_chat_turn"], online: true },
		]);
		const own = { ...queue, modelId: "claude-code" };
		const list = () => useRunnerChatTurn(ENV, { ...scope, op: "list" });
		await expectRefused("Tedix credits are on");
		expect(await list()).toEqual({
			status: "models",
			models: [{ id: "claude-code", label: "Claude Code on your computer" }],
		});
		expect(await useRunnerChatTurn(ENV, own)).toMatchObject({
			status: "queued",
			machine: MACHINE,
		});
		mocks.createQueuedMachineCall.mockClear();
		for (const provider of [
			{ ...subscription, enabled: false },
			{ ...subscription, monthlySpendLimitUsd: 10 },
		]) {
			mocks.getOrganizationProviders.mockResolvedValue({
				claudeAgent: provider,
			});
			expect(await list()).toEqual({ status: "models", models: [] });
			expect(await useRunnerChatTurn(ENV, own)).toMatchObject({
				status: "refused",
			});
		}
		expect(mocks.createQueuedMachineCall).not.toHaveBeenCalled();
	});
	it("lets a person with both plans pick one, and follows the organization's switch for each", async () => {
		mocks.getTedixCreditsOff.mockResolvedValue(false);
		mocks.listMachines.mockResolvedValue([
			{
				machineName: MACHINE,
				machineTools: ["run_chat_turn", "run_codex_chat_turn"],
				online: true,
			},
		]);
		mocks.listDispatcherHealthReports.mockResolvedValue([
			{
				machineName: MACHINE,
				reportedBy: "user:user-1",
				reportedAt: "2026-12-14T19:00:00.000Z",
				duty: {
					providers: [connectedClaude, { ...connectedClaude, id: "codex" }],
				},
			},
		]);
		const codex = { ...subscription, executor: "codex" };
		const own = { ...queue, modelId: "codex" };
		const offered = async () => {
			const listed = await useRunnerChatTurn(ENV, { ...scope, op: "list" });
			return listed.status === "models" ? listed.models : listed;
		};
		const claudeChoice = {
			id: "claude-code",
			label: "Claude Code on your computer",
		};
		mocks.getOrganizationProviders.mockResolvedValue({
			claudeAgent: subscription,
			codex,
		});
		expect(await offered()).toEqual([
			claudeChoice,
			{ id: "codex", label: "Codex on your computer" },
		]);
		expect(await useRunnerChatTurn(ENV, own)).toMatchObject({
			status: "queued",
		});
		expect(mocks.createQueuedMachineCall).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ tool: "run_codex_chat_turn" }),
		);
		expect(mocks.authorizeRouteResidency).toHaveBeenLastCalledWith(
			expect.objectContaining({
				execution: expect.objectContaining({ provider: "openai" }),
			}),
		);
		mocks.createQueuedMachineCall.mockClear();
		for (const change of [{ enabled: false }, { monthlySpendLimitUsd: 10 }]) {
			mocks.getOrganizationProviders.mockResolvedValue({
				claudeAgent: subscription,
				codex: { ...codex, ...change },
			});
			expect(await offered()).toEqual([claudeChoice]);
			expect(await useRunnerChatTurn(ENV, own)).toMatchObject({
				status: "refused",
				message: expect.stringContaining("Codex"),
			});
		}
		expect(mocks.createQueuedMachineCall).not.toHaveBeenCalled();
	});
	it("takes back a waiting reply for the person who sent it and nobody else", async () => {
		const callId = "22222222-2222-4222-8222-222222222222";
		const stop = (requestedById: string, tool = "run_codex_chat_turn") => {
			mocks.readQueuedMachineCall.mockResolvedValue({
				id: callId,
				tool,
				status: "pending",
				requestedByType: "user",
				requestedById,
				result: null,
				error: null,
			});
			return useRunnerChatTurn(ENV, { ...scope, op: "stop", callId });
		};
		expect(await stop("user-2")).toMatchObject({ status: "refused" });
		expect(await stop(scope.userId, "run_command")).toMatchObject({
			status: "refused",
		});
		expect(mocks.stopQueuedMachineCommand).not.toHaveBeenCalled();
		expect(await stop(scope.userId)).toMatchObject({ status: "call" });
		expect(mocks.stopQueuedMachineCommand).toHaveBeenCalledWith(
			expect.anything(),
			{ orgId: scope.organizationId, id: callId },
		);
	});
	it("dispatches the selected local model to the reporting computer", async () => {
		mocks.getOrganizationProviders.mockResolvedValue({
			"opencode/lmstudio": { kind: "local", enabled: true, models: {} },
		});
		mocks.listMachines.mockResolvedValue([
			{
				machineName: MACHINE,
				machineTools: ["run_local_chat_turn"],
				online: true,
			},
		]);
		reportProvider({
			id: "opencode/lmstudio",
			kind: "local",
			connected: true,
			models: [{ id: "fixture-model" }],
		});

		const result = await useRunnerChatTurn(ENV, {
			...queue,
			modelId: localChatModelId(MACHINE, "lmstudio", "fixture-model"),
		});
		expect(result.status).toBe("queued");
		expect(mocks.createQueuedMachineCall).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				machineName: MACHINE,
				tool: "run_local_chat_turn",
			}),
		);
	});

	it.each([
		{
			tool: "run_chat_turn",
			input: null,
			model: "claudeAgent",
			source: "workspace_chat:subscription_no_tenant_charge",
			costReason: "personal_subscription_no_tenant_charge",
		},
		{
			tool: "run_codex_chat_turn",
			input: null,
			model: "codex",
			source: "workspace_chat:subscription_no_tenant_charge",
			costReason: "personal_subscription_no_tenant_charge",
		},
		{
			tool: "run_local_chat_turn",
			input: JSON.stringify({ server: "lmstudio", model: "fixture-model" }),
			model: "lmstudio/fixture-model",
			source: "workspace_chat:local_no_charge",
			costReason: "local_no_charge",
		},
	])(
		"records one no-charge turn for $tool",
		async ({ tool, input, model, source, costReason }) => {
			const callId = "22222222-2222-4222-8222-222222222222";
			mocks.readQueuedMachineCall.mockResolvedValue({
				id: callId,
				tool,
				input,
				status: "done",
				requestedByType: "user",
				requestedById: scope.userId,
				result: "Hello",
				error: null,
			});

			const result = await useRunnerChatTurn(ENV, {
				...scope,
				op: "read",
				callId,
			});
			expect(result).toMatchObject({ status: "call", callStatus: "done" });
			expect(mocks.insertCallCosts).toHaveBeenCalledWith(expect.anything(), [
				expect.objectContaining({
					gatewayLogId: `workspace-chat:${callId}`,
					usageKind: "workspace_chat_turn",
					usageQuantity: 1,
					model,
					source,
					costReason,
				}),
			]);
		},
	);

	it.each([
		[
			"lookup failure",
			new Error("D1_ERROR: database unavailable"),
			"data residency setting could not be verified",
		],
		[
			"unapproved route",
			new DataResidencyError(
				"EU_PROVIDER_ROUTE_REQUIRED",
				"EU processing required",
			),
			"EU_PROVIDER_ROUTE_REQUIRED: EU processing required",
		],
	] as const)(
		"refuses before dispatch on residency %s",
		async (_, error, reason) => {
			mocks.authorizeRouteResidency.mockRejectedValue(error);
			await expectRefused(reason);
			expect(await useRunnerChatTurn(ENV, queue)).toMatchObject({
				code:
					error instanceof DataResidencyError
						? "EU_PROVIDER_ROUTE_REQUIRED"
						: "RESIDENCY_POLICY_UNAVAILABLE",
			});
		},
	);
});
