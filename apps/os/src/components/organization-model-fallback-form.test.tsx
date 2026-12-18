import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { OrganizationModelFallbackForm } from "./organization-model-fallback-form";

const h = vi.hoisted(() => ({ update: vi.fn(), list: vi.fn() }));

const catalogModels = () =>
	[
		{ provider: "cloudflare", modelId: "auto", label: "Auto" },
		{ provider: "azure-openai", modelId: "terra", label: "Terra" },
		{ provider: "workers-ai", modelId: "small", label: "Small" },
	].map((model) => ({
		...model,
		ref: `${model.provider}/${model.modelId}`,
		lifecycle: "active",
		selectable: true,
		allowed: true,
	}));

vi.mock("@/lib/api", () => ({
	osApi: {
		modelCatalog: { list: h.list },
		organizations: { update: h.update },
	},
}));

it("shows a skeleton until the catalog loads, then explains why saving is disabled", async () => {
	const catalog = {
		models: catalogModels().map((model) => ({
			...model,
			provider: "openai",
		})),
	};
	const pendingCatalog = Promise.withResolvers<typeof catalog>();
	h.list.mockReturnValueOnce(pendingCatalog.promise);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={new QueryClient()}>
					<OrganizationModelFallbackForm
						organizationId="example"
						initialPolicy={null}
					/>
				</QueryClientProvider>,
			);
		});
		const loadingStatus =
			'[role="status"][aria-label="Loading model availability"]';
		expect(host.querySelector(loadingStatus)?.getAttribute("data-slot")).toBe(
			"skeleton",
		);
		expect(host.textContent).not.toContain("Loading model availability");
		await act(async () => pendingCatalog.resolve(catalog));
		await vi.waitFor(() =>
			expect(host.textContent).toContain(
				"No models can be used for fallback in this organization",
			),
		);
		expect(host.querySelector(loadingStatus)).toBeNull();
		const save = Array.from(host.querySelectorAll("button")).find(
			(candidate) => candidate.textContent === "Save fallback policy",
		)!;
		expect(save.disabled).toBe(true);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

it("names each Remove button, shows saving, and disables Add once every model is in the ladder", async () => {
	h.list.mockResolvedValue({ models: catalogModels() });
	h.update.mockReturnValue(new Promise(() => {}));
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const button = (name: string) =>
		Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
			(candidate) =>
				(candidate.getAttribute("aria-label") ?? candidate.textContent) ===
				name,
		)!;
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={new QueryClient()}>
					<OrganizationModelFallbackForm
						organizationId="example"
						initialPolicy={{
							version: 1,
							maxTransitions: 2,
							ladder: {
								"cloudflare/auto": ["azure-openai/terra", "workers-ai/small"],
							},
						}}
					/>
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() =>
			expect(button("Add fallback for Auto")).toBeDefined(),
		);

		const removeNames = Array.from(
			host.querySelectorAll("button"),
			(candidate) => candidate.getAttribute("aria-label") ?? "",
		).filter((name) => name.startsWith("Remove"));
		expect(removeNames).toEqual([
			"Remove Terra from Auto fallback 1",
			"Remove Small from Auto fallback 2",
		]);

		expect(button("Add fallback for Auto").disabled).toBe(true);
		expect(button("Add fallback for Terra").disabled).toBe(false);

		const spinning = (name: string) =>
			button(name).querySelector('[aria-label="Loading"]') !== null;
		expect(spinning("Save fallback policy")).toBe(false);
		await act(async () => button("Save fallback policy").click());
		expect(h.update).toHaveBeenCalledTimes(1);
		await vi.waitFor(() =>
			expect(button("Save fallback policy").disabled).toBe(true),
		);
		expect(spinning("Save fallback policy")).toBe(true);
		expect(spinning("Use platform default")).toBe(false);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

it("blocks saving a blank maximum but accepts an explicit zero", async () => {
	h.list.mockResolvedValue({ models: catalogModels() });
	h.update.mockClear().mockReturnValue(new Promise(() => {}));
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={new QueryClient()}>
					<OrganizationModelFallbackForm
						organizationId="example"
						initialPolicy={{ version: 1, maxTransitions: 2, ladder: {} }}
					/>
				</QueryClientProvider>,
			);
		});
		const input = host.querySelector<HTMLInputElement>('input[type="number"]')!;
		const save = Array.from(host.querySelectorAll("button")).find(
			(candidate) => candidate.textContent === "Save fallback policy",
		)!;
		const enter = (value: string) =>
			act(async () => {
				Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)!.set!.call(input, value);
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});
		await vi.waitFor(() => expect(save.disabled).toBe(false));

		await enter("");
		expect(input.value).toBe("");
		expect(host.textContent).toContain("Enter the maximum number of switches");
		expect(save.disabled).toBe(true);
		await act(async () => save.click());
		expect(h.update).not.toHaveBeenCalled();

		await enter("0");
		expect(host.textContent).not.toContain(
			"Enter the maximum number of switches",
		);
		expect(save.disabled).toBe(false);
		await act(async () => save.click());
		expect(h.update).toHaveBeenCalledWith({
			organizationId: "example",
			metadata: {
				modelFallback: { version: 1, maxTransitions: 0, ladder: {} },
			},
		});
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

it("asks before replacing the organization's fallback lists with the platform default", async () => {
	h.update.mockReset();
	h.update.mockReturnValue(new Promise(() => {}));
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const find = (container: ParentNode, name: string) =>
		Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
			(candidate) => candidate.textContent === name,
		)!;
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={new QueryClient()}>
					<OrganizationModelFallbackForm
						organizationId="example"
						initialPolicy={{
							version: 1,
							maxTransitions: 2,
							ladder: { "cloudflare/auto": ["azure-openai/terra"] },
						}}
					/>
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() =>
			expect(find(host, "Use platform default")).toBeDefined(),
		);

		await act(async () => find(host, "Use platform default").click());
		expect(h.update).not.toHaveBeenCalled();
		const dialog = document.body.querySelector<HTMLElement>(
			'[role="alertdialog"]',
		)!;
		expect(dialog.textContent).toContain("replaces your organization");

		await act(async () => find(dialog, "Use platform default").click());
		expect(h.update).toHaveBeenCalledTimes(1);
		expect(h.update.mock.calls[0]![0].metadata).toEqual({
			modelFallback: null,
		});
		const spinning = (button: HTMLButtonElement) =>
			button.querySelector('[aria-label="Loading"]') !== null;
		await vi.waitFor(() =>
			expect(spinning(find(host, "Use platform default"))).toBe(true),
		);
		expect(spinning(find(host, "Save fallback policy"))).toBe(false);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});
