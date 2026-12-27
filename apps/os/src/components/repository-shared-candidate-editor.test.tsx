import { WorkspaceVerificationPausedContext } from "@/lib/workspace-verification";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { UseCollabDocResult } from "@/lib/collab-doc-types";
const h = vi.hoisted(() => ({
	read: vi.fn(),
	input: vi.fn(),
	room: {} as UseCollabDocResult,
}));
vi.mock("@/lib/query-options/work", () => ({
	repositoryCandidateQueryOptions: (id: string, attemptId: string) => ({
		queryKey: ["candidate-editor-test", id, attemptId],
		queryFn: () => h.read(id, attemptId),
	}),
}));
vi.mock("@/lib/use-collab-doc", () => ({
	useCollabDoc: (input: unknown) => {
		h.input(input);
		return h.room;
	},
}));
vi.mock("@/components/canvas-editor", () => ({
	CanvasCodeEditor: ({ readOnly }: { readOnly: boolean }) => (
		<div data-read-only={readOnly} />
	),
}));
import { RepositorySharedCandidate } from "./repository-shared-candidate-editor";
(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const workItemId = "11111111-1111-4111-8111-111111111111",
	attemptId = "22222222-2222-4222-8222-222222222222",
	base = "a".repeat(40);
const result = {
	descriptor: {
		baseRevision: base,
		files: [{ path: "client.js" }, { path: "server.js" }],
		docKey: "repo-candidate:server-derived",
	},
	state: {
		snapshot: {
			files: { "client.js": "client", "server.js": "server" },
		},
		sealed: false,
	},
};
let host: HTMLDivElement,
	root: ReturnType<typeof createRoot>,
	client: QueryClient;
function render() {
	act(() =>
		root.render(
			<QueryClientProvider client={client}>
				<WorkspaceVerificationPausedContext.Provider value={false}>
					<RepositorySharedCandidate
						workItemId={workItemId}
						attemptId={attemptId}
						active
					/>
				</WorkspaceVerificationPausedContext.Provider>
			</QueryClientProvider>,
		),
	);
}
async function flush() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 20));
	});
}
async function click(text: string) {
	await act(async () =>
		[...host.querySelectorAll("button")]
			.find((button) => button.textContent === text)!
			.click(),
	);
	await flush();
	await flush();
}
beforeEach(() => {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	h.read.mockReset().mockResolvedValue(result);
	h.input.mockReset();
	h.room = {
		session: {
			text: (path: string) => path,
			applyLocal: vi.fn(),
			onRemote: () => () => {},
			blocked: () => null,
		},
		status: "connected",
		peers: 2,
		recoveryRequired: false,
		recoverableFiles: null,
		clearRecoverableFiles: vi.fn(),
		retry: vi.fn(),
	} as unknown as UseCollabDocResult;
});
afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	client.clear();
});
it("binds the editor to the executor candidate's Work-scoped document", async () => {
	render();
	expect(h.read).not.toHaveBeenCalled();
	await click("Open shared code candidate");
	expect(h.read).toHaveBeenCalledWith(workItemId, attemptId);
	expect(h.input.mock.lastCall?.[0]).toMatchObject({
		workItemId,
		docKey: result.descriptor.docKey,
		canonical: { files: result.state.snapshot.files, revisionId: base },
	});
});
it("offers a readable retry for a failed read and keeps the sharing instructions", async () => {
	h.read
		.mockRejectedValueOnce(new Error("Malformed Orpc Error Response"))
		.mockRejectedValueOnce(new Error("Candidate not initialized"));
	render();
	await click("Open shared code candidate");
	expect(host.textContent).not.toContain("Malformed Orpc Error Response");
	await click("Try again");
	expect(host.textContent).toMatch(/share .*files/i);
	await click("Try again");
	expect(host.querySelector('[data-read-only="false"]')).not.toBeNull();
});
it("retains unsynced full file-map recovery and blocks editing until the copy is reviewed", async () => {
	h.room.recoverableFiles = {
		"client.js": "retained local edit",
		"server.js": "another local edit",
	};
	render();
	await click("Open shared code candidate");
	expect(JSON.parse(host.querySelector("textarea")!.value)).toEqual(
		h.room.recoverableFiles,
	);
	expect(host.querySelector('[data-read-only="true"]')).not.toBeNull();
	expect(h.room.clearRecoverableFiles).not.toHaveBeenCalled();
	await click("I have reviewed my copy; use shared code");
	expect(h.room.clearRecoverableFiles).toHaveBeenCalledOnce();
});
