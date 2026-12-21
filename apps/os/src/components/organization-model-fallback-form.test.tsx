import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { OrganizationModelFallbackForm } from "./organization-model-fallback-form";

const h = vi.hoisted(() => ({ update: vi.fn(), list: vi.fn() }));

const pendingButtons = (host: HTMLElement) =>
	Array.from(
		host.querySelectorAll('button [aria-label="Loading"]'),
		(spinner) => spinner.closest("button"),
	);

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

it("keeps saving disabled while loading and when no models qualify", async () => {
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
		const save = Array.from(host.querySelectorAll("button")).find(
			(candidate) => candidate.textContent === "Save fallback policy",
		)!;
		const loadingStatus = '[role="status"][aria-label]';
		expect(host.querySelector(loadingStatus)).not.toBeNull();
		expect(save.disabled).toBe(true);
		await act(async () => pendingCatalog.resolve(catalog));
		await vi.waitFor(() =>
			expect(host.querySelector(loadingStatus)).toBeNull(),
		);
		expect(host.textContent).toMatch(/no models.*fallback/i);
		expect(save.disabled).toBe(true);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

it("blocks a blank maximum and saves zero without losing the full fallback list", async () => {
	h.list.mockResolvedValue({ models: catalogModels() });
	h.update.mockClear().mockReturnValue(new Promise(() => {}));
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
		const save = button("Save fallback policy");
		await vi.waitFor(() => expect(save.disabled).toBe(false));
		expect(button("Add fallback for Auto").disabled).toBe(true);
		expect(button("Add fallback for Terra").disabled).toBe(false);
		expect(button("Remove Terra from Auto fallback 1").disabled).toBe(false);
		expect(button("Remove Small from Auto fallback 2").disabled).toBe(false);

		const input = host.querySelector<HTMLInputElement>('input[type="number"]')!;
		const enter = (value: string) =>
			act(async () => {
				Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)!.set!.call(input, value);
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});
		await enter("");
		expect(input.value).toBe("");
		expect(input.getAttribute("aria-invalid")).toBe("true");
		expect(save.disabled).toBe(true);
		expect(h.update).not.toHaveBeenCalled();

		await enter("0");
		expect(input.getAttribute("aria-invalid")).not.toBe("true");
		await act(async () => save.click());
		expect(h.update).toHaveBeenCalledExactlyOnceWith({
			organizationId: "example",
			metadata: {
				modelFallback: {
					version: 1,
					maxTransitions: 0,
					ladder: {
						"cloudflare/auto": ["azure-openai/terra", "workers-ai/small"],
					},
				},
			},
		});
		await vi.waitFor(() => expect(save.disabled).toBe(true));
		expect(button("Use platform default").disabled).toBe(true);
		expect(pendingButtons(host)).toEqual([save]);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

it("asks before replacing the organization's fallback lists with the platform default", async () => {
	h.list.mockResolvedValue({ models: catalogModels() });
	h.update.mockClear().mockReturnValue(new Promise(() => {}));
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
		const save = find(host, "Save fallback policy");
		await vi.waitFor(() => expect(save.disabled).toBe(false));
		await act(async () => find(host, "Use platform default").click());
		expect(h.update).not.toHaveBeenCalled();
		const dialog = document.body.querySelector<HTMLElement>(
			'[role="alertdialog"]',
		)!;
		await act(async () => find(dialog, "Use platform default").click());
		expect(h.update).toHaveBeenCalledExactlyOnceWith({
			organizationId: "example",
			metadata: { modelFallback: null },
		});
		await vi.waitFor(() => expect(save.disabled).toBe(true));
		expect(pendingButtons(host)).toEqual([find(host, "Use platform default")]);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});
