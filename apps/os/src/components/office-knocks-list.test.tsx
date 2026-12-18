import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { Knocks } from "./office-knocks-list";

const { readRoster, readReply } = vi.hoisted(() => ({
	readRoster: vi.fn(),
	readReply: vi.fn(),
}));

const requestedAt = "2026-01-01T12:00:00Z";
const rows = [
	{ id: "needs-review", subject: "Review the plan" },
	{ id: "answered", subject: "Confirm the date" },
].map((request) => ({
	request: {
		...request,
		requestedAt,
		metadata: { schema: "tedix.decision-capture.v1" },
	},
	effectiveState: "open",
	responseCount: 0,
}));

vi.mock("@/lib/query-options/work-operations", () => ({
	workOfficeKnocksQueryOptions: () => ({
		queryKey: ["knocks"],
		queryFn: async () => ({ data: rows }),
	}),
	workUrgentInteractionsQueryOptions: () => ({
		queryKey: ["urgent"],
		queryFn: async () => ({ data: [] }),
	}),
	workInteractionDetailQueryOptions: (id: string) => ({
		queryKey: ["reply", id],
		queryFn: () => readReply(id),
	}),
}));

vi.mock("@/lib/query-options/tedis", () => ({
	tediRosterQueryOptions: () => ({
		queryKey: ["roster"],
		queryFn: readRoster,
	}),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it.each(["roster", "reply"] as const)(
	"keeps both request lists visible when the %s fails and while retrying it",
	async (failedRead) => {
		const roster = { data: [{ id: "tedi", displayName: "Riley" }] };
		const noDraft = { latestDraft: null };
		const retriedReply = Promise.withResolvers<typeof noDraft>();
		const retriedRoster = Promise.withResolvers<typeof roster>();
		const readReview = vi.fn().mockResolvedValue(noDraft);
		readRoster.mockReset().mockResolvedValue(roster);
		readReply.mockReset().mockImplementation(async (id: string) =>
			id === "needs-review"
				? readReview()
				: {
						latestDraft: {
							id: "draft",
							body: "Confirmed",
							delivery: "auto",
							drafterId: "tedi",
						},
					},
		);
		if (failedRead === "roster") {
			readRoster
				.mockRejectedValueOnce(new Error("Roster unavailable"))
				.mockReturnValueOnce(retriedRoster.promise);
		} else {
			readReview
				.mockRejectedValueOnce(new Error("Reply unavailable"))
				.mockReturnValueOnce(retriedReply.promise);
		}
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		const expectRows = () => {
			expect(
				container.querySelector('[aria-label="Needs you"]')?.textContent,
			).toContain("Review the plan");
			expect(
				container.querySelector('[aria-labelledby="office-answered-title"] li')
					?.textContent,
			).toContain("Confirm the date");
		};

		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<Knocks since={requestedAt} />
					</QueryClientProvider>,
				);
			});
			const alert = await vi.waitFor(() => {
				expectRows();
				const alert = container.querySelector('[role="alert"]');
				expect(alert?.textContent).toContain(
					failedRead === "roster"
						? "Couldn't load tedi names"
						: "Couldn't load a request's reply",
				);
				return alert!;
			});
			expect(container.textContent).toContain(
				failedRead === "roster" ? "Your chief of staff" : "Riley",
			);
			const retry = Array.from(alert.querySelectorAll("button")).find(
				(button) => button.textContent === "Retry",
			);
			expect(retry).toBeDefined();
			await act(async () => retry?.click());
			expectRows();
			expect(readRoster).toHaveBeenCalledTimes(failedRead === "roster" ? 2 : 1);
			expect(readReply.mock.calls).toEqual(
				failedRead === "reply"
					? [["needs-review"], ["answered"], ["needs-review"]]
					: [["needs-review"], ["answered"]],
			);
			await act(async () => {
				retriedRoster.resolve(roster);
				retriedReply.resolve(noDraft);
			});
			await vi.waitFor(() => {
				expect(container.querySelector('[role="alert"]')).toBeNull();
				expect(container.textContent).toContain("Riley");
				expectRows();
			});
		} finally {
			await act(async () => root.unmount());
			container.remove();
			client.clear();
		}
	},
);
