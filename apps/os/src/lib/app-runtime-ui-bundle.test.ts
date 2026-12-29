import { expect, it } from "vite-plus/test";
import { standaloneAppRuntimeDocument } from "./app-runtime-document";
import { prepareGadgetUiBundle } from "./app-runtime-ui-bundle";

it("refuses to import server.js into the browser bundle", () => {
	const bundle = prepareGadgetUiBundle({
		"server.js": "export class App {}",
		"client.js":
			'import "./server";import { App } from "./server.js";\nconsole.log(App);',
	});
	expect(bundle.importMapJson).toBeNull();
	expect(bundle.entryCode).toContain('"./server.js"');
});

it("links compact imports through re-exports without rewriting displayed examples", () => {
	const example = `const example = 'import x from "./example.js"';`;
	const bundle = prepareGadgetUiBundle({
		"client.js": example + "\n" + 'import{x}from"./bridge.js";console.log(x)',
		"bridge.js": 'export{x}from/* local */"./helper.js";',
		"helper.ts": "export const x:number=42;",
		"example.js": "throw Error()",
	});
	expect(bundle.entryCode.split("\n")).toEqual([
		example,
		'import{x}from"tedix-file:bridge.js";console.log(x)',
	]);
	const { imports } = JSON.parse(bundle.importMapJson!);
	expect(Object.keys(imports).sort()).toEqual([
		"tedix-file:bridge.js",
		"tedix-file:helper.js",
	]);
	expect(atob(imports["tedix-file:bridge.js"].split(",")[1])).toContain(
		'"tedix-file:helper.js"',
	);
});

it("sends every app that names a module to the compiler", () => {
	for (const client of [
		'import{ui}from"tedix:ui"',
		'import "./setup.js";',
		"import { ui } from // the kit\n 'tedix:ui';",
		'export*from/* local */"./helper.js"',
		'const all=[...import("tedix:icons")]',
	])
		expect(standaloneAppRuntimeDocument({ "client.js": client })).toBeNull();
	expect(standaloneAppRuntimeDocument({ "client.tsx": "" })).toBeNull();
	// The Slides editor names an arrow's ends like this.
	expect(
		standaloneAppRuntimeDocument({
			"client.js": 'for(const e of["from","to"]);',
		}),
	).toContain('["from","to"]');
});
