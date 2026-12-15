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
	CanvasCodeEditor: ({
		path,
		readOnly,
	}: {
		path: string;
		readOnly: boolean;
	}) => (
		<div data-code-path={path} data-read-only={readOnly}>
			Code editor
		</div>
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
		version: 1,
		organizationId: "org-example",
		workItemId,
		attemptId,
		admissionId: "33333333-3333-4333-8333-333333333333",
		repositoryId: "example",
		repositoryName: "work-example",
		baseRevision: base,
		files: [
			{ path: "client.js", blobRevision: base, bytes: 6 },
			{ path: "server.js", blobRevision: base, bytes: 6 },
		],
		selectionDigest: "b".repeat(64),
		roomName: "server-derived",
		docKey: "repo-candidate:server-derived",
		createdAt: "2026-11-03T00:00:00.000Z",
	},
	state: {
		snapshot: {
			position: { generation: 0, revision: 0 },
			canonical: { revision: 0, revisionId: base },
			files: { "client.js": "client", "server.js": "server" },
		},
		contentDigest: "c".repeat(64),
		sealed: false,
		seal: null,
	},
	writtenToRepository: false,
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
	expect(h.input).toHaveBeenLastCalledWith({
		workItemId,
		docKey: result.descriptor.docKey,
		enabled: true,
		paused: false,
		canonical: {
			text: "",
			files: result.state.snapshot.files,
			revision: 0,
			revisionId: base,
		},
	});
});
it("offers a readable retry for a failed read and keeps the sharing instructions", async () => {
	h.read
		.mockRejectedValueOnce(new Error("Malformed Orpc Error Response"))
		.mockRejectedValueOnce(new Error("Candidate not initialized"));
	render();
	await click("Open shared code candidate");
	expect(host.textContent).toContain(
		"The shared code candidate couldn't be loaded.",
	);
	expect(host.textContent).not.toContain("Malformed Orpc Error Response");
	await click("Retry");
	expect(host.textContent).toContain(
		"Ask whoever is working on this task to share the text files you need.",
	);
	await click("Retry");
	expect(host.querySelector("[data-code-path]")).not.toBeNull();
	expect(h.read).toHaveBeenCalledTimes(3);
});
it("retains unsynced full file-map recovery and blocks editing until the copy is reviewed", async () => {
	h.room.recoverableFiles = {
		"client.js": "retained local edit",
		"server.js": "another local edit",
	};
	render();
	await click("Open shared code candidate");
	expect(
		(host.querySelector("textarea") as HTMLTextAreaElement).value,
	).toContain("retained local edit");
	expect(
		(host.querySelector("textarea") as HTMLTextAreaElement).value,
	).toContain("another local edit");
	expect(
		host.querySelector("[data-read-only]")?.getAttribute("data-read-only"),
	).toBe("true");
	await click("I have reviewed my copy; use shared code");
	expect(h.room.clearRecoverableFiles).toHaveBeenCalledOnce();
});
