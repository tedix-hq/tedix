import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { RunnerChatTurnInput } from "@tedix/api-contract/schemas/runner-chat-turn";

const mocks = vi.hoisted(() => ({
	getOrganizationProviders: vi.fn(),
	getTedixCreditsOff: vi.fn(),
	listMachines: vi.fn(),
	listMachineOwners: vi.fn(),
	listDispatcherHealthReports: vi.fn(),
	listOrganizationMachines: vi.fn(),
	createQueuedMachineCall: vi.fn(),
	pushMachineToolCalls: vi.fn(),
}));

vi.mock("@tedix/db/core-store/scope", () => ({ coreDb: () => ({}) }));
vi.mock("@tedix/db/queries/organization-members", () => ({
	getMemberByUserId: async () => ({ status: "active", userId: "user-1" }),
}));
vi.mock("@tedix/db/queries/os-workspace-access", () => ({
	readWorkspaceSessionRole: async () => "editor",
}));
vi.mock("@tedix/db/queries/os-workspaces/workspaces", () => ({
	getOsWorkspace: async () => ({ status: "active" }),
}));
vi.mock("@tedix/db/queries/machines", () => ({
	listMachines: mocks.listMachines,
	listMachineOwners: mocks.listMachineOwners,
}));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationProviders: mocks.getOrganizationProviders,
	getTedixCreditsOff: mocks.getTedixCreditsOff,
}));
vi.mock("@tedix/db/queries/work-items/dispatcher-health", () => ({
	listDispatcherHealthReports: mocks.listDispatcherHealthReports,
}));
vi.mock("./machine-connections", () => ({
	pushMachineToolCalls: mocks.pushMachineToolCalls,
}));
vi.mock("./machine-tool-calls", () => ({
	listOrganizationMachines: mocks.listOrganizationMachines,
}));
vi.mock("./organization-machine", () => ({
	createQueuedMachineCall: mocks.createQueuedMachineCall,
	readQueuedMachineCall: vi.fn(),
}));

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
	});

	it("refuses when the computer does not report Claude connected", async () => {
		mocks.getOrganizationProviders.mockResolvedValue(claudeProviders(true));
		mocks.listDispatcherHealthReports.mockResolvedValue(machineReport(false));

		const result = await useRunnerChatTurn(ENV, queue);

		expect(result.status).toBe("refused");
		expect(mocks.createQueuedMachineCall).not.toHaveBeenCalled();
	});
});
