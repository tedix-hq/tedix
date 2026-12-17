import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const {
	listCandidates,
	listEntityMergeHistory,
	proposeResolution,
	toastError,
} = vi.hoisted(() => ({
	listCandidates: vi.fn().mockResolvedValue({ candidates: [] }),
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

import { osQuery } from "@/lib/os-query-options";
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
	n: number,
	status: "proposed" | "accepted" | "rejected",
	currentEntity: ReturnType<typeof entity> | null,
	candidateEntity: ReturnType<typeof entity> | null,
) {
	return {
		decision: {
			id: `55555555-5555-4555-8555-55555555555${n}`,
			status,
			sourceEntityId: ids.source,
			targetEntityId: ids.target,
			rationale: `Reason ${n}`,
		},
		mention: null,
		currentEntity,
		candidateEntity,
	};
}

it("shows skeleton rows in both pending sections without exposing the entity ID", async () => {
	listCandidates.mockReturnValueOnce(Promise.withResolvers<never>().promise);
	listEntityMergeHistory.mockReturnValueOnce(
		Promise.withResolvers<never>().promise,
	);
	const host = document.createElement("div");
	const root = createRoot(host);
	const client = new QueryClient();
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<MemoryEntityMergeReview
						entity={{
							...entity(ids.entity, "Ada"),
							entityType: "person",
							status: "active",
						}}
						dismissed={new Set()}
						onDismiss={() => {}}
					/>
				</QueryClientProvider>,
			),
		);
		for (const section of ["Possible duplicates", "Merge history"]) {
			expect(
				host.querySelectorAll(
					`section[aria-label="${section}"] [data-slot="skeleton"]`,
				),
			).toHaveLength(2);
		}
		expect(host.textContent).not.toContain(ids.entity);
		expect(host.textContent).not.toMatch(
			/Checking for possible duplicates|Loading merge history/,
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
});

it("waits for the final history page before showing eligible duplicates", async () => {
	const source = entity(ids.source, "Ada");
	const target = entity(ids.target, "Ada L.");
	const available = entity(ids.entity, "Ada Lovelace");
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
		.mockReturnValueOnce(finalPage.promise);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	client.setQueryData(
		osQuery.memoryEntities.listCandidates.queryOptions({
			input: {
				surface: source.normalizedName,
				entityType: source.entityType,
				limit: 25,
			},
		}).queryKey,
		{
			candidates: [
				{ entity: target, matchedBy: "canonical", aliasId: null },
				{ entity: available, matchedBy: "canonical", aliasId: null },
			],
		},
	);
	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<MemoryEntityMergeReview
						entity={source}
						dismissed={new Set()}
						onDismiss={() => {}}
					/>
				</QueryClientProvider>,
			),
		);
		const duplicates = host.querySelector(
			'section[aria-label="Possible duplicates"]',
		);
		const proposeButton = (name: string) =>
			duplicates?.querySelector(
				`button[aria-label="Propose merge into ${name}"]`,
			);
		const expectLoading = () => {
			expect(duplicates?.querySelector('[role="status"]')).toBeTruthy();
			expect(proposeButton(target.displayName)).toBeNull();
			expect(proposeButton(available.displayName)).toBeNull();
		};
		expectLoading();

		await act(async () =>
			firstPage.resolve({ proposals: [], nextCursor: "next" }),
		);
		await vi.waitFor(() =>
			expect(listEntityMergeHistory).toHaveBeenLastCalledWith(
				expect.objectContaining({ cursor: "next" }),
				expect.anything(),
			),
		);
		expectLoading();

		await act(async () =>
			finalPage.resolve({
				proposals: [proposal(1, "proposed", source, target)],
				nextCursor: null,
			}),
		);
		await vi.waitFor(() =>
			expect(proposeButton(available.displayName)).toBeTruthy(),
		);
		expect(proposeButton(target.displayName)).toBeNull();
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
});

it("shows readable merge statuses and 'Deleted entity' for entities that no longer load", async () => {
	listEntityMergeHistory.mockResolvedValue({
		proposals: [
			proposal(
				1,
				"proposed",
				entity(ids.source, "Ada"),
				entity(ids.target, "Ada L."),
			),
			proposal(
				2,
				"accepted",
				entity(ids.source, "Grace"),
				entity(ids.target, "Grace H."),
			),
			proposal(3, "rejected", null, null),
		],
		nextCursor: null,
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<MemoryEntityMergeReview
						entity={{ ...entity(ids.entity, "Ada"), status: "merged" } as never}
						dismissed={new Set()}
						onDismiss={() => {}}
					/>
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(() => {
			expect(
				host.querySelectorAll("section[aria-label='Merge history'] li"),
			).toHaveLength(3);
		});
		const rows = [
			...host.querySelectorAll("section[aria-label='Merge history'] li"),
		].map((row) => row.textContent);
		expect(rows[0]).toContain("Proposed");
		expect(rows[1]).toContain("Merged");
		expect(rows[2]).toContain("Rejected");
		expect(rows[2]).toContain("Deleted entity → Deleted entity");
		expect(host.textContent).not.toContain(ids.source);
		expect(host.textContent).not.toContain(ids.target);
		expect(host.textContent).not.toMatch(/accepted|\bproposed\b|\brejected\b/);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		client.clear();
	}
});

it("shows only the match reason and plain failure text when a merge proposal fails without a message", async () => {
	listEntityMergeHistory.mockResolvedValue({ proposals: [], nextCursor: null });
	listCandidates.mockResolvedValueOnce({
		candidates: [
			{ entity: entity(ids.target, "Ada L."), matchedBy: "canonical" },
		],
	});
	proposeResolution.mockRejectedValueOnce(new Error(""));
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<MemoryEntityMergeReview
						entity={entity(ids.entity, "Ada") as never}
						dismissed={new Set()}
						onDismiss={() => {}}
					/>
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(() => {
			expect(host.textContent).toContain("Exact name");
		});
		expect(host.textContent).not.toContain(ids.target);
		const button = [...host.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("Propose merge into this entity"),
		);
		await act(async () => button?.click());
		await vi.waitFor(() => expect(toastError).toHaveBeenCalled());
		expect(toastError).toHaveBeenCalledWith("Could not propose the merge", {
			description: "The request failed.",
		});
	} finally {
		await act(async () => root.unmount());
		host.remove();
		client.clear();
	}
});
