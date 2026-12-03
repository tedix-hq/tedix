import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { OsGadgetManifestWriteSchema } from "@tedix/api-contract/schemas/os-workspaces";
import { validateAppSource } from "@tedix/api-contract/utils/app-source-validation";
import analyticsClient from "../../../../plugins/tedix/skills/tedix-build-app/assets/analytics-dashboard/client.tsx?raw";
import analyticsManifest from "../../../../plugins/tedix/skills/tedix-build-app/assets/analytics-dashboard/manifest.json?raw";
import analyticsServer from "../../../../plugins/tedix/skills/tedix-build-app/assets/analytics-dashboard/server.ts?raw";
import declarativeManifest from "../../../../plugins/tedix/skills/tedix-build-app/assets/declarative-dashboard/manifest.json?raw";
import directoryClient from "../../../../plugins/tedix/skills/tedix-build-app/assets/operations-directory/client.tsx?raw";
import directoryManifest from "../../../../plugins/tedix/skills/tedix-build-app/assets/operations-directory/manifest.json?raw";
import directoryServer from "../../../../plugins/tedix/skills/tedix-build-app/assets/operations-directory/server.ts?raw";
import { buildAppRuntimeDocument } from "./app-runtime-host";
import { readAppRuntimeFocus } from "./app-runtime-protocol";
import { BUILTIN_GADGET_MODULES } from "./app-runtime-sdk";
import { prepareGadgetUiBundle } from "./app-runtime-ui-bundle";

function decodeDataUrl(url: string): string {
	const prefix = "data:text/javascript;base64,";
	expect(url.startsWith(prefix)).toBe(true);
	const bytes = Uint8Array.from(atob(url.slice(prefix.length)), (c) =>
		c.charCodeAt(0),
	);
	return new TextDecoder().decode(bytes);
}

describe("prepareGadgetUiBundle", () => {
	it("omits importmap when client.js uses no module imports", () => {
		const bundle = prepareGadgetUiBundle({
			"server.js": "export class App {}",
			"client.js": "document.getElementById('app').textContent = 'Plain';",
		});
		expect(bundle.importMapJson).toBeNull();
		expect(bundle.entryCode).toBe(
			"document.getElementById('app').textContent = 'Plain';",
		);
	});

	it("rewrites relative gadget modules and injects tedix:ui, tedix:charts, and tedix:icons", () => {
		const files = {
			"server.js":
				"export class App { secret() { return 'server_only_marker'; } }",
			"client.js": [
				'import { card, tile } from "tedix:ui";',
				'import { comboChart } from "tedix:charts";',
				'import { icon } from "tedix:icons";',
				'import { renderHeader } from "./header.js";',
				'import copy from "./copy.json";',
				"renderHeader(card, tile, comboChart, icon, copy);",
			].join("\n"),
			"header.js": [
				'import { tag } from "tedix:ui";',
				'import { formatLabel } from "./format.js";',
				"export function renderHeader() { return tag(formatLabel('ok')); }",
			].join("\n"),
			"format.js": "export const formatLabel = (s) => s.toUpperCase();",
			"copy.json": '{"title":"Overview</script>"}',
		};
		const bundle = prepareGadgetUiBundle(files);
		expect(bundle.importMapJson).not.toBeNull();
		// Line count of client.js must stay identical so stack line offsets match.
		expect(bundle.entryCode.split("\n").length).toBe(
			files["client.js"].split("\n").length,
		);
		expect(bundle.entryCode).toContain('"tedix-file:header.js"');
		expect(bundle.entryCode).toContain('"tedix-file:copy.json"');

		const parsed = JSON.parse(bundle.importMapJson!) as {
			imports: Record<string, string>;
		};
		expect(Object.keys(parsed.imports).sort()).toEqual([
			"tedix-file:copy.json",
			"tedix-file:format.js",
			"tedix-file:header.js",
			"tedix:charts",
			"tedix:icons",
			"tedix:ui",
		]);
		expect(parsed.imports).not.toHaveProperty("tedix-file:server.js");
		expect(decodeDataUrl(parsed.imports["tedix-file:header.js"]!)).toContain(
			'"tedix-file:format.js"',
		);
		expect(decodeDataUrl(parsed.imports["tedix-file:copy.json"]!)).toContain(
			'export default {"title":"Overview</script>"};',
		);

		const html = buildAppRuntimeDocument(files);
		expect(html).toContain('<script type="importmap">');
		expect(html).not.toContain("server_only_marker");
	});

	it("refuses to import server.js into the browser bundle", () => {
		const bundle = prepareGadgetUiBundle({
			"server.js": "export class App {}",
			"client.js": 'import { App } from "./server.js";\nconsole.log(App);',
		});
		expect(bundle.importMapJson).toBeNull();
		expect(bundle.entryCode).toContain('"./server.js"');
	});

	it("validates focus reports from running apps", () => {
		expect(
			readAppRuntimeFocus({
				focus: {
					anchor: "tab/overview",
					label: "Overview · 30d",
					context: "131 total",
				},
			}),
		).toEqual({
			anchor: "tab/overview",
			label: "Overview · 30d",
			context: "131 total",
		});
		expect(readAppRuntimeFocus({ focus: null })).toBeNull();
		expect(
			readAppRuntimeFocus({ focus: { anchor: "", label: "Bad" } }),
		).toBeUndefined();
		expect(
			readAppRuntimeFocus({
				focus: { anchor: "x".repeat(300), label: "Too long" },
			}),
		).toBeUndefined();
	});

	it("compiles and validates all shipped TSX and declarative starter blueprints", async () => {
		expect(
			OsGadgetManifestWriteSchema.safeParse(JSON.parse(declarativeManifest))
				.success,
		).toBe(true);
		expect(
			OsGadgetManifestWriteSchema.safeParse(JSON.parse(analyticsManifest))
				.success,
		).toBe(true);
		expect(
			OsGadgetManifestWriteSchema.safeParse(JSON.parse(directoryManifest))
				.success,
		).toBe(true);

		const okDryLoad = async () =>
			new Response(JSON.stringify({ valid: true }), { status: 200 });

		await validateAppSource(okDryLoad, {
			"server.ts": analyticsServer,
			"client.tsx": analyticsClient,
		});
		await validateAppSource(okDryLoad, {
			"server.ts": directoryServer,
			"client.tsx": directoryClient,
		});

		const analyticsBundle = prepareGadgetUiBundle({
			"server.ts": analyticsServer,
			"client.tsx": analyticsClient,
		});
		const map = JSON.parse(analyticsBundle.importMapJson!) as {
			imports: Record<string, string>;
		};
		expect(Object.keys(map.imports).sort()).toEqual([
			"@tedix/gadget-ui",
			"react",
			"react-dom/client",
			"react/jsx-runtime",
			"tedix:icons",
			"tedix:ui",
		]);
		expect(analyticsBundle.entryCode.split("\n").length).toBe(
			analyticsClient.split("\n").length,
		);
	});
});

type Module = Record<string, any>;

// Evaluates the injected SDK modules as the iframe's import map would, without a bundler.
function loadGadgetModules(): {
	react: Module;
	jsxRuntime: Module;
	client: Module;
	ui: Module;
} {
	const cache = new Map<string, Module>();
	const load = (spec: string): Module => {
		const cached = cache.get(spec);
		if (cached) return cached;
		const source = BUILTIN_GADGET_MODULES[spec];
		if (!source) throw new Error(`Unknown module ${spec}`);
		const moduleExports: Module = {};
		cache.set(spec, moduleExports);
		const names: string[] = [];
		const listNames = (list: string) =>
			list
				.split(",")
				.map((name) => name.trim())
				.filter(Boolean);
		const body = source
			.replace(
				/^import \{([^}]*)\} from "([^"]+)";$/gm,
				(_, list: string, from: string) =>
					`const {${list.replace(/\s+as\s+/g, ": ")}} = __load(${JSON.stringify(from)});`,
			)
			.replace(/^export \{([^}]*)\};$/gm, (_, list: string) => {
				names.push(...listNames(list));
				return "";
			})
			.replace(/^export const \{([^}]*)\}/gm, (_, list: string) => {
				names.push(...listNames(list));
				return `const {${list}}`;
			})
			.replace(
				/^export (function|const) (\w+)/gm,
				(_, kind: string, name: string) => {
					names.push(name);
					return `${kind} ${name}`;
				},
			)
			.replace(/^export default /m, "__exports.default = ");
		new Function(
			"__load",
			"__exports",
			`${body}\n${names.map((n) => `__exports.${n} = ${n};`).join("\n")}`,
		)(load, moduleExports);
		return moduleExports;
	};
	return {
		react: load("react"),
		jsxRuntime: load("react/jsx-runtime"),
		client: load("react-dom/client"),
		ui: load("@tedix/gadget-ui"),
	};
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("TSX gadget runtime DOM", () => {
	afterEach(() => {
		document.head.replaceChildren();
		document.body.replaceChildren();
	});

	it("leaves exactly one copy of every gadget-ui part after loading and repeated updates", async () => {
		const { react, jsxRuntime, client, ui } = loadGadgetModules();
		const { jsx, jsxs } = jsxRuntime;
		let finishLoading = () => {};
		function Dashboard() {
			const [loading, setLoading] = react.useState(true);
			const [tab, setTab] = react.useState("overview");
			const [range, setRange] = react.useState({ preset: "all" });
			finishLoading = () => setLoading(false);
			if (loading) return jsx(ui.Skeleton, { lines: 4 });
			return jsxs(ui.Page, {
				title: "Account",
				actions: jsxs(ui.Button, {
					onClick: () => {},
					children: [
						jsx(ui.Icon, { name: "refresh" }),
						jsx("span", { children: "Reload" }),
					],
				}),
				children: [
					jsx(ui.Tabs, {
						id: "views",
						label: "Views",
						items: [
							["overview", "Overview"],
							["items", "Items"],
						],
						value: tab,
						onChange: setTab,
					}),
					jsx(ui.DateRangeFilter, {
						label: "Window",
						presets: [
							["all", "All"],
							["30d", "30 days"],
						],
						value: range,
						allowRange: true,
						labels: { from: "From", to: "To", locale: "en-GB" },
						onChange: setRange,
					}),
					jsx(ui.Grid, {
						columns: 4,
						children: [1, 2, 3, 4].map((n) =>
							jsx(
								ui.Metric,
								{
									label: `KPI ${n}`,
									value: `${tab}:${range.preset}:${n}`,
								},
								String(n),
							),
						),
					}),
				],
			});
		}
		const container = document.createElement("div");
		document.body.append(container);
		client.createRoot(container).render(jsx(Dashboard, {}));
		expect(container.querySelectorAll(".tx-skeleton")).toHaveLength(1);

		const expectSingleCopies = () => {
			expect(container.querySelectorAll(".tx-skeleton")).toHaveLength(0);
			expect(container.querySelectorAll("main")).toHaveLength(1);
			const reload = [...container.querySelectorAll("button")].filter((b) =>
				b.textContent?.includes("Reload"),
			);
			expect(reload).toHaveLength(1);
			expect(reload[0]!.querySelectorAll("svg")).toHaveLength(1);
			expect(container.querySelectorAll('[role="tablist"]')).toHaveLength(1);
			expect(container.querySelectorAll(".tx-date-filter")).toHaveLength(1);
			expect(container.querySelectorAll(".tx-tile")).toHaveLength(4);
		};

		finishLoading();
		await flush();
		expectSingleCopies();
		const filter = container.querySelector(".tx-date-filter")!;

		(container.querySelector("#views-items") as HTMLButtonElement).click();
		await flush();
		expectSingleCopies();
		expect(
			container.querySelector("#views-items")?.getAttribute("aria-selected"),
		).toBe("true");

		const [, thirtyDays] = [...filter.querySelectorAll(".tx-segmented button")];
		(thirtyDays as HTMLButtonElement).click();
		await flush();
		expectSingleCopies();
		expect(thirtyDays?.getAttribute("aria-pressed")).toBe("true");

		// The custom range popover stays open while the chosen dates re-render the app.
		const trigger = filter.querySelector(
			".tx-date-trigger",
		) as HTMLButtonElement;
		trigger.click();
		const from = filter.querySelector('input[type="date"]') as HTMLInputElement;
		from.value = "2026-11-10";
		from.dispatchEvent(new Event("change"));
		await flush();
		expectSingleCopies();
		expect(container.querySelector(".tx-date-filter")).toBe(filter);
		expect((filter.querySelector(".tx-date-panel") as HTMLElement).hidden).toBe(
			false,
		);
		expect(trigger.textContent).toBe("From 10 Nov 2026");
		expect(trigger.classList.contains("tx-active")).toBe(true);
		expect(
			[...container.querySelectorAll(".tx-tile .tx-value")].map(
				(v) => v.textContent,
			),
		).toEqual([
			"items:range:1",
			"items:range:2",
			"items:range:3",
			"items:range:4",
		]);
	});

	it("keeps DataTable search text and focus when the parent re-renders with new rows", async () => {
		const { react, jsxRuntime, client, ui } = loadGadgetModules();
		const { jsx } = jsxRuntime;
		let addRow = () => {};
		function Directory() {
			const [rows, setRows] = react.useState([
				{ name: "Alpha" },
				{ name: "Beta" },
			]);
			addRow = () => setRows((prev: object[]) => [...prev, { name: "Alpine" }]);
			return jsx(ui.DataTable, {
				caption: "People",
				searchable: true,
				searchLabel: "Search",
				columns: [{ key: "name", label: "Name" }],
				rows,
			});
		}
		const container = document.createElement("div");
		document.body.append(container);
		client.createRoot(container).render(jsx(Directory, {}));
		const search = container.querySelector(
			'input[type="search"]',
		) as HTMLInputElement;
		search.focus();
		search.value = "alp";
		search.dispatchEvent(new Event("input"));

		addRow();
		await flush();
		expect(container.querySelector('input[type="search"]')).toBe(search);
		expect(document.activeElement).toBe(search);
		expect(search.value).toBe("alp");
		expect(
			[...container.querySelectorAll("tbody td")].map((td) => td.textContent),
		).toEqual(["Alpha", "Alpine"]);
	});

	it("swaps and removes element event listeners when handlers change", async () => {
		const { react, jsxRuntime, client } = loadGadgetModules();
		const { jsx, jsxs } = jsxRuntime;
		const clicks: number[] = [];
		const typed = vi.fn();
		let bump = () => {};
		function Counter() {
			const [n, setN] = react.useState(0);
			bump = () => setN((prev: number) => prev + 1);
			return jsxs("div", {
				children: [
					jsx("button", { onClick: () => clicks.push(n), children: "Go" }),
					jsx("input", n === 0 ? { onChange: typed } : {}),
				],
			});
		}
		const container = document.createElement("div");
		document.body.append(container);
		client.createRoot(container).render(jsx(Counter, {}));
		bump();
		await flush();
		container.querySelector("button")!.click();
		expect(clicks).toEqual([1]);
		container.querySelector("input")!.dispatchEvent(new Event("input"));
		expect(typed).not.toHaveBeenCalled();
	});
});
