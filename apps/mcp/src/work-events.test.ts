import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { EventAccessDeniedError } from "./interaction-event-auth";
import { eventArguments, type PollDependencies } from "./work-event-arguments";
import { pollEvent } from "./work-events";

const ORG_A = "10000000-0000-4000-8000-00000000000a";
const ORG_B = "10000000-0000-4000-8000-00000000000b";
const ITEM = "20000000-0000-4000-8000-000000000001";
const env = {} as CloudflareEnv;
const caller = {
	authorization: "Bearer synthetic-only",
	mcpUrl: "https://plugin.example/mcp",
};
const workRequest = {
	name: "work.item.state_changed",
	arguments: { organization_id: ORG_A, work_item_id: ITEM },
};
const machineRequest = {
	name: "machine.command.ended",
	arguments: {
		organization_id: ORG_A,
		workspace_id: "30000000-0000-4000-8000-000000000001",
		conversation_id: "chat-a",
		source_turn_id: "turn-a",
		call_id: "40000000-0000-4000-8000-000000000001",
	},
};

const mcpEvents = {
	pollMachineCommandEnded: vi.fn(),
	pollWorkStateChanges: vi.fn(),
};
const authorize = vi.fn<PollDependencies["authorize"]>();
beforeEach(() => {
	mcpEvents.pollMachineCommandEnded.mockReset();
	mcpEvents.pollWorkStateChanges.mockReset();
	authorize.mockReset().mockResolvedValue({
		client: { mcpEvents } as unknown as Awaited<
			ReturnType<typeof authorize>
		>["client"],
		organizationId: ORG_A,
		owner: "human",
		expiresAt: Date.now() + 60_000,
	});
});
afterEach(() => vi.restoreAllMocks());

function poll(params: Record<string, unknown>) {
	return pollEvent(env, caller, params, { authorize });
}

it("requires the machine command source turn before authorizing", async () => {
	await expect(
		poll({
			...machineRequest,
			arguments: { ...machineRequest.arguments, source_turn_id: undefined },
		}),
	).rejects.toMatchObject({ code: -32602 });
	expect(authorize).not.toHaveBeenCalled();
});

it("keeps the exact machine command origin when resuming a poll", async () => {
	const after = { at: "2026-10-15T12:00:00.000Z", id: "command-1" };
	mcpEvents.pollMachineCommandEnded.mockResolvedValue({
		events: [],
		after,
		hasMore: false,
	});
	const { cursor } = await poll(machineRequest);
	await poll({ ...machineRequest, cursor });
	expect(mcpEvents.pollMachineCommandEnded).toHaveBeenLastCalledWith({
		workspaceId: machineRequest.arguments.workspace_id,
		conversationId: machineRequest.arguments.conversation_id,
		sourceTurnId: machineRequest.arguments.source_turn_id,
		callId: machineRequest.arguments.call_id,
		after,
	});
});

it("passes through a missing machine command as invalid params", async () => {
	const message = "Machine command not found for this conversation.";
	mcpEvents.pollMachineCommandEnded.mockRejectedValue(
		Object.assign(new Error(message), { code: "NOT_FOUND" }),
	);
	await expect(poll(machineRequest)).rejects.toMatchObject({
		code: -32602,
		message,
	});
});

it("authorizes the requested organization and delivers the filtered Work page", async () => {
	const event = {
		eventId: "evt_work_e5",
		timestamp: "2026-10-15T12:00:00.000Z",
		data: { organization_id: ORG_A, work_item_id: ITEM, change: "completed" },
	};
	mcpEvents.pollWorkStateChanges.mockResolvedValue({
		events: [event],
		afterSequence: 5,
		hasMore: true,
	});
	await expect(
		poll({ ...workRequest, cursor: "wsc1.3", maxEvents: 1 }),
	).resolves.toMatchObject({
		events: [{ ...event, name: workRequest.name }],
		cursor: "wsc1.5",
		hasMore: true,
	});
	expect(authorize).toHaveBeenCalledWith(
		env,
		{ ...caller, organizationId: ORG_A },
		["mcp:work.read", "mcp:work.write", "mcp:work.admin"],
	);
	expect(mcpEvents.pollWorkStateChanges).toHaveBeenCalledWith({
		workItemId: ITEM,
		afterSequence: 3,
		limit: 1,
	});
});

it("does not read Work events with authority for a different organization", async () => {
	await expect(
		poll({
			...workRequest,
			arguments: { ...workRequest.arguments, organization_id: ORG_B },
		}),
	).rejects.toMatchObject({ code: -32024 });
	expect(mcpEvents.pollWorkStateChanges).not.toHaveBeenCalled();
});

it("returns a refusal when the authorizer denies access", async () => {
	authorize.mockRejectedValue(
		new EventAccessDeniedError("Organization not selected"),
	);
	await expect(poll(workRequest)).rejects.toMatchObject({ code: -32024 });
});

it("returns a retryable error and logs it when the access check is unavailable", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	authorize.mockRejectedValue(new Error("Current consent unavailable"));
	await expect(poll(workRequest)).rejects.toMatchObject({ code: -32603 });
	expect(warn).toHaveBeenCalledWith(
		expect.objectContaining({ event: "mcp_event.authorization_unavailable" }),
	);
});

it.each([
	[
		"work.interaction.responded",
		{ responder_type: "bot" },
		"user, tedi, external_agent",
	],
	["work.item.state_changed", { bogus_key: "x" }, "bogus_key"],
	[
		"work.approval.requested",
		{ approver_id: "a".repeat(129) },
		"Invalid approver_id",
	],
] as const)("explains invalid arguments for %s", (name, args, detail) => {
	expect(() =>
		eventArguments(name, { organization_id: ORG_A, ...args }),
	).toThrow(
		expect.objectContaining({
			code: -32602,
			message: expect.stringContaining(detail),
		}),
	);
});
