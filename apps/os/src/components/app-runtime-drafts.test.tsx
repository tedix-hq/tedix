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
		drafts = [{ proposal, content }],
		live = { ...revision, id: "base", revision: 1 },
		sources = {},
	}: {
		drafts?: AppDraft[];
		live?: OsGadgetRevision;
		sources?: Record<string, Record<string, string> | null>;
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
		const button = (label: string) =>
			[...view.querySelectorAll("button")].find(
				(node) => node.textContent === label,
			);
		const click = async (label: string) => {
			const target = button(label);
			expect(target?.disabled).toBe(false);
			await act(async () => target?.click());
		};
		return { view, button, click };
	}

	async function failPublish(code: string, reason?: "stale_base") {
		const draft = mount();
		const request = reason ? collaboration.accept : collaboration.merge;
		request.mockRejectedValue(
			Object.assign(new Error("Internal server details"), {
				code,
				data: { reason },
			}),
		);
		await draft.click("Accept and publish");
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1_000);
		});
		return draft;
	}

	it("publishes with the sentence its author wrote, which the card shows", async () => {
		const summary = "Requests now show who approved them.";
		const { click, view } = mount({
			drafts: [{ proposal: { ...proposal, summary }, content }],
		});
		collaboration.accept.mockResolvedValue({
			proposal: { ...proposal, summary, status: "accepted" },
		});
		expect(view.textContent).toContain(summary);
		await click("Accept and publish");
		expect(collaboration.merge).toHaveBeenCalledWith(
			expect.objectContaining({ rationale: summary }),
		);
	});

	it("offers a refresh for a sequence conflict without retrying the merge", async () => {
		const { button, view } = await failPublish("CONFLICT");

		expect(collaboration.merge).toHaveBeenCalledTimes(1);
		expect(view.querySelector('[role="alert"]')?.textContent).toContain(
			"updated while you were working",
		);
		expect(button("Refresh changes")?.disabled).toBe(false);
	});

	it("points back to Publish now after transient publish retries are exhausted", async () => {
		const { button, view } = await failPublish("SERVICE_UNAVAILABLE");

		expect(collaboration.merge.mock.calls.length).toBeGreaterThan(1);
		const alert = view.querySelector('[role="alert"]');
		expect(alert?.textContent).toContain("approved but not published yet");
		expect(alert?.textContent).not.toContain("Internal server details");
		expect(button("Publish now")?.disabled).toBe(false);
	});

	it("offers to combine when the server cannot move the change onto the current version", async () => {
		const { button } = await failPublish("CONFLICT", "stale_base");

		expect(collaboration.merge).not.toHaveBeenCalled();
		expect(button("Combine by hand")?.disabled).toBe(false);
		expect(button("Accept and publish")).toBeUndefined();
	});

	it("names live and waiting overlaps using each draft’s starting version", async () => {
		const receive = vi.fn();
		const closeHost = hostWorkspaceChatDrafts(gadget.workspaceId, vi.fn());
		const closeReceiver = receiveWorkspaceChatDrafts(
			gadget.workspaceId,
			receive,
		);
		const base = { ...content.files, "client.js": "old client" };
		const otherBase = { ...base, "client.js": "older client" };
		const fromOtherBase = (
			id: string,
			files: Record<string, string>,
		): AppDraft => ({
			proposal: {
				...proposal,
				id,
				baseRevisionId: "other-base",
				baseRevision: 10,
			},
			content: { manifest, files: { ...otherBase, ...files } },
		});
		const { view, click } = mount({
			live: { ...revision, revision: 12 },
			drafts: [
				{ proposal, content },
				fromOtherBase("other", { "client.js": "other edit" }),
				fromOtherBase("third", { "server.js": "other server" }),
			],
			sources: {
				base,
				"other-base": otherBase,
				latest: {
					...base,
					"client.js": "published client",
					"new.txt": "added",
				},
			},
		});
		try {
			const first = view.querySelector(
				'[role="group"][aria-label="Suggested change 1"]',
			);
			expect(first?.textContent).toContain(
				"This change and versions published since version 1 both edited client.js.",
			);
			expect(first?.textContent).toContain("See what changed · 1 file");
			expect(first?.textContent).toContain("Overlaps with change 2.");
			expect(first?.textContent).not.toContain("Overlaps with change 3.");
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
		const { button, view } = mount({ live: revision, sources: { base: null } });

		expect(view.textContent).toContain(
			"Version 1, where this change started, is unavailable.",
		);
		expect(view.textContent).toContain(
			"Open Code to make a new change on version 2",
		);
		expect(button("Discard")?.disabled).toBe(false);
		expect(button("Combine by hand")).toBeUndefined();
	});
});
