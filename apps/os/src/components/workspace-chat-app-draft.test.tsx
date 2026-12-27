import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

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

const proposal = { id: "draft", sequence: 7, status: "open" };

async function renderDraft() {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const draft = {
		appId: "app",
		name: "Cards",
		proposalId: "draft",
		sequence: 7,
		baseRevisionId: "base",
		files: ["client.js"],
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	onTestFinished(async () => {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
		for (const mock of Object.values(api)) mock.mockReset();
	});
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<WorkspaceChatAppDraft workspaceId="workspace" draft={draft} />
			</QueryClientProvider>,
		);
	});
	return host;
}

function button(label: string, except?: HTMLButtonElement) {
	return [...document.querySelectorAll("button")].find(
		(item) => item !== except && item.textContent === label,
	);
}

it("waits for Accept and publishes exactly the staged sequence", async () => {
	api.get.mockResolvedValue({ proposal });
	api.acceptEdit.mockImplementation(async () => {
		api.get.mockResolvedValue({
			proposal: { ...proposal, status: "merged", resultRevision: 3 },
		});
	});
	const host = await renderDraft();
	const accept = await vi.waitUntil(() => button("Accept and publish"));
	expect(api.acceptEdit).not.toHaveBeenCalled();
	await act(async () => accept.click());
	await vi.waitFor(() =>
		expect(host.textContent).toMatch(/Published\D+3(?!\d)/i),
	);
	expect(api.acceptEdit).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			proposalId: "draft",
			expectedSequence: 7,
			gadgetId: "app",
		}),
	);
});

it("discards only after the confirmation is accepted", async () => {
	api.get.mockResolvedValue({ proposal });
	api.reject.mockImplementation(async () => {
		api.get.mockResolvedValue({
			proposal: { ...proposal, status: "rejected" },
		});
	});
	const host = await renderDraft();
	const discard = await vi.waitUntil(() => button("Discard"));
	await act(async () => discard.click());
	const confirm = await vi.waitUntil(() => button("Discard draft"));
	expect(api.reject).not.toHaveBeenCalled();
	await act(async () => confirm.click());
	await vi.waitFor(() => expect(host.textContent).toContain("Discarded"));
	expect(api.reject).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ proposalId: "draft", expectedSequence: 7 }),
	);
});

it("retries the failed proposal and base revision reads independently", async () => {
	api.get.mockRejectedValue(new Error("Proposal read failed"));
	api.getCode.mockRejectedValue(new Error("Base read failed"));
	await renderDraft();
	const retryProposal = await vi.waitUntil(() => button("Try again"));
	expect(button("Accept and publish")).toBeUndefined();
	expect(button("Discard")).toBeUndefined();

	await act(async () => button("See code changes")!.click());
	await vi.waitUntil(() => button("Try again", retryProposal));
	api.get.mockResolvedValue({ proposal });
	await act(async () => retryProposal.click());
	await vi.waitUntil(() => button("Discard"));
	expect(button("Accept and publish")).toBeDefined();
	expect(api.getCode).toHaveBeenCalledTimes(1);

	const proposalReads = api.get.mock.calls.length;
	const retryBase = await vi.waitUntil(() => button("Try again"));
	api.getCode.mockResolvedValue({ code: { files: {} } });
	await act(async () => retryBase.click());
	await vi.waitFor(() => expect(button("Try again")).toBeUndefined());
	expect(api.getCode).toHaveBeenCalledTimes(2);
	expect(api.get).toHaveBeenCalledTimes(proposalReads);
});
