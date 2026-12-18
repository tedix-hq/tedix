import { describe, expect, it, vi } from "vite-plus/test";
import { buildAppEditTools } from "./app-edit-webmcp-tools";

const api = vi.hoisted(() => ({
	list: vi.fn(async (): Promise<{ items: unknown[]; truncated: boolean }> => ({
		items: [],
		truncated: false,
	})),
	get: vi.fn(),
	getCode: vi.fn(),
	proposeEdit: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			collaboration: { list: api.list },
			gadgets: { get: api.get, getCode: api.getCode },
		},
		osAppRuntime: { proposeEdit: api.proposeEdit },
	},
}));

describe("workspace Home app editing", () => {
	it("reads and forwards the pending proposal fence", async () => {
		api.get.mockResolvedValue({
			gadget: { id: "app-1", name: "Evaluations", status: "active" },
			currentRevision: {
				id: "rev-2",
				revision: 2,
				manifest: { entry: "tedix:runtime/v1", config: { version: 1 } },
			},
		});
		api.getCode.mockResolvedValue({
			code: {
				filesSha256: "a".repeat(64),
				files: { "client.js": "hello", "server.js": "server" },
			},
		});
		api.proposeEdit.mockResolvedValue({
			proposal: { id: "draft-1", status: "open" },
		});
		api.list.mockResolvedValueOnce({
			items: [
				{
					id: "draft-1",
					documentType: "gadget",
					status: "open",
					baseRevision: 2,
					baseRevisionId: "rev-2",
					sequence: 1,
					content: {
						manifest: {
							entry: "tedix:runtime/v1",
							capabilities: [],
							config: { version: 1 },
						},
						files: { "client.js": "Pending source", "server.js": "server" },
					},
				},
			],
			truncated: false,
		});
		const tools = buildAppEditTools("workspace-1", "chat-1", async () => {});
		const read = await tools[0]!.execute({ gadgetId: "app-1" });
		expect(read.structuredContent).toEqual({
			gadgetId: "app-1",
			name: "Evaluations",
			status: "active",
			revision: 2,
			revisionId: "rev-2",
			proposalId: "draft-1",
			sequence: 1,
			manifest: {
				entry: "tedix:runtime/v1",
				capabilities: [],
				config: { version: 1 },
			},
			files: { "client.js": "Pending source", "server.js": "server" },
			deepLink: "/workspace/workspace-1",
		});
		expect(api.getCode).not.toHaveBeenCalled();
		await tools[1]!.execute({
			gadgetId: "app-1",
			expectedRevisionId: "rev-2",
			proposalId: "draft-1",
			expectedSequence: 1,
			edits: [
				{ path: "client.js", before: "Pending source", after: "Next source" },
			],
		});
		expect(api.proposeEdit).toHaveBeenLastCalledWith(
			expect.objectContaining({ proposalId: "draft-1", expectedSequence: 1 }),
		);
	});
});
