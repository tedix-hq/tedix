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
	OS_USES_FIXTURES: false,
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
				client: { list: vi.fn(), preview: vi.fn(), create: vi.fn() },
				revoke: vi.fn(),
			},
		},
		userSettings: { getContext: async () => null },
	},
}));

import { WorkspaceAccess } from "./workspace-access-panel";
import { ItemLinks } from "./workspace-item-access";
import { inviteFailureText, workspaceAddress } from "./workspace-share-text";

it.each([
	{
		visibility: "private",
		isOwner: true,
		displayName: "Renamed user",
		expected: "Robin (you)",
	},
	{
		visibility: "private",
		isOwner: true,
		displayName: undefined,
		expected: "Robin (you)",
	},
	{
		visibility: "private",
		isOwner: false,
		displayName: "Robin",
		expected: "Robin",
	},
	{
		visibility: "org",
		isOwner: true,
		displayName: "Renamed user",
		expected: "Renamed user (you)",
	},
	{ visibility: "org", isOwner: true, displayName: undefined, expected: "You" },
	{
		visibility: "org",
		isOwner: false,
		displayName: "Guest",
		expected: "Sample team",
	},
] as const)(
	"labels the $visibility owner row for $isOwner ownership and $displayName presence",
	({ visibility, isOwner, displayName, expected }) => {
		const workspaceId = "11111111-1111-4111-8111-111111111111";
		const client = new QueryClient();
		client.setQueryData(
			workspaceCollaboratorsQueryOptions(workspaceId).queryKey,
			{
				role: "build",
				isOwner,
				ownerName: visibility === "org" ? "Sample team" : "Robin",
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
					<WorkspaceAccess workspaceId={workspaceId} visibility={visibility} />
				</TooltipProvider>
			</QueryClientProvider>,
		);
		expect(
			container.querySelector('[aria-label="People with access"] li .truncate')
				?.textContent,
		).toBe(expected);
	},
);

it.each([
	["https://example.os.tedix.dev", "https://os.tedix.dev"],
	["http://localhost:3010", "http://localhost:3010"],
])(
	"builds an invited guest's address from %s without a key",
	(origin, guestOrigin) => {
		const workspaceId = "11111111-1111-4111-8111-111111111111";
		expect(workspaceAddress(origin, workspaceId)).toBe(
			`${guestOrigin}/shared/workspace/${workspaceId}`,
		);
	},
);

it("identifies the failed invite without exposing the network error", () => {
	const error = new TypeError("Failed to fetch");
	const email = "person@example.test";
	const message = inviteFailureText(email, error);
	expect(message).toContain(email);
	expect(message).not.toContain(error.message);
});

const retryButton = (scope: Element | null) =>
	[
		...(scope?.querySelectorAll<HTMLButtonElement>(
			'[data-slot="load-error"] button',
		) ?? []),
	].find((button) => button.textContent === "Try again");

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
				await vi.waitFor(() => expect(client.isFetching()).toBe(0));
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(container.querySelector('[aria-label="Loading"]')).toBeNull();
			const retry = retryButton(container);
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
	reads.output.mockReset().mockResolvedValue({
		output: { folderPath: null },
		currentRevision: { id: "revision" },
	});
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
			expect(access()?.querySelector('[data-slot="load-error"]')).toBeTruthy(),
		);
		expect(access()?.textContent).not.toContain("Nobody outside");
		// The error can appear while a second access read still disables Retry.
		await vi.waitFor(() => expect(retryButton(access())?.disabled).toBe(false));
		await act(async () => retryButton(access())!.click());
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
