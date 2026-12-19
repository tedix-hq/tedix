import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/kumo/tooltip";
import {
	workspaceCollaboratorsQueryOptions,
	workspacePresenceQueryOptions,
} from "@/lib/query-options/workspaces";

const reads = vi.hoisted(() => ({
	gadget: vi.fn(),
	output: vi.fn(),
	collaborators: vi.fn(async () => ({ collaborators: [] })),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			gadgets: { get: reads.gadget },
			outputs: { get: reads.output },
		},
		osCollaborators: {
			list: reads.collaborators,
			presence: vi.fn(),
			suggestPeople: vi.fn(),
		},
		osShares: {
			shares: {
				list: async () => ({ items: [] }),
				invitees: { list: vi.fn() },
			},
		},
		userSettings: { getContext: async () => null },
	},
}));

import { WorkspaceAccess } from "./workspace-access-panel";
import { ItemLinks } from "./workspace-item-access";
import {
	errorText,
	inviteFailureText,
	workspaceAddress,
} from "./workspace-share-text";

it.each([
	{ isOwner: true, displayName: "Renamed user", expected: "Robin (you)" },
	{ isOwner: true, displayName: undefined, expected: "Robin (you)" },
	{ isOwner: false, displayName: "Robin", expected: "Robin" },
])(
	"labels the owner row for $isOwner ownership and $displayName presence",
	({ isOwner, displayName, expected }) => {
		const workspaceId = "11111111-1111-4111-8111-111111111111";
		const client = new QueryClient();
		client.setQueryData(
			workspaceCollaboratorsQueryOptions(workspaceId).queryKey,
			{
				role: "build",
				isOwner,
				ownerName: "Robin",
				collaborators: [],
				links: [],
			},
		);
		if (displayName !== undefined) {
			client.setQueryData(workspacePresenceQueryOptions(workspaceId).queryKey, {
				workspaceId,
				userId: "viewer",
				displayName,
				role: isOwner ? "owner" : "build",
			});
		}
		const container = document.createElement("div");
		container.innerHTML = renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<TooltipProvider>
					<WorkspaceAccess workspaceId={workspaceId} visibility="private" />
				</TooltipProvider>
			</QueryClientProvider>,
		);
		expect(
			container.querySelector('[aria-label="People with access"] li .truncate')
				?.textContent,
		).toBe(expected);
	},
);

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

it("shows Retry instead of a partial access list when the collaborators read fails", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = document.createElement("div");
	const root = createRoot(container);
	reads.output.mockReset().mockReturnValue(new Promise(() => {}));
	reads.collaborators
		.mockReset()
		.mockRejectedValueOnce(new Error("Read failed"))
		.mockResolvedValue({ collaborators: [] });

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<TooltipProvider>
						<ItemLinks
							workspaceId="workspace"
							item={{ type: "output", id: "item" }}
							noun="file"
						/>
					</TooltipProvider>
				</QueryClientProvider>,
			);
		});
		const access = () =>
			container.querySelector('[aria-label="Who has access"]');
		await vi.waitFor(() =>
			expect(
				access()?.querySelector('[data-slot="load-error"]'),
			).not.toBeNull(),
		);
		expect(access()?.textContent).not.toContain("Nobody outside");
		await act(async () =>
			access()
				?.querySelector<HTMLButtonElement>('[data-slot="load-error"] > button')
				?.click(),
		);
		await vi.waitFor(() =>
			expect(access()?.textContent).toContain("Nobody outside"),
		);
		expect(reads.collaborators).toHaveBeenCalledTimes(2);
	} finally {
		act(() => root.unmount());
		client.clear();
		vi.unstubAllGlobals();
	}
});
