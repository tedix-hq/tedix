import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

const {
	listCandidates,
	listEntityMergeHistory,
	proposeResolution,
	toastError,
} = vi.hoisted(() => ({
	listCandidates: vi.fn(),
	listEntityMergeHistory: vi.fn(),
	proposeResolution: vi.fn(),
	toastError: vi.fn(),
}));
vi.mock("@/components/kumo/toast", () => ({
	toast: { success: vi.fn(), error: toastError },
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		memoryEntities: {
			listEntityMergeHistory,
			listCandidates,
			proposeResolution,
		},
	},
}));

import { MemoryEntityMergeReview } from "./memory-entity-merge-review";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ids = {
	entity: "11111111-1111-4111-8111-111111111111",
	source: "22222222-2222-4222-8222-222222222222",
	target: "33333333-3333-4333-8333-333333333333",
};

function entity(id: string, displayName: string) {
	return {
		id,
		organizationId: "44444444-4444-4444-8444-444444444444",
		entityType: "person" as const,
		displayName,
		normalizedName: displayName.toLowerCase(),
		status: "active" as const,
		mergedIntoEntityId: null,
		version: 1,
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
	};
}

function proposal(
	status: "proposed" | "accepted",
	currentEntity: ReturnType<typeof entity> | null,
) {
	return {
		decision: {
			id: "55555555-5555-4555-8555-555555555555",
			status,
			sourceEntityId: ids.source,
			targetEntityId: ids.target,
			rationale: "Confirmed duplicate",
		},
		mention: null,
		currentEntity,
		candidateEntity: entity(ids.target, "Ada L."),
	};
}

async function renderReview(
	reviewedEntity: Parameters<typeof MemoryEntityMergeReview>[0]["entity"],
) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	onTestFinished(async () => {
		await act(async () => root.unmount());
		host.remove();
		client.clear();
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<MemoryEntityMergeReview
					entity={reviewedEntity}
					dismissed={new Set()}
					onDismiss={() => {}}
				/>
			</QueryClientProvider>,
		),
	);
	return host;
}

function proposeButton(host: ParentNode, targetName: string) {
	return host.querySelector<HTMLButtonElement>(
		`button[aria-label="Propose merge into ${targetName}"]`,
	);
}

it("announces loading and withholds merge actions until all history pages are read", async () => {
	const source = entity(ids.source, "Ada");
	const target = entity(ids.target, "Ada L.");
	const available = entity(ids.entity, "Ada Lovelace");
	const nextCursor = "next";
	const firstPage = Promise.withResolvers<{
		proposals: [];
		nextCursor: string;
	}>();
	const finalPage = Promise.withResolvers<{
		proposals: ReturnType<typeof proposal>[];
		nextCursor: null;
	}>();
	listEntityMergeHistory
		.mockReturnValueOnce(firstPage.promise)
		.mockImplementationOnce(({ cursor }: { cursor?: string }) =>
			cursor === nextCursor
				? finalPage.promise
				: Promise.reject(new Error("Unknown merge history cursor")),
		);
	listCandidates.mockResolvedValueOnce({
		candidates: [
			{ entity: target, matchedBy: "canonical", aliasId: null },
			{ entity: available, matchedBy: "canonical", aliasId: null },
		],
	});
	const host = await renderReview(source);
	const historyLoading = () =>
		host.querySelector('[role="status"][aria-label="Loading merge history"]');
	expect(historyLoading()).not.toBeNull();
	expect(
		host.querySelector(
			'[role="status"][aria-label="Loading possible duplicates"]',
		),
	).not.toBeNull();

	await act(async () => firstPage.resolve({ proposals: [], nextCursor }));
	await vi.waitFor(() => expect(historyLoading()).toBeNull());
	expect(
		host.querySelector('section[aria-label="Possible duplicates"] button'),
	).toBeNull();

	await act(async () =>
		finalPage.resolve({
			proposals: [proposal("proposed", source)],
			nextCursor: null,
		}),
	);
	await vi.waitFor(() =>
		expect(proposeButton(host, available.displayName)).not.toBeNull(),
	);
	expect(proposeButton(host, target.displayName)).toBeNull();
});

it("shows a completed merge and a readable fallback for a deleted entity", async () => {
	listEntityMergeHistory.mockResolvedValueOnce({
		proposals: [proposal("accepted", null)],
		nextCursor: null,
	});
	const host = await renderReview({
		...entity(ids.source, "Ada"),
		status: "merged",
		mergedIntoEntityId: ids.target,
	});
	await vi.waitFor(() => {
		const row = host.querySelector('section[aria-label="Merge history"] li');
		expect(row?.textContent).toContain("Merged");
		expect(row?.textContent).toContain("Deleted entity → Ada L.");
	});
	expect(host.textContent).not.toContain(ids.source);
	expect(host.textContent).not.toContain(ids.target);
});

it("offers a named merge action and explains a proposal failure without a message", async () => {
	listEntityMergeHistory.mockResolvedValueOnce({
		proposals: [],
		nextCursor: null,
	});
	listCandidates.mockResolvedValueOnce({
		candidates: [
			{
				entity: entity(ids.target, "Ada L."),
				matchedBy: "canonical",
				aliasId: null,
			},
		],
	});
	proposeResolution.mockRejectedValueOnce(new Error(""));
	const host = await renderReview(entity(ids.source, "Ada"));
	const button = await vi.waitFor(() => {
		const action = proposeButton(host, "Ada L.");
		if (!action) throw new Error("Missing merge action for Ada L.");
		return action;
	});
	expect(host.textContent).not.toContain(ids.target);
	await act(async () => button.click());
	await vi.waitFor(() =>
		expect(toastError).toHaveBeenCalledWith("Could not propose the merge", {
			description: "The request failed.",
		}),
	);
});
