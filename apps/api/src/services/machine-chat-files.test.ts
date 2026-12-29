import { beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	readQueuedMachineCall: vi.fn(),
	role: vi.fn(),
}));
vi.mock("./organization-machine", () => ({
	readQueuedMachineCall: mocks.readQueuedMachineCall,
}));
vi.mock("@tedix/db/core-store/scope", () => ({
	coreDb: () => ({}),
	withCoreStore: (_env: unknown, run: () => unknown) => run(),
}));
vi.mock("@tedix/db/queries/os-workspace-access/roles", () => ({
	readWorkspaceSessionRole: mocks.role,
}));

const { chatFileLinks, handleMachineChatFile, storeChatFiles } =
	await import("./machine-chat-files");

const workspaceId = "10000000-0000-4000-8000-000000000001";
const resourceId = "10000000-0000-4000-8000-000000000002";
const callId = "10000000-0000-4000-8000-000000000003";
const stored = storeChatFiles(workspaceId, [
	{ resourceId, name: "cat.png", mimeType: "image/png", size: 3 },
]);
const env = {
	PLATFORM_SERVICE_TOKEN: "test-signing-token",
	API_URL: "https://api.example.test",
	SKILL_ARTIFACTS: {
		get: async (key: string) =>
			key.endsWith(".json")
				? {
						json: async () => ({
							organizationId: "org-1",
							workspaceId,
							resourceId,
							uploadId: "upload",
							filename: "cat.png",
							mimeType: "image/png",
							size: 3,
							createdByKind: "user",
							createdById: "user-1",
							createdAt: "2026-01-01T00:00:00Z",
							expiresAt: "2026-01-02T00:00:00Z",
							mimeValidated: true,
						}),
					}
				: { size: 3, body: "cat" },
	},
} as unknown as CloudflareEnv;
const running = {
	id: callId,
	tool: "run_codex_chat_turn",
	status: "claimed",
	machineName: "Test-Mac",
	requestedByType: "user",
	requestedById: "user-1",
	input: JSON.stringify({ system: "", prompt: "hi", chatFiles: stored }),
};
const read = async (now?: number) => {
	const [link] = await chatFileLinks(
		env,
		{ orgId: "org-1", callId, machineName: "test-mac", stored },
		now,
	);
	return handleMachineChatFile(
		new Request(link!.url, {
			headers: { Authorization: `Bearer ${link!.ticket}` },
		}),
		env,
	);
};

beforeEach(() => {
	mocks.readQueuedMachineCall.mockResolvedValue(running);
	mocks.role.mockResolvedValue("viewer");
});

it("hands a chat's picture only to the computer that is writing the reply, while its person has access", async () => {
	const answer = await read();
	expect(answer.status).toBe(200);
	expect(await answer.text()).toBe("cat");
	expect(mocks.role).toHaveBeenCalledWith(
		expect.anything(),
		workspaceId,
		"user-1",
	);

	expect((await read(Date.now() - 6 * 60_000)).status).toBe(401);
	expect(
		(
			await handleMachineChatFile(
				new Request("https://api.example.test/machines/chat-file"),
				env,
			)
		).status,
	).toBe(401);
	mocks.role.mockResolvedValue(null);
	expect((await read()).status).toBe(404);
	mocks.role.mockResolvedValue("viewer");
	for (const change of [
		{ status: "done" },
		{ machineName: "other-mac" },
		{ tool: "run_command" },
		{ input: JSON.stringify({ system: "", prompt: "hi" }) },
	]) {
		mocks.readQueuedMachineCall.mockResolvedValue({ ...running, ...change });
		expect((await read()).status).toBe(404);
	}
});
