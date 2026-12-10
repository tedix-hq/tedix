import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({ curationInbox: vi.fn() }));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		attention: {
			curationInbox: {
				queryOptions: ({ input }: { input: unknown }) => ({
					queryKey: ["attention", "curationInbox", input],
					queryFn: () => api.curationInbox(input),
				}),
			},
		},
	},
}));
import { DeckCurationInbox } from "./deck-curation-inbox";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const recipientId = "user-1";
const gadgetId = "11111111-1111-4111-8111-111111111111";
const grant = {
	tediId: "22222222-2222-4222-8222-222222222222",
	recipientId,
	gadgetId,
	enabled: true,
	examples: [],
};
const row = (id: string, subject: string, penalty?: number) => ({
	request: {
		id,
		subject,
		metadata:
			penalty === undefined
				? {}
				: {
						cardRevision: 2,
						curation: {
							schema: "tedix.deck-curation.v1",
							revision: 2,
							draftBody: null,
							status: "open",
							successorId: null,
							penalty,
							reason: "ranked lower",
							evidenceRefs: [],
							model: null,
							exampleIds: [],
						},
					},
	},
});

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	api.curationInbox.mockReset();
});
async function mount(curators: (typeof grant)[]) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<DeckCurationInbox
					recipientId={recipientId}
					curators={curators as never}
				/>
			</QueryClientProvider>,
		),
	);
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

describe("DeckCurationInbox", () => {
	it("lists the delegated inbox ranked by penalty, then shows the empty state", async () => {
		api.curationInbox.mockResolvedValue({
			items: [
				row("a", "Noisy digest", -30),
				row("b", "Approve the deploy"),
				row("c", "Slightly stale", -5),
			],
			complete: true,
			observedAt: "2026-12-10T09:00:00.000Z",
		});
		await mount([grant]);
		expect(api.curationInbox).toHaveBeenCalledWith({ recipientId, gadgetId });
		expect(
			[...host.querySelectorAll("li")].map((li) => li.textContent),
		).toEqual([
			"Approve the deploy",
			"Slightly staleRanked lower",
			"Noisy digestRanked lower",
		]);

		await act(async () => root.unmount());
		host.remove();
		api.curationInbox.mockResolvedValue({
			items: [],
			complete: true,
			observedAt: "2026-12-10T09:00:00.000Z",
		});
		await mount([grant]);
		expect(host.textContent).toContain("No open cards are waiting");
	});
});
