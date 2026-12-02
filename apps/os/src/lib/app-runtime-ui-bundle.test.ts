import { describe, expect, it } from "vite-plus/test";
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
