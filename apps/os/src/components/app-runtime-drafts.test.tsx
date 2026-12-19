import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OsCollaborationProposal } from "@tedix/api-contract/schemas/os-collaboration";
import type {
	OsGadget,
	OsGadgetRevision,
} from "@tedix/api-contract/schemas/os-gadgets";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const collaboration = vi.hoisted(() => ({
	accept: vi.fn(),
	list: vi.fn(),
	previewBlueprintAppUpdate: vi.fn(),
	merge: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: { osWorkspaces: { collaboration, gadgets: { getCode: vi.fn() } } },
	osAppRuntimeCall: vi.fn(),
}));

vi.mock("@/components/app-runtime-sandbox", () => ({
	AppRuntimeSandbox: () => null,
}));
vi.mock("@/components/app-shared-draft-editor", () => ({
	AppSharedDraftEditor: () => null,
}));
vi.mock("@/components/app-draft-editor", () => ({
	AppDraftEditor: () => null,
}));
vi.mock("@/components/canvas-proposal-diff", () => ({
	ProposalDiff: () => null,
}));
import type { AppDraft } from "@/lib/app-runtime-drafts";
import { appRuntimeCodeQueryOptions } from "@/lib/query-options/workspace-apps";
import {
	hostWorkspaceChatDrafts,
	receiveWorkspaceChatDrafts,
} from "@/lib/workspace-chat-draft-handoff";
import { AppRuntimeDrafts } from "./app-runtime-drafts";

const manifest = { entry: "tedix:runtime/v1", capabilities: [] };
const content = {
	manifest,
	files: { "server.js": "server", "client.js": "client" },
};
const gadget: OsGadget = {
	id: "33333333-3333-4333-8333-333333333333",
	organizationId: "fictional-org",
	workspaceId: "22222222-2222-4222-8222-222222222222",
	name: "Cards",
	description: null,
	status: "active",
	currentRevisionId: "latest",
	sourceBlueprintRevisionId: null,
	createdByKind: "user",
	createdById: "builder",
	createdAt: "2026-01-01",
	updatedAt: "2026-01-01",
};
const proposal: OsCollaborationProposal = {
	id: "11111111-1111-4111-8111-111111111111",
	organizationId: gadget.organizationId,
	workspaceId: gadget.workspaceId,
	documentType: "gadget",
	documentId: gadget.id,
	baseRevisionId: "base",
	baseRevision: 1,
	status: "open",
	sourceKind: "user",
	sourceId: "builder",
	content,
	sequence: 0,
	createdByKind: "user",
	createdById: "builder",
	createdAt: "2026-01-01",
	updatedAt: "2026-01-01",
	decisionRationale: null,
	decisionEvidenceRefs: [],
	decidedByKind: null,
	decidedById: null,
	decidedAt: null,
	mergeRationale: null,
	mergeEvidenceRefs: [],
	mergedByKind: null,
	mergedById: null,
	mergedAt: null,
	resultRevisionId: null,
	resultRevision: null,
};
const revision: OsGadgetRevision = {
	id: "latest",
	organizationId: gadget.organizationId,
	gadgetId: gadget.id,
	revision: 2,
	manifest,
	sourceArtifactRef: null,
	createdByKind: "user",
	createdById: "builder",
	createdAt: "2026-01-01",
};

describe("app draft publishing", () => {
	let cleanup: (() => void) | undefined;

	afterEach(() => {
		cleanup?.();
		cleanup = undefined;
		vi.resetAllMocks();
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	function mount({
		drafts = [{ proposal, content }] as AppDraft[],
		live = { ...revision, id: "base", revision: 1 },
		sources = {} as Record<string, Record<string, string> | null>,
	} = {}) {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.useFakeTimers();
		const client = new QueryClient({
			defaultOptions: { queries: { enabled: false } },
		});
		for (const [id, files] of Object.entries(sources)) {
			client.setQueryData(
				appRuntimeCodeQueryOptions(gadget.workspaceId, gadget.id, id).queryKey,
				{
					manifest: id === live.id ? live.manifest : manifest,
					code: files && {
						revisionId: id,
						revision: id === live.id ? live.revision : proposal.baseRevision,
						filesSha256: "0".repeat(64),
						files,
						codeLength: Object.values(files).join("").length,
						createdAt: revision.createdAt,
					},
				},
			);
		}
		const view = document.createElement("div");
		const root = createRoot(view);
		collaboration.accept.mockResolvedValue({
			proposal: { ...proposal, status: "accepted" },
		});
		act(() =>
			root.render(
				<QueryClientProvider client={client}>
					<AppRuntimeDrafts
						workspaceId={gadget.workspaceId}
						gadget={gadget}
						revision={live}
						drafts={drafts}
						onMerged={() => {}}
					/>
				</QueryClientProvider>,
			),
		);
		cleanup = () => {
			act(() => root.unmount());
			client.clear();
		};
		const click = async (label: string) => {
			const button = [...view.querySelectorAll("button")].find(
				(node) => node.textContent === label,
			);
			expect(button?.disabled).toBe(false);
			await act(async () => button?.click());
		};
		return { view, click };
	}

	async function advance(ms: number) {
		await act(async () => {
			await vi.advanceTimersByTimeAsync(ms);
		});
	}

	it("offers a refresh for a sequence conflict without retrying the merge", async () => {
		const { click, view } = mount();
		collaboration.merge.mockRejectedValue(
			Object.assign(new Error("The app version changed"), { code: "CONFLICT" }),
		);

		await click("Accept and publish");
		await advance(751);

		expect(collaboration.merge).toHaveBeenCalledTimes(1);
		const alert = view.querySelector('[role="alert"]');
		expect(alert?.textContent).toContain("Click Refresh changes");
		expect(alert?.textContent).not.toContain("The app version changed");
		await click("Refresh changes");
	});

	it("points back to Publish now after transient publish retries are exhausted", async () => {
		const { click, view } = mount();
		collaboration.merge.mockRejectedValue(
			Object.assign(new Error("Internal database details"), {
				code: "SERVICE_UNAVAILABLE",
			}),
		);
		await click("Accept and publish");
		await advance(751);

		expect(collaboration.merge).toHaveBeenCalledTimes(3);
		const alert = view.querySelector('[role="alert"]');
		expect(alert?.textContent).toContain("Click Publish now to try again");
		expect(alert?.textContent).not.toContain("Internal database details");
	});

	it("offers to combine when the server cannot move the change onto the current version", async () => {
		const { click, view } = mount();
		collaboration.accept.mockRejectedValue(
			Object.assign(new Error("Proposal stale internals"), {
				code: "CONFLICT",
				data: { reason: "stale_base" },
			}),
		);
		await click("Accept and publish");
		await advance(1);

		expect(collaboration.merge).not.toHaveBeenCalled();
		expect(view.textContent).toContain(
			"Click Combine by hand to prepare it for review",
		);
		expect(view.textContent).not.toContain("Proposal stale internals");
	});

	it("names live and waiting overlaps using each draft’s starting version", async () => {
		const receive = vi.fn();
		const closeHost = hostWorkspaceChatDrafts(gadget.workspaceId, vi.fn());
		const closeReceiver = receiveWorkspaceChatDrafts(
			gadget.workspaceId,
			receive,
		);
		const base = { "client.js": "old client", "server.js": "server" };
		const other = {
			...proposal,
			id: "other",
			baseRevisionId: "other-base",
			baseRevision: 10,
		};
		const third = {
			...proposal,
			id: "third",
			baseRevisionId: "other-base",
			baseRevision: 10,
		};
		const { view, click } = mount({
			live: { ...revision, revision: 12 },
			drafts: [
				{ proposal, content },
				{
					proposal: other,
					content: {
						...content,
						files: { ...base, "client.js": "other edit" },
					},
				},
				{
					proposal: third,
					content: {
						...content,
						files: {
							...base,
							"client.js": "older client",
							"server.js": "other server",
						},
					},
				},
			],
			sources: {
				base,
				"other-base": { ...base, "client.js": "older client" },
				latest: {
					...base,
					"client.js": "published client",
					"new.txt": "published file",
				},
			},
		});
		try {
			const first = view.querySelector(`[data-app-draft="${proposal.id}"]`);
			expect(first?.textContent).toContain(
				"This change and versions published since version 1 both edited client.js.",
			);
			expect(first?.textContent).toContain("Conflicting changes");
			expect(first?.textContent).toContain("See what changed · 1 file");
			expect(first?.textContent).not.toContain("new.txt");
			expect(first?.textContent).toContain("Overlaps with change 2.");
			expect(first?.textContent).not.toContain("Overlaps with change 3.");
			expect(first?.textContent).toContain("Combine by hand");
			expect(first?.textContent).toContain("Discard");
			expect(first?.textContent).not.toContain("Accept and publish");
			await click("Ask an agent to combine them");
			expect(receive).toHaveBeenCalledWith(
				expect.stringContaining(proposal.id),
			);
		} finally {
			await act(async () => {
				closeReceiver();
				closeHost();
			});
		}
	});

	it("names the missing starting version and gives a usable next step", () => {
		const { view } = mount({ live: revision, sources: { base: null } });

		expect(view.textContent).toContain(
			"Version 1, where this change started, is unavailable.",
		);
		expect(view.textContent).toContain(
			"Open Code to make a new change on version 2",
		);
		expect(view.textContent).toContain("Discard");
		expect(view.textContent).not.toContain("Combine by hand");
	});
});
