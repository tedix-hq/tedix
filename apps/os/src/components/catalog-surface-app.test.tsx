import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CatalogSurfaceConfig } from "@tedix/api-contract/schemas/os-catalog-surface";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { CatalogSurfaceApp } from "./catalog-surface-app";

const reads = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn() }));

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			resources: { list: reads.list },
			outputs: { get: reads.get },
		},
	},
}));

it("shows loading and Retry at both read stages, then renders the recovered output", async () => {
	const resources = Promise.withResolvers<never>();
	const output = Promise.withResolvers<never>();
	reads.list.mockReturnValueOnce(resources.promise).mockResolvedValue({
		items: [
			{
				slot: "report",
				status: "active",
				providerId: "tedix",
				resourceType: "output",
				providerResourceId: "report-output",
			},
		],
	});
	reads.get.mockReturnValueOnce(output.promise).mockResolvedValue({
		currentRevision: {
			content: { kind: "sheet", columns: ["name"], rows: [["Recovered row"]] },
		},
	});
	const config: CatalogSurfaceConfig = {
		version: 1,
		dataSources: { report: { slot: "report" }, unbound: { slot: "optional" } },
		root: "table",
		elements: {
			table: {
				type: "DataTable",
				caption: "Report",
				data: { $sheet: { source: "report", op: "rows" } },
				columns: [{ key: "name", label: "Name" }],
			},
		},
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	const expectLoading = () => {
		expect(
			host.querySelector('[aria-label="Loading catalog data"]'),
		).not.toBeNull();
		expect(host.textContent).not.toContain("No matching rows");
	};
	const retry = async () => {
		const button = host.querySelector<HTMLButtonElement>(
			'[data-slot="load-error"] button:last-child',
		);
		expect(button?.textContent).toBe("Try again");
		expect(host.textContent).not.toContain("No matching rows");
		await act(async () => button?.click());
	};

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<CatalogSurfaceApp
						config={config}
						workspaceId="workspace"
						colorMode="light"
					/>
				</QueryClientProvider>,
			);
		});
		expectLoading();
		await act(async () => resources.reject(new Error("Resources unavailable")));
		await vi.waitFor(() =>
			expect(host.querySelector('[data-slot="load-error"]')).not.toBeNull(),
		);
		await retry();
		await vi.waitFor(() => expect(reads.get).toHaveBeenCalledTimes(1));
		expectLoading();
		await act(async () => output.reject(new Error("Output unavailable")));
		await vi.waitFor(() =>
			expect(host.querySelector('[data-slot="load-error"]')).not.toBeNull(),
		);
		await retry();
		await vi.waitFor(() => expect(host.textContent).toContain("Recovered row"));
		expect(reads.get.mock.calls.map(([input]) => input.outputId)).toEqual([
			"report-output",
			"report-output",
		]);
	} finally {
		act(() => root.unmount());
		client.clear();
	}
});
