import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { AddMcpServerDialog } from "./connections-add-mcp-dialog";

const api = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@/lib/api", () => ({
	osApi: { connections: { createProviderFromMcp: api.create } },
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	api.create.mockReset();
});

async function open() {
	const client = new QueryClient();
	const invalidate = vi.spyOn(client, "invalidateQueries");
	const onClose = vi.fn();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<AddMcpServerDialog onClose={onClose} />
			</QueryClientProvider>,
		),
	);
	return { invalidate, onClose };
}

async function submit(url: string, name: string) {
	for (const [field, value] of [
		["mcpEndpointUrl", url],
		["name", name],
	] as const) {
		const input = document.querySelector<HTMLInputElement>(
			`input[name="${field}"]`,
		)!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	}
	const add = Array.from(document.querySelectorAll("button")).find(
		(el) => el.textContent === "Add server",
	)!;
	await act(async () => add.click());
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 20));
	});
}

const errorText = () =>
	document.querySelector("[data-add-mcp-error]")?.textContent ?? "";

it("creates the provider, refreshes the list and closes", async () => {
	api.create.mockResolvedValue({ appId: "acme" });
	const { invalidate, onClose } = await open();
	await submit(" https://acme.test/mcp ", " Acme ");
	expect(api.create).toHaveBeenCalledWith({
		mcpEndpointUrl: "https://acme.test/mcp",
		name: "Acme",
		connectionType: "oauth",
	});
	expect(invalidate).toHaveBeenCalled();
	expect(onClose).toHaveBeenCalled();
});

it("explains missing OAuth metadata", async () => {
	api.create.mockRejectedValue(
		new Error(
			"Unable to fetch OAuth protected resource metadata: https://acme.test -> 404",
		),
	);
	const { onClose } = await open();
	await submit("https://acme.test/mcp", "Acme");
	expect(errorText()).toContain("does not publish OAuth metadata");
	expect(onClose).not.toHaveBeenCalled();
});

it("explains missing dynamic client registration support", async () => {
	api.create.mockRejectedValue(
		new Error(
			"Provider acme would use Dynamic Client Registration, which is deprecated.",
		),
	);
	await open();
	await submit("https://acme.test/mcp", "Acme");
	expect(errorText()).toContain("Dynamic Client Registration");
	expect(errorText()).toContain("exception");
});
