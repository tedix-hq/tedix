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
		output: { status: "active" },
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

it.each(["unbound", "archived", "NOT_FOUND", "FORBIDDEN"])(
	"keeps the other metrics live after Reload when a sheet becomes %s",
	async (unavailableState) => {
		const binding = (slot: string) => ({
			slot,
			status: "active",
			providerId: "tedix",
			resourceType: "output",
			providerResourceId: `${slot}-output`,
		});
		const sheet = (score: number, status = "active") => ({
			output: { status },
			currentRevision: {
				content: {
					kind: "sheet",
					columns: ["Date", "Score"],
					rows: [["2026-11-20", score]],
				},
			},
		});
		let unavailable = false;
		reads.list.mockReset().mockImplementation(async () => ({
			items:
				unavailable && unavailableState === "unbound"
					? [binding("activity")]
					: [binding("snapshots"), binding("activity")],
		}));
		reads.get.mockReset().mockImplementation(async ({ outputId }) => {
			if (outputId === "activity-output") return sheet(42);
			if (!unavailable || unavailableState === "unbound") return sheet(24);
			if (unavailableState === "archived") return sheet(24, "archived");
			throw Object.assign(new Error("Restricted sheet name"), {
				code: unavailableState,
			});
		});
		const config: CatalogSurfaceConfig = {
			version: 1,
			state: {
				window: { preset: "range", from: "2026-12-01", to: "2026-12-31" },
			},
			dataSources: {
				snapshots: { slot: "snapshots" },
				activity: { slot: "activity", dateColumn: "Date" },
			},
			root: "page",
			elements: {
				page: { type: "Stack", children: ["reload", "metrics"] },
				reload: {
					type: "Button",
					label: "Reload",
					action: { kind: "refresh" },
				},
				metrics: {
					type: "MetricGrid",
					metrics: [
						{
							label: "Latest score",
							value: {
								$sheet: { source: "snapshots", op: "latest", column: "Score" },
							},
						},
						{
							label: "Items in window",
							value: {
								$sheet: {
									source: "activity",
									op: "count",
									dateFilterPath: "/window",
								},
							},
						},
						{
							label: "Total score",
							value: {
								$sheet: { source: "activity", op: "sum", column: "Score" },
							},
						},
					],
				},
			},
		};
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const host = document.createElement("div");
		const root = createRoot(host);
		const metrics = () =>
			Array.from(host.querySelectorAll('[data-slot="metric-item"]'), (item) =>
				Array.from(item.querySelectorAll("dd"), (part) => part.textContent),
			);
		const reload = async () => {
			const button = Array.from(host.querySelectorAll("button")).find(
				(candidate) => candidate.textContent === "Reload",
			);
			expect(button).toBeDefined();
			await act(async () => button?.click());
		};
		const availableMetrics = [
			["24"],
			["0", "No data in this time range."],
			["42"],
		];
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
			await vi.waitFor(() => expect(metrics()).toEqual(availableMetrics));

			unavailable = true;
			await reload();
			await vi.waitFor(() =>
				expect(metrics()).toEqual([
					[
						"Data unavailable",
						"Ask a workspace owner to check this metric’s data source, then reload the dashboard.",
					],
					...availableMetrics.slice(1),
				]),
			);
			expect(host.textContent).not.toContain("Restricted sheet name");

			unavailable = false;
			await reload();
			await vi.waitFor(() => expect(metrics()).toEqual(availableMetrics));
		} finally {
			act(() => root.unmount());
			client.clear();
		}
	},
);

it("finds its sheet by slot in a workspace larger than one resource page", async () => {
	const resource = (slot: string, index: number) => ({
		id: `resource-${index}`,
		slot,
		status: "active",
		providerId: "tedix",
		resourceType: "output",
		providerResourceId: `${slot}-output`,
	});
	// More than the list reads page by page, with the bound sheet sorted last.
	const workspace = [
		...Array.from({ length: 2100 }, (_, index) =>
			resource(`file_${index}`, index),
		),
		resource("scores", 2100),
	];
	reads.list
		.mockReset()
		.mockImplementation(
			async ({
				slots,
				limit,
				offset = 0,
			}: {
				slots?: string[];
				limit: number;
				offset?: number;
			}) => {
				const rows = workspace.filter(
					(row) => !slots || slots.includes(row.slot),
				);
				const truncated = rows.length > offset + limit;
				return {
					items: rows.slice(offset, offset + limit),
					truncated,
					nextOffset: truncated ? offset + limit : null,
				};
			},
		);
	reads.get.mockReset().mockResolvedValue({
		output: { status: "active" },
		currentRevision: {
			content: { kind: "sheet", columns: ["Score"], rows: [[42]] },
		},
	});
	const config: CatalogSurfaceConfig = {
		version: 1,
		dataSources: {
			scores: { slot: "scores" },
			ungranted: { slot: "ungranted" },
		},
		root: "metrics",
		elements: {
			metrics: {
				type: "MetricGrid",
				metrics: ["scores", "ungranted"].map((source) => ({
					label: source,
					value: { $sheet: { source, op: "latest", column: "Score" } },
				})),
			},
		},
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	const root = createRoot(host);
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
		await vi.waitFor(() =>
			expect(
				Array.from(
					host.querySelectorAll('[data-slot="metric-item"] dd:first-of-type'),
					(value) => value.textContent,
				),
			).toEqual(["42", "Data unavailable"]),
		);
		expect(reads.list.mock.calls.map(([input]) => input.slots)).toEqual([
			["scores", "ungranted"],
		]);
	} finally {
		act(() => root.unmount());
		client.clear();
	}
});
