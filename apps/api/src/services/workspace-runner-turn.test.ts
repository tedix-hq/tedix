import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	localChatModelId,
	type RunnerChatTurnInput,
} from "@tedix/api-contract/schemas/runner-chat-turn";

const mocks = vi.hoisted(() => ({
	getOrganizationProviders: vi.fn(),
	getTedixCreditsOff: vi.fn(),
	listMachines: vi.fn(),
	listMachineOwners: vi.fn(),
	listDispatcherHealthReports: vi.fn(),
	listOrganizationMachines: vi.fn(),
	createQueuedMachineCall: vi.fn(),
	readQueuedMachineCall: vi.fn(),
	insertCallCosts: vi.fn(),
	authorizeRouteResidency: vi.fn(),
	pushMachineToolCalls: vi.fn(),
}));

vi.mock("@tedix/db/core-store/scope", () => ({ coreDb: () => ({}) }));
vi.mock("@tedix/db/queries/member-reads", () => ({
	getMemberByUserId: async () => ({ status: "active", userId: "user-1" }),
}));
vi.mock("@tedix/db/queries/os-workspace-access/roles", () => ({
	readWorkspaceSessionRole: async () => "editor",
}));
vi.mock("@tedix/db/queries/os-workspaces/workspaces", () => ({
	getOsWorkspace: async () => ({ status: "active" }),
}));
vi.mock("@tedix/db/queries/machines/reports", () => ({
	listMachines: mocks.listMachines,
	listMachineOwners: mocks.listMachineOwners,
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
	pushMachineToolCalls: mocks.pushMachineToolCalls,
}));
vi.mock("./machine-tool-calls", () => ({
	listOrganizationMachines: mocks.listOrganizationMachines,
}));
vi.mock("./organization-machine", () => ({
	createQueuedMachineCall: mocks.createQueuedMachineCall,
	readQueuedMachineCall: mocks.readQueuedMachineCall,
}));

const { DataResidencyError } = await import("./data-residency");
const { useRunnerChatTurn } = await import("./workspace-runner-turn");

const ENV = {} as CloudflareEnv;
const MACHINE = "aarons-mac";

const queue: RunnerChatTurnInput = {
	op: "queue",
	organizationId: "org-1",
	workspaceId: "ws-1",
	userId: "user-1",
	turn: { system: "Be brief.", prompt: "Hello" },
};

function claudeProviders(enabled: boolean) {
	const providers = platformRunnerPolicy.providers ?? {};
	return {
		...providers,
		claudeAgent: { ...providers.claudeAgent!, enabled },
	};
}

function localProviderPolicy(enabled = true) {
	return {
		"opencode/lmstudio": {
			kind: "local",
			enabled,
			models: {},
		},
	} as never;
}

function machineReport(connected: boolean) {
	return [
		{
			machineName: MACHINE,
			reportedBy: "user:user-1",
			reportedAt: "2026-12-14T19:00:00.000Z",
			duty: {
				providers: [
					{
						id: "claudeAgent",
						name: "Claude",
						kind: "subscription",
						connected,
					},
				],
			},
		},
	] as never;
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.getTedixCreditsOff.mockResolvedValue(true);
	mocks.listMachines.mockResolvedValue([]);
	mocks.listMachineOwners.mockResolvedValue(
		new Map([[MACHINE, "user:user-1"]]),
	);
	mocks.listOrganizationMachines.mockResolvedValue([
		{
			machineName: MACHINE,
			machineTools: ["run_chat_turn"],
			online: true,
			lastSeenAt: "2026-12-14T19:59:00.000Z",
		},
	]);
	mocks.createQueuedMachineCall.mockResolvedValue({ id: "call-1" });
	mocks.readQueuedMachineCall.mockResolvedValue(null);
	mocks.insertCallCosts.mockResolvedValue([]);
	mocks.authorizeRouteResidency.mockResolvedValue(null);
	mocks.pushMachineToolCalls.mockResolvedValue(undefined);
});

describe("useRunnerChatTurn Claude subscription admission", () => {
	it("refuses a chat turn when the Claude subscription is disabled under Providers", async () => {
		mocks.getOrganizationProviders.mockResolvedValue(claudeProviders(false));
		mocks.listDispatcherHealthReports.mockResolvedValue(machineReport(true));

		const result = await useRunnerChatTurn(ENV, queue);

		expect(result).toEqual({
			status: "refused",
			message: expect.stringContaining("Claude is turned off"),
		});
		expect(mocks.createQueuedMachineCall).not.toHaveBeenCalled();
	});

	it("queues the chat turn on the computer when the Claude subscription is enabled", async () => {
		mocks.getOrganizationProviders.mockResolvedValue(claudeProviders(true));
		mocks.listDispatcherHealthReports.mockResolvedValue(machineReport(true));

		const result = await useRunnerChatTurn(ENV, queue);

		expect(result).toEqual({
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
				organizationId: "org-1",
				execution: expect.objectContaining({
					provider: "anthropic",
					providerOrigin: "https://api.anthropic.com",
				}),
				modalities: ["text"],
			}),
		);
	});

	it("refuses when the computer does not report Claude connected", async () => {
		mocks.getOrganizationProviders.mockResolvedValue(claudeProviders(true));
		mocks.listDispatcherHealthReports.mockResolvedValue(machineReport(false));

		const result = await useRunnerChatTurn(ENV, queue);

		expect(result.status).toBe("refused");
		expect(mocks.createQueuedMachineCall).not.toHaveBeenCalled();
	});

	it("refuses a Claude subscription with an unmetered monthly spend limit", async () => {
		mocks.getOrganizationProviders.mockResolvedValue({
			...claudeProviders(true),
			claudeAgent: {
				...claudeProviders(true).claudeAgent,
				monthlySpendLimitUsd: 10,
			},
		});
		mocks.listDispatcherHealthReports.mockResolvedValue(machineReport(true));

		const result = await useRunnerChatTurn(ENV, queue);

		expect(result).toEqual({
			status: "refused",
			message: expect.stringContaining("cannot verify subscription spend"),
		});
		expect(mocks.createQueuedMachineCall).not.toHaveBeenCalled();
	});

	it("refuses a connected subscription whose reported allowance is exhausted", async () => {
		mocks.getOrganizationProviders.mockResolvedValue(claudeProviders(true));
		mocks.listDispatcherHealthReports.mockResolvedValue([
			{
				...machineReport(true)[0],
				duty: {
					providers: [
						{
							id: "claudeAgent",
							name: "Claude",
							kind: "subscription",
							connected: true,
							allowanceLeftPercent: 0,
						},
					],
				},
			},
		] as never);

		const result = await useRunnerChatTurn(ENV, queue);

		expect(result.status).toBe("refused");
		expect(mocks.createQueuedMachineCall).not.toHaveBeenCalled();
	});

	it("records a successful Claude subscription turn as tenant-unbilled usage", async () => {
		const callId = "22222222-2222-4222-8222-222222222222";
		mocks.readQueuedMachineCall.mockResolvedValue({
			id: callId,
			tool: "run_chat_turn",
			status: "done",
			requestedByType: "user",
			requestedById: "user-1",
			result: "Hello",
			error: null,
			finishedAt: "2026-12-14T20:00:00.000Z",
		} as never);

		const result = await useRunnerChatTurn(ENV, {
			op: "read",
			organizationId: "org-1",
			workspaceId: "ws-1",
			userId: "user-1",
			callId,
		});

		expect(result).toMatchObject({ status: "call", callStatus: "done" });
		expect(mocks.insertCallCosts).toHaveBeenCalledWith(expect.anything(), [
			expect.objectContaining({
				gatewayLogId: `workspace-chat:${callId}`,
				source: "workspace_chat:subscription_no_tenant_charge",
				usageKind: "workspace_chat_turn",
				usageQuantity: 1,
				costReason: "personal_subscription_no_tenant_charge",
			}),
		]);
	});

	it("admits an enabled local model reported by the person's computer", async () => {
		mocks.getOrganizationProviders.mockResolvedValue(localProviderPolicy());
		mocks.listMachines.mockResolvedValue([
			{
				machineName: MACHINE,
				machineTools: ["run_local_chat_turn"],
				online: true,
			},
		]);
		mocks.listDispatcherHealthReports.mockResolvedValue([
			{
				machineName: MACHINE,
				reportedBy: "user:user-1",
				reportedAt: "2026-12-14T19:00:00.000Z",
				duty: {
					providers: [
						{
							id: "opencode/lmstudio",
							name: "LM Studio",
							kind: "local",
							connected: true,
							models: [{ id: "fixture-model" }],
						},
					],
				},
			},
		] as never);

		const result = await useRunnerChatTurn(ENV, {
			...queue,
			modelId: localChatModelId(MACHINE, "lmstudio", "fixture-model"),
		});

		expect(result).toEqual({
			status: "queued",
			callId: "call-1",
			machine: MACHINE,
			online: true,
		});
		expect(mocks.createQueuedMachineCall).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				machineName: MACHINE,
				tool: "run_local_chat_turn",
			}),
		);
	});

	it("records a successful local model turn as no-charge usage", async () => {
		const callId = "33333333-3333-4333-8333-333333333333";
		mocks.readQueuedMachineCall.mockResolvedValue({
			id: callId,
			tool: "run_local_chat_turn",
			input: JSON.stringify({ server: "lmstudio", model: "fixture-model" }),
			status: "done",
			requestedByType: "user",
			requestedById: "user-1",
			result: "Hello",
			error: null,
			finishedAt: "2026-12-14T20:00:00.000Z",
		} as never);

		const result = await useRunnerChatTurn(ENV, {
			op: "read",
			organizationId: "org-1",
			workspaceId: "ws-1",
			userId: "user-1",
			callId,
		});

		expect(result).toMatchObject({ status: "call", callStatus: "done" });
		expect(mocks.insertCallCosts).toHaveBeenCalledWith(expect.anything(), [
			expect.objectContaining({
				gatewayLogId: `workspace-chat:${callId}`,
				model: "lmstudio/fixture-model",
				source: "workspace_chat:local_no_charge",
				usageKind: "workspace_chat_turn",
				usageQuantity: 1,
				costReason: "local_no_charge",
			}),
		]);
	});

	it("shows the residency fallback when the lookup fails with a database error", async () => {
		mocks.getOrganizationProviders.mockResolvedValue(claudeProviders(true));
		mocks.listDispatcherHealthReports.mockResolvedValue(machineReport(true));
		mocks.authorizeRouteResidency.mockRejectedValue(
			new Error("D1_ERROR: database unavailable"),
		);

		const result = await useRunnerChatTurn(ENV, queue);

		expect(result).toEqual({
			status: "refused",
			message:
				"The organization's data residency setting could not be verified. No model request was sent.",
		});
		expect(mocks.createQueuedMachineCall).not.toHaveBeenCalled();
	});

	it("refuses a route not approved for the organization's residency setting", async () => {
		mocks.getOrganizationProviders.mockResolvedValue(claudeProviders(true));
		mocks.listDispatcherHealthReports.mockResolvedValue(machineReport(true));
		mocks.authorizeRouteResidency.mockRejectedValue(
			new DataResidencyError(
				"EU_PROVIDER_ROUTE_REQUIRED",
				"This model route is not verified for EU processing.",
			),
		);

		const result = await useRunnerChatTurn(ENV, queue);

		expect(result).toEqual({
			status: "refused",
			message:
				"EU_PROVIDER_ROUTE_REQUIRED: This model route is not verified for EU processing.",
		});
		expect(mocks.createQueuedMachineCall).not.toHaveBeenCalled();
	});
});
