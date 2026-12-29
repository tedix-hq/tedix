import { describe, expect, test } from "bun:test";
import { createInMemoryAdapters } from "@tedix/agent-governance/in-memory";
import { buildWorkspaceBindings } from "./bindings";
import { CHAT_BINDING_DECLARATIONS } from "./chat-binding-declarations";
import type { WorkspaceDataPort } from "./data-port";
import { buildView, MAX_VIEW_BYTES } from "./views";
import type { ToolImage } from "./tool-images";

describe("workspace views", () => {
	test("a record list becomes a table the widget frame can render", () => {
		const view = buildView(
			{
				title: "Open Work",
				data: [
					{ title: "Fix login", disposition: "accepted", estimate: 3 },
					{ title: "Ship docs", disposition: "in_progress", estimate: 1 },
				],
			},
			"v1",
			"acme-unified",
		);
		expect(view.resourceUri).toBe(
			"ui://widgets/mcp-app/acme-unified/r/open-work.html",
		);
		expect(view.toolResult.layoutSpec).toMatchObject({
			elements: {
				table: {
					type: "DataTable",
					props: {
						data: { $state: "/rows" },
						columns: [
							{ field: "title", format: "text" },
							{ field: "disposition", format: "badge" },
							{ field: "estimate", format: "number" },
						],
					},
				},
			},
		});
		expect(view.toolResult.rows).toHaveLength(2);
	});

	test("the chart shown to the model as an example works, with its numbers in the layout", async () => {
		const call = CHAT_BINDING_DECLARATIONS.views
			.replaceAll("\n *", "\n")
			.match(/await env\.views\.show\(([\s\S]*?)\);\n/)?.[1];
		const input = new Function(`return (${call})`)();
		const { toolResult } = buildView(input, "v1", "acme-unified");
		expect(toolResult.layoutSpec).toMatchObject({
			elements: { chart: { type: "DataChart" } },
		});
	});

	test("skips metadata and escapes the table key as a JSON Pointer", () => {
		const rows = [{ x: 1 }];
		const { toolResult } = buildView(
			{
				title: "Report",
				summary: "One row",
				data: { title: rows, summary: rows, layoutSpec: rows, "a/b~/c": rows },
			},
			"v",
			"acme-unified",
		);
		expect(toolResult).toMatchObject({
			title: "Report",
			summary: "One row",
			"a/b~/c": rows,
			layoutSpec: {
				elements: { table: { props: { data: { $state: "/a~1b~0~1c" } } } },
			},
		});
	});

	test("duration columns stay numeric while date columns keep their format", () => {
		const view = buildView(
			{
				title: "Run details",
				data: [
					{
						timeoutMs: 3000,
						runtimeMs: 2000,
						uptime: 1000,
						startDate: "2026-12-18",
						startedAt: 1797552000000,
						updated_at: 1797552000000,
					},
				],
			},
			"v",
			"acme-unified",
		);
		expect(view.toolResult.layoutSpec).toMatchObject({
			elements: {
				table: {
					props: {
						columns: [
							{ field: "timeoutMs", format: "number" },
							{ field: "runtimeMs", format: "number" },
							{ field: "uptime", format: "number" },
							{ field: "startDate", format: "date" },
							{ field: "startedAt", format: "date" },
							{ field: "updated_at", format: "date" },
						],
					},
				},
			},
		});
	});

	test("bad input is refused with a reason the model can act on", () => {
		expect(() => buildView({ data: {} }, "v", "acme-unified")).toThrow("title");
		expect(() =>
			buildView({ title: "x", data: "text" }, "v", "acme-unified"),
		).toThrow("data");
		expect(() =>
			buildView(
				{ title: "x", data: {}, layoutSpec: { root: "a" } },
				"v",
				"acme-unified",
			),
		).toThrow("layoutSpec");
		expect(() =>
			buildView(
				{ title: "x", data: { blob: "a".repeat(MAX_VIEW_BYTES) } },
				"v",
				"acme-unified",
			),
		).toThrow("bytes");
	});

	test("caller layouts are repaired before rendering", () => {
		const layoutSpec = {
			root: "a",
			elements: {
				a: {
					type: "Text",
					props: { text: { $state: "/message" }, visible: true },
					children: ["missing"],
				},
			},
			state: { message: "Hello" },
		};
		const { toolResult } = buildView(
			{ title: "Greeting", data: {}, layoutSpec },
			"v",
			"acme-unified",
		);
		expect(toolResult.layoutSpec).toEqual({
			...layoutSpec,
			elements: {
				a: {
					type: "Text",
					props: { text: { $state: "/message" } },
					visible: true,
					children: [],
				},
			},
		});
	});

	test.each([
		[{}, /root/i],
		[{ a: { type: "UnknownWidget", props: {} } }, /elements\.a\.type/],
		[{ a: { type: "Text", props: { visible: "yes" } } }, /visible/],
		[{ a: { type: "Text", props: {}, children: {} } }, /elements\.a\.children/],
		[{ a: { type: "Stack", props: {}, children: ["a"] } }, /cycle/],
	])("refuses broken caller layouts: %s", (elements, reason) => {
		expect(() =>
			buildView(
				{ title: "Broken", data: {}, layoutSpec: { root: "a", elements } },
				"v",
				"acme-unified",
			),
		).toThrow(reason);
	});

	test("custom views use the sandboxed HTML renderer and require a text fallback", () => {
		const input = {
			title: "Meal comparison",
			html: "<main>Two daily totals</main>",
			summary: "Both people are below their logged calorie targets.",
		};
		const { resourceUri, toolResult } = buildView(input, "v", "acme-unified");
		expect(resourceUri).toBe(
			"ui://widgets/mcp-app/acme-unified/r/generated-app.html",
		);
		expect(toolResult).toEqual({
			title: input.title,
			summary: input.summary,
			generatedMcpApp: { html: input.html, renderMode: "sandboxed-html-css" },
		});
		expect(() =>
			buildView({ ...input, summary: "" }, "v", "acme-unified"),
		).toThrow("summary");
		expect(() =>
			buildView(
				{ ...input, html: "a".repeat(MAX_VIEW_BYTES) },
				"v",
				"acme-unified",
			),
		).toThrow("bytes");
		expect(
			buildView(
				{ title: "Generated app", data: { count: 2 } },
				"v",
				"acme-unified",
			).resourceUri,
		).toBe("ui://widgets/mcp-app/acme-unified/r/view-generated-app.html");
	});

	test("opts into an interactive payload without changing the historical route", () => {
		const html = '<label>Include spare <input type="checkbox"></label>';
		const { resourceUri, toolResult } = buildView(
			{
				title: "Synthetic packing",
				summary: "12 items",
				html,
				interactive: true,
			},
			"v",
			"acme-unified",
		);
		expect(resourceUri).toEndWith("/r/interactive--preview.html");
		expect(toolResult.generatedInteractivePreview).toEqual({ html });
		expect(toolResult.generatedMcpApp).toBeUndefined();
		expect(
			buildView({ title: "Interactive preview", data: {} }, "v", "acme-unified")
				.resourceUri,
		).toEndWith("/r/interactive-preview.html");
	});

	test("repairs dangling named slots and rejects a cycle through a slot", () => {
		const show = (elements: Record<string, unknown>) =>
			buildView(
				{
					title: "Synthetic report",
					data: {},
					layoutSpec: { root: "panel", elements },
				},
				"v",
				"acme-unified",
			);
		expect(() =>
			show({
				panel: { type: "Section", props: {}, slots: { header: ["panel"] } },
			}),
		).toThrow("cycle");
		expect(
			show({
				panel: { type: "Section", props: {}, slots: { header: ["missing"] } },
			}).toolResult.layoutSpec,
		).toMatchObject({ elements: { panel: { slots: { header: [] } } } });
	});

	test("pictures an app step returns are shown, JPEG as well as PNG", async () => {
		const jpeg = "/9j/4AAQSkZJRgABAQAAAQABAAD/2w==";
		const png = "iVBORw0KGgoAAAANSUhEUg==";
		const shown: ToolImage[][] = [];
		const result = {
			content: [
				{ type: "image", mimeType: "image/jpg", data: jpeg },
				// A label that does not match the bytes is not shown.
				{ type: "image", mimeType: "image/jpeg", data: png },
			],
			thumbnail: `data:image/png;base64,${png}`,
		};
		const env = buildWorkspaceBindings({
			data: {
				listAppOperations: async () => ({
					appId: "app",
					revisionId: "r",
					operations: [{ name: "photo", input: {}, effect: "read" }],
				}),
				runAppOperation: async () => ({ result }),
			} as unknown as WorkspaceDataPort,
			...createInMemoryAdapters(),
			actor: { id: "agent", kind: "tedi", organizationId: "o" },
			source: { surface: "workspace_object", traceId: "t" },
			showToolImages: (images) => shown.push(images),
		});
		const apps = env.apps as { run(input: unknown): Promise<unknown> };
		expect(await apps.run({ appId: "app", name: "photo" })).toEqual({
			result,
		});
		expect(shown).toEqual([
			[
				{ mimeType: "image/jpeg", data: jpeg },
				{ mimeType: "image/png", data: png },
			],
		]);
	});
});
