import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { CustomProvidersDialog } from "./connections-custom-providers-dialog";

const api = vi.hoisted(() => ({ update: vi.fn(), remove: vi.fn() }));
vi.mock("@/lib/api", () => ({
	osApi: {
		connections: {
			updateProviderMetadata: api.update,
			deleteProvider: api.remove,
		},
	},
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	api.update.mockReset();
	api.remove.mockReset();
});

const providers = [
	{
		appId: "acme",
		name: "Acme",
		description: "Old",
		logoUrl: null,
		ownedByOrg: true,
	},
	{
		appId: "github",
		name: "GitHub",
		description: null,
		logoUrl: null,
		ownedByOrg: false,
	},
];

const button = (label: string) =>
	Array.from(document.querySelectorAll("button")).find(
		(el) => el.textContent === label,
	)!;

async function open() {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			<QueryClientProvider client={new QueryClient()}>
				<CustomProvidersDialog providers={providers} onClose={vi.fn()} />
			</QueryClientProvider>,
		),
	);
}

it("edits a custom provider and gives built-ins no controls", async () => {
	api.update.mockResolvedValue({ appId: "acme", success: true });
	await open();
	expect(document.body.textContent).not.toContain("GitHub");
	expect(
		Array.from(document.querySelectorAll("button")).filter(
			(el) => el.textContent === "Delete",
		),
	).toHaveLength(1);
	await act(async () => button("Edit").click());
	const input = document.querySelector<HTMLInputElement>('input[name="name"]')!;
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)!.set!.call(input, " Acme Two ");
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await act(async () => button("Save changes").click());
	expect(api.update).toHaveBeenCalledWith({
		appId: "acme",
		name: "Acme Two",
		description: "Old",
	});
});

it("deletes only after confirmation", async () => {
	api.remove.mockResolvedValue({ success: true, message: "Provider deleted" });
	await open();
	await act(async () => button("Delete").click());
	expect(api.remove).not.toHaveBeenCalled();
	await act(async () => button("Delete server").click());
	expect(api.remove).toHaveBeenCalledWith({
		appId: "acme",
		confirmDestructive: true,
	});
});
