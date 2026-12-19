import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vite-plus/test";
import type { OsCollaborationProposal } from "@tedix/api-contract/schemas/os-collaboration";

const api = vi.hoisted(() => ({
	get: vi.fn(),
	reject: vi.fn(),
	acceptEdit: vi.fn(),
	getCode: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			collaboration: { get: api.get, reject: api.reject, list: vi.fn() },
			gadgets: { getCode: api.getCode },
		},
		osAppRuntime: { acceptEdit: api.acceptEdit },
	},
}));
vi.mock("@/components/canvas-proposal-diff", () => ({
	ProposalDiff: () => null,
}));
import { WorkspaceChatAppDraft } from "./workspace-chat-app-draft";

it("waits for Accept and publishes exactly the staged sequence", async () => {
	(
		globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
	).IS_REACT_ACT_ENVIRONMENT = true;
	const draft = {
		appId: "app",
		name: "Cards",
		proposalId: "draft",
		sequence: 7,
		baseRevisionId: "base",
		files: ["client.js"],
	};
	let proposal = {
		id: "draft",
		sequence: 7,
		status: "open",
		resultRevision: null,
	} as OsCollaborationProposal;
	api.get.mockImplementation(async () => ({ proposal }));
	api.acceptEdit.mockImplementation(async () => {
		proposal = { ...proposal, status: "merged", resultRevision: 3 };
		return { revision: { revision: 3 } };
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceChatAppDraft workspaceId="workspace" draft={draft} />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Accept and publish"),
		);
		expect(api.acceptEdit).not.toHaveBeenCalled();
		expect(host.querySelectorAll("[data-app-draft-card]")).toHaveLength(1);
		const accept = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Accept and publish",
		)!;
		await act(async () => accept.click());
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Published · version 3"),
		);
		expect(api.acceptEdit).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				proposalId: "draft",
				expectedSequence: 7,
				gadgetId: "app",
			}),
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("discards only after the confirmation is accepted", async () => {
	(
		globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
	).IS_REACT_ACT_ENVIRONMENT = true;
	api.reject.mockReset();
	const draft = {
		appId: "app",
		name: "Cards",
		proposalId: "draft",
		sequence: 7,
		baseRevisionId: "base",
		files: ["client.js"],
	};
	let proposal = {
		id: "draft",
		sequence: 7,
		status: "open",
		resultRevision: null,
	} as OsCollaborationProposal;
	api.get.mockImplementation(async () => ({ proposal }));
	api.reject.mockImplementation(async () => {
		proposal = { ...proposal, status: "rejected" };
		return {};
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const button = (label: string) =>
		[...document.querySelectorAll("button")].find(
			(item) => item.textContent === label,
		);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceChatAppDraft workspaceId="workspace" draft={draft} />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => expect(button("Discard")).toBeTruthy());
		await act(async () => button("Discard")!.click());
		await vi.waitFor(() => expect(button("Discard draft")).toBeTruthy());
		expect(api.reject).not.toHaveBeenCalled();
		await act(async () => button("Discard draft")!.click());
		await vi.waitFor(() => expect(host.textContent).toContain("Discarded"));
		expect(api.reject).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ proposalId: "draft", expectedSequence: 7 }),
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("retries the failed proposal and base revision reads independently", async () => {
	(
		globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
	).IS_REACT_ACT_ENVIRONMENT = true;
	const draft = {
		appId: "app",
		name: "Cards",
		proposalId: "draft",
		sequence: 7,
		baseRevisionId: "base",
		files: ["client.js"],
	};
	api.get.mockReset().mockRejectedValue(new Error("Proposal read failed"));
	api.getCode.mockReset().mockRejectedValue(new Error("Base read failed"));
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const button = (label: string, scope: ParentNode = host) =>
		[...scope.querySelectorAll("button")].find(
			(item) => item.textContent === label,
		);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceChatAppDraft workspaceId="workspace" draft={draft} />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => expect(button("Retry")).toBeDefined());
		expect(button("Accept and publish")).toBeUndefined();
		expect(button("Discard")).toBeUndefined();

		await act(async () => button("Review")!.click());
		await vi.waitFor(() =>
			expect(host.querySelectorAll('[data-slot="load-error"]')).toHaveLength(2),
		);
		const [proposalError, baseError] = host.querySelectorAll(
			'[data-slot="load-error"]',
		);
		api.get.mockResolvedValue({
			proposal: { id: "draft", sequence: 7, status: "open" },
		});
		await act(async () => button("Retry", proposalError)!.click());
		await vi.waitFor(() => expect(button("Discard")).toBeDefined());
		expect(button("Accept and publish")).toBeDefined();
		expect(api.getCode).toHaveBeenCalledTimes(1);

		const proposalReads = api.get.mock.calls.length;
		api.getCode.mockResolvedValue({ code: { files: {} } });
		await act(async () => button("Retry", baseError)!.click());
		await vi.waitFor(() => expect(button("Retry")).toBeUndefined());
		expect(api.getCode).toHaveBeenCalledTimes(2);
		expect(api.get).toHaveBeenCalledTimes(proposalReads);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
