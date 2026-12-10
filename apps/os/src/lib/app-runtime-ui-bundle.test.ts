import { expect, it } from "vite-plus/test";
import { prepareGadgetUiBundle } from "./app-runtime-ui-bundle";

it("refuses to import server.js into the browser bundle", () => {
	const bundle = prepareGadgetUiBundle({
		"server.js": "export class App {}",
		"client.js": 'import { App } from "./server.js";\nconsole.log(App);',
	});
	expect(bundle.importMapJson).toBeNull();
	expect(bundle.entryCode).toContain('"./server.js"');
});
