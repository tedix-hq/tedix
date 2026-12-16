import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
	revoke: vi.fn(),
	prepare: vi.fn(),
}));
vi.mock("@/components/kumo/sheet", async () => {
	const React = await import("react");
	const passthrough = ({ children }: any) =>
		React.createElement("div", null, children);
	const Context = React.createContext(false);
	return {
		Sheet: ({ open, children }: any) =>
			React.createElement(Context.Provider, { value: open }, children),
		SheetContent: ({ children }: any) =>
			React.useContext(Context)
				? React.createElement("div", null, children)
				: null,
		SheetDescription: passthrough,
		SheetHeader: passthrough,
		SheetTitle: passthrough,
	};
});
vi.mock("@/components/kumo/select", async () => {
	const React = await import("react");
	return {
		Select: ({ children, value, onValueChange }: any) =>
			React.createElement(
				"select",
				{ value, onChange: (e: any) => onValueChange(e.target.value) },
				children,
			),
		SelectContent: ({ children }: any) => children,
		SelectItem: ({ children, value }: any) =>
			React.createElement("option", { value }, children),
		SelectTrigger: ({ children }: any) => children,
		SelectValue: () => null,
	};
});
vi.mock("@/lib/api", () => ({
	osApi: {
		mcpGovernance: {
			prepareProviderIdentityProfile: h.prepare,
			revokeProviderIdentityProfile: h.revoke,
		},
	},
}));
vi.mock("@/lib/os-query-options", () => {
	const query = (key: string, data: unknown) => ({
		queryOptions: () => ({ queryKey: [key], queryFn: async () => data }),
		key: () => [key],
	});
	const item = (id: string, tool: string) => ({
		id,
		revokedAt: null,
		mount: {
			rootAppId: "root",
			mountedToolId: tool,
			providerId: "example",
			connectionScope: "tenant",
			connectionInstanceId: `connection-id-${id}`,
		},
		profile: { operation: "identity", selectors: [["id"]] },
	});
	return {
		osQuery: {
			mcpGovernance: {
				listProviderIdentityProfiles: query("profiles", {
					items: [item("one", "write_one"), item("two", "write_two")],
				}),
			},
			mcpServer: { previewToolScopes: query("tools", { toolScopes: {} }) },
		},
	};
});
vi.mock("@/lib/query-options/apps", () => ({
	installedAppsQueryOptions: () => ({
		queryKey: ["apps"],
		queryFn: async () => ({ data: [{ id: "root", name: "Sample app" }] }),
		initialPageParam: undefined,
		getNextPageParam: () => undefined,
	}),
}));
import { ProviderIdentityProfiles } from "./provider-identity-profiles";

let dispose: (() => void) | undefined;
afterEach(() => {
	dispose?.();
	dispose = undefined;
	vi.clearAllMocks();
});
const flush = async () => {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 30));
	});
};
function mount() {
	const node = document.createElement("div");
	document.body.append(node);
	const root = createRoot(node);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	act(() =>
		root.render(
			<QueryClientProvider client={client}>
				<ProviderIdentityProfiles canChange />
			</QueryClientProvider>,
		),
	);
	dispose = () => {
		act(() => root.unmount());
		node.remove();
		client.clear();
	};
	return node;
}
const buttons = (node: HTMLElement) => [...node.querySelectorAll("button")];

describe("account check buttons", () => {
	it("names and discloses account check details and confirms revocation", async () => {
		let finish!: () => void;
		h.revoke
			.mockRejectedValueOnce(new Error("Account check could not be revoked"))
			.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
		const node = mount();
		await flush();
		const revokes = buttons(node).filter((b) =>
			b.textContent?.includes("Revoke"),
		);
		expect(revokes.map((b) => b.textContent?.trim())).toEqual([
			"Revoke account check",
			"Revoke account check",
		]);
		const names = revokes.map((b) => b.getAttribute("aria-label"));
		expect(new Set(names).size).toBe(2);
		expect(names[0]).toContain("Sample app · Write one");
		expect(names[1]).toContain("Sample app · Write two");

		const firstRow = node.querySelector("li")!;
		expect(firstRow.textContent).toMatch(/^Sample app · Write one/);
		expect(firstRow.textContent).not.toContain("connection-id-one");
		const details = firstRow.querySelector<HTMLButtonElement>(
			'button[aria-expanded="false"]',
		)!;
		act(() => details.click());
		expect(details.getAttribute("aria-expanded")).toBe("true");
		expect(firstRow.textContent).toContain("connection-id-one");
		expect(firstRow.textContent).toContain("write_one");

		const dialog = () =>
			document.body.querySelector<HTMLElement>('[role="alertdialog"]');
		const clickDialogButton = (label: string) =>
			act(() =>
				buttons(dialog()!)
					.find((button) => button.textContent?.trim() === label)!
					.click(),
			);

		act(() => revokes[1]!.click());
		await flush();
		expect(dialog()?.textContent).toContain("Sample app · Write two");
		expect(dialog()?.textContent).not.toContain("connection-id-two");
		expect(h.revoke).not.toHaveBeenCalled();
		clickDialogButton("Cancel");
		await flush();
		expect(h.revoke).not.toHaveBeenCalled();

		act(() => revokes[1]!.click());
		await flush();
		clickDialogButton("Revoke account check");
		await flush();
		expect(h.revoke).toHaveBeenCalledTimes(1);
		expect(h.revoke).toHaveBeenCalledWith({ id: "two" });
		expect(
			dialog()?.querySelector("[data-confirm-error]")?.textContent,
		).toContain("Account check could not be revoked");

		clickDialogButton("Try again");
		await flush();
		expect(h.revoke).toHaveBeenCalledTimes(2);
		expect(h.revoke).toHaveBeenLastCalledWith({ id: "two" });
		expect(revokes.map((b) => b.getAttribute("aria-busy"))).toEqual([
			null,
			"true",
		]);
		await act(async () => finish());
		await flush();
		expect(dialog()).toBeNull();
	});

	it("never says profile on a visible button", async () => {
		h.prepare.mockResolvedValue({
			preparationId: "p",
			profileDigest: "d",
			mount: { mountedToolId: "write_one", providerId: "example" },
			probeMount: { mountedToolId: "read" },
			profile: { operation: "identity", selectors: [["id"]] },
		});
		const node = mount();
		await flush();
		act(() =>
			buttons(node)
				.find((b) => b.textContent === "Add account check")!
				.click(),
		);
		const set = (el: Element, value: string, proto: any) => {
			act(() => {
				Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
				el.dispatchEvent(
					new Event(el instanceof HTMLSelectElement ? "change" : "input", {
						bubbles: true,
					}),
				);
			});
		};
		set(node.querySelector("select")!, "root", HTMLSelectElement.prototype);
		set(
			node.querySelector("#identity-write-tool")!,
			"write_one",
			HTMLInputElement.prototype,
		);
		set(
			node.querySelector("#identity-probe-tool")!,
			"read",
			HTMLInputElement.prototype,
		);
		set(
			node.querySelector("#identity-paths")!,
			"id",
			HTMLTextAreaElement.prototype,
		);
		act(() =>
			buttons(node)
				.find((b) => b.textContent === "Review account check")!
				.click(),
		);
		await flush();
		const labels = buttons(node).map((b) => b.textContent?.trim() ?? "");
		expect(labels).toContain("Save account check");
		expect(labels.filter((l) => /profile/i.test(l))).toEqual([]);
	});
});
