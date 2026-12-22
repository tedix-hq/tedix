import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ActivityFeedItemSchema } from "@tedix/api-contract/schemas/os-activity-feed";
import { ResolvedWorkEvidenceSchema } from "@tedix/api-contract/schemas/work-evidence";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
	listEvidence: vi.fn(),
	previewEvidence: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ osApi: { workItems: api } }));
import { FeedOutcomePreview } from "./feed-outcome-preview";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const workId = "11111111-1111-4111-8111-111111111111";
const evidenceId = "22222222-2222-4222-8222-222222222222";
const source = `/work/items/${workId}`;
const dataUrl = "data:image/png;base64,aGVsbG8=";
const available = {
	status: "available",
	canonicalUri: "artifact://pine/chart",
	mediaType: "image/png",
	digest: "sha256:pine",
	text: "",
	imageDataUrl: dataUrl,
	truncated: false,
};
const imageRow = ResolvedWorkEvidenceSchema.parse({
	id: evidenceId,
	orgId: workId,
	workItemId: workId,
	attemptId: null,
	claimKey: "chart",
	kind: "artifact",
	uri: "artifact://pine/chart",
	digest: null,
	mediaType: "image/png",
	label: null,
	disposition: "accepted",
	submittedByType: "user",
	submittedById: "pine-user",
	submittedBySessionId: null,
	submittedAt: "2026-10-21T09:00:00Z",
	reviewedByType: null,
	reviewedById: null,
	reviewedBySessionId: null,
	reviewedAt: null,
	reviewReason: null,
	version: 1,
	metadata: {},
	reference: {
		kind: "artifact",
		status: "available",
		canonicalUri: "artifact://pine/chart",
		artifactId: "pine-chart",
		digest: "sha256:pine",
		mediaType: "image/png",
		reason: null,
		bundleDigestKind: "bytes",
	},
});
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let client: QueryClient;

beforeEach(() => {
	api.listEvidence
		.mockReset()
		.mockResolvedValue({ data: [imageRow], nextCursor: null });
	api.previewEvidence.mockReset().mockResolvedValue(available);
	client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
	host.remove();
});
async function mount(overrides = {}) {
	const item = ActivityFeedItemSchema.parse({
		id: "pine-result",
		actor: "Pine worker",
		sentence: "The chart is ready.",
		source,
		projectId: null,
		tediId: null,
		workItemId: workId,
		kind: "result",
		classId: "result",
		importance: "normal",
		at: "2026-10-21T09:00:00Z",
		dueAt: null,
		needsAction: false,
		stalled: false,
		done: true,
		explanation: "Completed chart",
		reactions: [],
		attachment: {
			title: "Delivery chart",
			summary: "Delivery dates by supplier.",
		},
		...overrides,
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<FeedOutcomePreview item={item} />
			</QueryClientProvider>,
		),
	);
}
async function waitForPreview(check: () => void) {
	await vi.waitFor(async () => {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		check();
	});
}
async function expectNoPreview() {
	await waitForPreview(() =>
		expect(host.querySelector('[role="status"]')?.textContent).toMatch(
			/unavailable|no preview/i,
		),
	);
	expect(host.querySelector("img")).toBeNull();
}
it("does not embed rejected, superseded, unavailable, legacy or external evidence", async () => {
	api.listEvidence.mockResolvedValue({
		data: [
			{ ...imageRow, disposition: "rejected", label: "Rejected secret" },
			{ ...imageRow, disposition: "superseded", label: "Superseded secret" },
			{
				...imageRow,
				reference: { ...imageRow.reference, status: "unavailable" },
			},
			{
				...imageRow,
				reference: { ...imageRow.reference, status: "unverified_legacy" },
			},
			{
				...imageRow,
				uri: "https://outside.example/image.png",
				reference: {
					kind: "external_https",
					status: "unverified",
					href: "https://outside.example/image.png",
					digest: null,
					reason: "unverified_external",
				},
			},
		],
		nextCursor: "more",
	});
	await mount();
	await expectNoPreview();
	expect(api.previewEvidence).not.toHaveBeenCalled();
	expect(host.innerHTML).not.toMatch(
		/outside\.example|Rejected secret|Superseded secret/,
	);
});
it.each([
	{
		status: "external",
		href: "https://outside.example/image.png",
		trust: "unverified_external",
	},
	{ ...available, imageDataUrl: undefined },
])(
	"does not embed a $status preview without canonical image bytes",
	async (preview) => {
		api.previewEvidence.mockResolvedValue(preview);
		await mount();
		await expectNoPreview();
		expect(api.previewEvidence).toHaveBeenCalled();
	},
);
it("keeps evidence from another attempt out of a result post", async () => {
	api.listEvidence.mockResolvedValue({
		data: [{ ...imageRow, attemptId: evidenceId }],
		nextCursor: null,
	});
	await mount({ id: "attempt:" + workId });
	await expectNoPreview();
	expect(api.previewEvidence).not.toHaveBeenCalled();
});
it("keeps a loaded preview unchanged while records refetch", async () => {
	await mount();
	await waitForPreview(() =>
		expect(host.querySelector("img")?.getAttribute("src")).toBe(dataUrl),
	);
	api.listEvidence.mockReturnValue(new Promise(() => {}));
	api.previewEvidence.mockReturnValue(new Promise(() => {}));
	await act(async () => {
		void client.invalidateQueries();
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	expect(client.isFetching()).toBeGreaterThan(0);
	expect(host.querySelector('[role="status"]')).toBeNull();
	expect(host.querySelector("img")?.getAttribute("src")).toBe(dataUrl);
});
