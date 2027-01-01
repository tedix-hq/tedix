import assert from "node:assert/strict";
import type {
	CatalogSheetAggregation,
	CatalogSurfaceConfig,
} from "@tedix/api-contract/schemas/os-catalog-surface";
import { chromium } from "playwright";
import { installFixtureEditor } from "./doc-editor-tabs";
import { startFixtureServer } from "./fixture-server";

const sheet = (
	op: CatalogSheetAggregation["$sheet"]["op"],
	options: Omit<CatalogSheetAggregation["$sheet"], "source" | "op"> = {},
): CatalogSheetAggregation => ({ $sheet: { source: "sales", op, ...options } });
const dashboardConfig = (slot: string): CatalogSurfaceConfig => ({
	version: 1,
	dataSources: { sales: { slot, dateColumn: "Date" } },
	state: {
		window: { preset: "range", from: "2026-12-01", to: "2026-12-03" },
	},
	root: "dashboard",
	elements: {
		dashboard: {
			type: "Stack",
			children: ["reload", "metrics", "chart", "list"],
		},
		reload: { type: "Button", label: "Reload", action: { kind: "refresh" } },
		metrics: {
			type: "MetricGrid",
			metrics: [
				{ label: "Rows", value: sheet("count") },
				{ label: "Total", value: sheet("sum", { column: "Amount" }) },
				{ label: "Average", value: sheet("avg", { column: "Amount" }) },
				{ label: "Latest", value: sheet("latest", { column: "Amount" }) },
				{
					label: "In date range",
					value: sheet("count", { dateFilterPath: "/window" }),
				},
			],
		},
		chart: {
			type: "Chart",
			label: "Daily amounts",
			categories: sheet("series", { column: "__categories__" }),
			series: [
				{ name: "Amount", values: sheet("series", { column: "Amount" }) },
			],
		},
		list: {
			type: "DataTable",
			caption: "Sales rows",
			data: sheet("rows"),
			columns: [
				{ key: "Date", label: "Date" },
				{ key: "Amount", label: "Amount", format: "number" },
			],
		},
	},
});

const server = await startFixtureServer();
try {
	const browser = await chromium.launch();
	try {
		const context = await browser.newContext({ reducedMotion: "reduce" });
		const page = await context.newPage();
		const source = await context.newPage();
		const rpc = async (method: string, input: unknown) => {
			const response = await page.request.post(
				`${server.origin}/api/rpc/${method}`,
				{
					data: { json: input },
				},
			);
			assert(response.ok(), `${method}: ${await response.text()}`);
			return (await response.json()).json;
		};
		const { workspace } = await rpc("osWorkspaces/workspaces/create", {
			name: "Dashboard column rename",
			visibility: "private",
		});
		const workspaceId: string = workspace.id;
		const { output } = await rpc("osWorkspaces/outputs/create", {
			workspaceId,
			kind: "sheet",
			title: "Sales",
			content: {
				kind: "sheet",
				columns: ["Date", "Amount"],
				rows: [
					["2026-12-01", 0],
					["2026-12-02", 4],
					["2026-12-03", 8],
					["2026-12-04", 12],
				],
			},
		});
		await installFixtureEditor(rpc, workspaceId, output.id, "sheet");
		const { items }: { items: { providerResourceId: string; slot: string }[] } =
			await rpc("osWorkspaces/resources/list", { workspaceId });
		const slot = items.find(
			({ providerResourceId }) => providerResourceId === output.id,
		)?.slot;
		assert(slot);
		const { gadget } = await rpc("osWorkspaces/gadgets/create", {
			workspaceId,
			name: "Sales dashboard",
		});
		await rpc("osWorkspaces/gadgets/revise", {
			workspaceId,
			gadgetId: gadget.id,
			manifest: {
				entry: "tedix:app/catalog",
				capabilities: [],
				config: dashboardConfig(slot),
			},
		});

		const workspaceUrl = `${server.origin}/workspace/${workspaceId}`;
		await source.goto(
			`${workspaceUrl}?workpiece=output%3A${output.id}&pane=workpiece`,
		);
		const editor = source
			.frameLocator('iframe[title]:not([title=""])')
			.first()
			.frameLocator("iframe");
		await editor.locator("#formula:enabled").waitFor();
		const rename = async (letter: string, from: string, to: string) => {
			await editor
				.locator("thead th")
				.filter({ hasText: `${letter} · ${from}` })
				.click({ button: "right" });
			await editor.getByRole("menuitem", { name: "Rename column" }).click();
			const input = editor.getByRole("textbox", { name: "Column title" });
			await input.fill(to);
			const saving = source.waitForResponse(
				(response) =>
					response.url().endsWith("/api/rpc/osWorkspaces/outputs/patch") &&
					response.ok(),
			);
			await input.press("Enter");
			await saving;
			const { currentRevision } = await rpc("osWorkspaces/outputs/get", {
				outputId: output.id,
			});
			assert(currentRevision.content.columns.includes(to));
		};

		const dashboard = page.locator("[data-catalog-surface]");
		const figure = (name: string) =>
			dashboard.locator('[data-slot="metric-item"]').filter({
				has: page.locator("dt").getByText(name, { exact: true }),
			});
		const chart = dashboard.getByRole("region", { name: "Daily amounts" });
		const list = dashboard.getByRole("table");
		const reload = () =>
			dashboard.getByRole("button", { name: "Reload", exact: true }).click();
		const missing = async (label: string, column: string) => {
			const message = dashboard
				.locator('[data-slot="alert"]')
				.filter({ hasText: label })
				.getByText(`Reconnect “${column}”.`, { exact: false });
			await message.waitFor();
			assert(
				await message.evaluate((node) => {
					const bounds = node.getBoundingClientRect();
					return (
						bounds.left >= 0 &&
						bounds.right <= innerWidth &&
						node.scrollWidth <= node.clientWidth
					);
				}),
				`${label} reconnection message fits the viewport`,
			);
		};
		const value = (label: string, text: string) =>
			figure(label).locator("dd").getByText(text, { exact: true }).waitFor();
		const healthy = async () => {
			await Promise.all([
				value("Rows", "4"),
				value("Total", "24"),
				value("Average", "6"),
				value("Latest", "12"),
				value("In date range", "3"),
				chart.locator("svg").waitFor(),
				list.getByRole("cell", { name: "0", exact: true }).waitFor(),
			]);
		};
		for (const width of [1280, 375]) {
			await page.setViewportSize({ width, height: 900 });
			await page.goto(
				`${workspaceUrl}?workpiece=gadget%3A${gadget.id}&pane=workpiece`,
			);
			await healthy();
			await rename("B", "Amount", "Cost");
			await reload();
			for (const label of ["Total", "Average", "Latest"]) {
				await value(label, "Data unavailable");
				assert.match(await figure(label).innerText(), /Reconnect “Amount”/);
			}
			await missing("Daily amounts", "Amount");
			await missing("Sales rows", "Amount");
			assert.equal(await chart.count(), 0);
			assert.equal(await list.count(), 0);
			await value("Rows", "4");
			await value("In date range", "3");

			await rename("B", "Cost", "Amount");
			await rename("A", "Date", "Booked");
			await reload();
			await value("In date range", "Data unavailable");
			assert.match(
				await figure("In date range").innerText(),
				/Reconnect “Date”/,
			);
			await missing("Daily amounts", "Date");
			await missing("Sales rows", "Date");
			await value("Rows", "4");
			await value("Total", "24");
			await rename("A", "Booked", "Date");
			await reload();
			await healthy();
			console.log(
				`PASS at ${width}px: Sheet renames, Reload, missing amount and date bindings, and recovery.`,
			);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
