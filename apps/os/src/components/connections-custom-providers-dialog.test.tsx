import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
	updateProviderMetadata: vi.fn(async () => ({})),
	deleteProvider: vi.fn(async () => ({})),
}));

vi.mock("@/lib/api", () => ({ osApi: { connections: api } }));
vi.mock("@/lib/os-query-options", () => ({
	osQueryKeys: { connections: () => ["test-connections"] },
}));
vi.mock("@/lib/query-options/connections", () => ({
	connectionProvidersQueryOptions: () => ({
		queryKey: ["test-connections", "providers"],
		queryFn: async () => ({
			data: [
				// No account is connected to either: the list must not need one.
				{
					appId: "custom",
					name: "Acme server",
					description: null,
					logoUrl: null,
					ownedByOrg: true,
				},
				{
					appId: "built-in",
					name: "Gmail",
					description: null,
					logoUrl: null,
					ownedByOrg: false,
				},
			],
		}),
	}),
}));

import { ManageCustomServers } from "./connections-custom-providers-dialog";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

const settle = () =>
	act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
const button = (label: string) => {
	const found = [...document.querySelectorAll("button")].find(
		(item) =>
			(item.getAttribute("aria-label") ?? item.textContent?.trim()) === label,
	);
	if (!found) throw new Error(`No button "${label}"`);
	return found;
};
const click = async (label: string) => {
	await act(async () => button(label).click());
	await settle();
};

it("edits and, after confirming, deletes a custom server with no account; built-in services get no controls", async () => {
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	cleanups.push(async () => {
		await act(async () => root.unmount());
		container.remove();
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={new QueryClient()}>
				<ManageCustomServers />
			</QueryClientProvider>,
		),
	);
	await settle();
	await click("Manage custom servers");
	expect(document.body.textContent).not.toContain("Gmail");
	expect(() => button("Delete Gmail")).toThrow();

	await click("Edit Acme server");
	await click("Save changes");
	expect(api.updateProviderMetadata).toHaveBeenCalledWith({
		appId: "custom",
		name: "Acme server",
		description: "",
		logo: null,
	});

	await click("Delete Acme server");
	expect(api.deleteProvider).not.toHaveBeenCalled();
	await click("Delete server");
	expect(api.deleteProvider).toHaveBeenCalledWith({
		appId: "custom",
		confirmDestructive: true,
	});
});
