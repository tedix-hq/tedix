import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/kumo/tooltip";

const reads = vi.hoisted(() => ({ gadget: vi.fn(), output: vi.fn() }));
vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			gadgets: { get: reads.gadget },
			outputs: { get: reads.output },
		},
		osCollaborators: { list: async () => ({ collaborators: [] }) },
		osShares: {
			shares: {
				list: async () => ({ items: [] }),
				invitees: { list: vi.fn() },
			},
		},
		userSettings: { getContext: async () => null },
	},
}));

import { ItemLinks } from "./workspace-item-access";
import {
	errorText,
	inviteFailureText,
	workspaceAddress,
} from "./workspace-share-text";

it("builds the workspace address without a key", () => {
	const workspaceId = "11111111-1111-4111-8111-111111111111";
	expect(workspaceAddress("https://os.example.test", workspaceId)).toBe(
		`https://os.example.test/shared/workspace/${workspaceId}`,
	);
});

it("uses the sharing fallbacks when a request fails to reach the server", () => {
	const error = new TypeError("Failed to fetch");
	const fallback = "Couldn't save the link.";
	const email = "person@example.test";

	expect(errorText(error, fallback)).toBe(fallback);
	expect(inviteFailureText(email, error)).toBe(`Couldn't add ${email}.`);
});

it.each(["gadget", "output"] as const)(
	"shows a retryable load error when the %s read fails",
	async (type) => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const container = document.createElement("div");
		const root = createRoot(container);
		const { promise, reject } = Promise.withResolvers<never>();
		const read = reads[type];
		read
			.mockReset()
			.mockReturnValueOnce(promise)
			.mockRejectedValue(new Error("Read failed"));

		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<TooltipProvider>
							<ItemLinks
								workspaceId="workspace"
								item={{ type, id: "item" }}
								noun="item"
							/>
						</TooltipProvider>
					</QueryClientProvider>,
				);
			});
			expect(container.querySelector('[aria-label="Loading"]')).not.toBeNull();

			await act(async () => {
				reject(new Error("Read failed"));
				await vi.waitFor(() => {
					expect(
						client.getQueryCache().findAll({
							predicate: (query) => query.state.status === "error",
						}),
					).toHaveLength(1);
				});
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(container.querySelector('[aria-label="Loading"]')).toBeNull();
			const retry = container.querySelector<HTMLButtonElement>(
				'[data-slot="load-error"] > button',
			);
			expect(retry?.textContent).toBe("Retry");
			await act(async () => retry?.click());
			expect(read).toHaveBeenCalledTimes(2);
		} finally {
			act(() => root.unmount());
			client.clear();
			vi.unstubAllGlobals();
		}
	},
);
