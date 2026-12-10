import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({ listOperations: vi.fn() }));
vi.mock("@/lib/api", () => ({
	osApi: {
		osAppRuntime: { listOperations: api.listOperations },
		osWorkspaces: { gadgets: {}, workspaces: {}, outputs: {} },
	},
}));

import { AppOperationsList } from "./app-operations-list";
import { canvasWorkpieceModeOptions } from "./canvas-workpiece-tabs";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const workspaceId = "11111111-1111-4111-8111-111111111111";
const gadgetId = "22222222-2222-4222-8222-222222222222";

afterEach(() => {
	document.body.replaceChildren();
	vi.clearAllMocks();
});

describe("AppOperationsList", () => {
	it("shows each operation with its effect label, Output slot and input fields", async () => {
		api.listOperations.mockResolvedValue({
			revisionId: "33333333-3333-4333-8333-333333333333",
			operations: [
				{
					name: "addNote",
					description: "Save a note",
					effect: "write",
					outputSlot: "notes",
					input: {
						type: "object",
						properties: { text: { type: "string" } },
						required: ["text"],
					},
				},
				{
					name: "wipe",
					description: "Remove everything",
					effect: "destructive",
					input: { type: "object" },
				},
			],
		});
		const host = document.createElement("div");
		document.body.append(host);
		await act(async () => {
			createRoot(host).render(
				<QueryClientProvider
					client={
						new QueryClient({ defaultOptions: { queries: { retry: false } } })
					}
				>
					<AppOperationsList workspaceId={workspaceId} gadgetId={gadgetId} />
				</QueryClientProvider>,
			);
		});
		for (let i = 0; i < 50 && !host.textContent?.includes("wipe"); i++)
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		const text = host.textContent ?? "";
		expect(api.listOperations).toHaveBeenCalledWith(
			{ workspaceId, gadgetId },
			expect.anything(),
		);
		expect(text).toContain("addNote");
		expect(text).toContain("Writes");
		expect(text).toContain("Output: notes");
		expect(text).toContain("text (string, required)");
		expect(text).toContain("Destroys");
		expect(text).toContain("No input");
	});

	it("adds the Operations tab only for a runtime app", () => {
		const doc = { type: "gadget", id: gadgetId } as const;
		const values = (showOperations: boolean) =>
			canvasWorkpieceModeOptions(
				doc,
				undefined,
				0,
				"workpiece",
				undefined,
				false,
				showOperations,
			).map((option) => option.value);
		expect(values(true)).toContain("operations");
		expect(values(false)).not.toContain("operations");
	});
});
