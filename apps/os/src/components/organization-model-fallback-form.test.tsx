import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { OrganizationModelFallbackForm } from "./organization-model-fallback-form";

const h = vi.hoisted(() => ({ update: vi.fn() }));

vi.mock("@/lib/api", () => ({
	osApi: {
		modelCatalog: {
			list: async () => ({
				models: [
					{ provider: "cloudflare", modelId: "auto", label: "Auto" },
					{ provider: "azure-openai", modelId: "terra", label: "Terra" },
					{ provider: "workers-ai", modelId: "small", label: "Small" },
				].map((model) => ({
					...model,
					ref: `${model.provider}/${model.modelId}`,
					lifecycle: "active",
					selectable: true,
					allowed: true,
				})),
			}),
		},
		organizations: { update: h.update },
	},
}));

it("names each Remove button, shows saving, and disables Add once every model is in the ladder", async () => {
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

		expect(button("Save fallback policy").getAttribute("aria-busy")).toBe(null);
		await act(async () => button("Save fallback policy").click());
		expect(h.update).toHaveBeenCalledTimes(1);
		await vi.waitFor(() =>
			expect(button("Save fallback policy").disabled).toBe(true),
		);
		for (const name of ["Save fallback policy", "Use platform default"]) {
			expect(button(name).disabled).toBe(true);
			expect(button(name).querySelector('[aria-label="Loading"]')).not.toBe(
				null,
			);
		}
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});
