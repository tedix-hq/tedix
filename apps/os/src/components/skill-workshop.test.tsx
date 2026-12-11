import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { SkillWorkshop } from "./skill-workshop";

const mineCandidates = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", () => ({ osApi: { skills: { mineCandidates } } }));
vi.mock("@/lib/tedi-permissions", () => ({ useCanManageTedis: () => true }));
vi.mock("@/lib/os-query-options", () => ({
	osQueryKeys: { skills: () => ["skills"] },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("finds routines for this tedi and links the drafts returned by the miner", async () => {
	mineCandidates.mockResolvedValue({
		proposed: [{ id: "inbox-draft", title: "Sort the inbox" }],
	});

	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const client = new QueryClient();

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<SkillWorkshop tediId="inbox-tedi" />
				</QueryClientProvider>,
			);
		});
		const button = container.querySelector("button");
		expect(button?.textContent).toBe("Find routines");
		expect(mineCandidates).not.toHaveBeenCalled();

		await act(async () => button?.click());

		expect(mineCandidates).toHaveBeenCalledExactlyOnceWith({
			tediId: "inbox-tedi",
		});
		await vi.waitFor(() => {
			expect(
				container.querySelector('a[href="/skills/inbox-draft"]')?.textContent,
			).toBe("Sort the inbox");
		});
	} finally {
		act(() => root.unmount());
		container.remove();
		client.clear();
	}
});
