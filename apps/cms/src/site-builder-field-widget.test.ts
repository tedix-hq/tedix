// The Site Builder admin's i18n module disposes its listener through import.meta.hot.
/// <reference types="vite/client" />
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import {
	createElement,
	renderToStaticMarkup,
	templateI18n,
	withTemplateI18n,
} from "./test-utils/template-react";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

import { fields } from "../templates/tedix/src/plugins/tedix-site-builder/admin";

vi.mock("emdash", () => ({ definePlugin: (plugin: unknown) => plugin }));
beforeEach(() => templateI18n.loadAndActivate({ locale: "en", messages: {} }));
afterEach(() => vi.unstubAllGlobals());

describe("native generated search text widget", () => {
	it("renders generated text collapsed and read-only without calling onChange", () => {
		const onChange = vi.fn();
		const markup = renderToStaticMarkup(
			withTemplateI18n(
				createElement(fields["derived-search-text"], {
					value: "<script>not executable</script>",
					onChange,
				} as never),
			),
		);
		expect(markup).toContain("<details>");
		expect(markup).toContain("&lt;script&gt;not executable&lt;/script&gt;");
		expect(markup).not.toMatch(
			/<(input|textarea)|contenteditable|<details open/,
		);
		expect(onChange).not.toHaveBeenCalled();
	});
});
describe("registry declarative field widget", () => {
	type InputChange = (event: { target: { value: string } }) => void;
	const require = createRequire(
		new URL("../templates/tedix/package.json", import.meta.url),
	);
	// Load the template's actual editor dependencies as test setup.
	const react: typeof import("react") = require("react");
	const { Input } =
		require("./node_modules/@cloudflare/kumo/dist/components/input.js") as {
			Input: React.ComponentType<{ onChange: InputChange }>;
		};

	it("publishes active registry metadata, resolves and renders the native JSON editor, preserving sibling values", async () => {
		const readChunk = (
			directory: string,
			prefix: string,
			extension: string,
		) => {
			const file = readdirSync(directory).find(
				(name) => name.startsWith(prefix) && name.endsWith(extension),
			);
			if (!file) throw new Error(`Installed ${prefix} chunk not found`);
			return readFileSync(`${directory}/${file}`, "utf8");
		};
		const runtime = readChunk(
			dirname(require.resolve("emdash")),
			"emdash-runtime-",
			".mjs",
		);
		const admin = readChunk(
			dirname(require.resolve("@emdash-cms/admin")),
			"App-",
			".js",
		);
		// These private functions are not exported. Execute the installed code,
		// rather than reproducing the manifest publisher or the editor in a fixture.
		const publisher = runtime.match(
			/for \(const \[pluginId, meta\] of marketplaceManifestCache\)[\s\S]+?(?=\n\t\tlet manifestTaxonomies)/,
		)?.[0];
		const resolver = admin.match(
			/function resolvePluginFieldWidget[\s\S]+?(?=\nfunction resolveEditorBylines)/,
		)?.[0];
		const renderer = admin.match(
			/function BlockKitFieldWidget[\s\S]+?(?=\n\/\/#endregion)/,
		)?.[0];
		if (!publisher || !resolver || !renderer)
			throw new Error("Installed registry editor path not found");
		const widget = {
			name: "caption",
			label: "Caption details",
			fieldTypes: ["json"],
			elements: [
				{
					type: "text_input",
					action_id: "caption",
					label: "<Caption>",
					placeholder: "Enter caption",
				},
			],
		};
		const publish = new Function(
			"marketplaceManifestCache",
			`
			const manifestPlugins = {};
			${publisher}
			return { plugins: manifestPlugins };
		`,
		);
		const meta = new Map([
			[
				"caption-plugin",
				{ version: "1.0.0", admin: { fieldWidgets: [widget] } },
			],
		]);
		const manifest = publish.call(
			{ pluginStates: new Map([["caption-plugin", "active"]]) },
			meta,
		);
		const resolveWidget = new Function(
			`${resolver}; return resolvePluginFieldWidget;`,
		)();
		const resolved = resolveWidget("caption-plugin:caption", {}, manifest);
		expect(resolved).toEqual({ type: "sandboxed", elements: widget.elements });
		expect(resolveWidget("caption-plugin:other", {}, manifest)).toBeNull();
		expect(
			resolveWidget(
				"caption-plugin:caption",
				{},
				publish.call({ pluginStates: new Map() }, new Map()),
			),
		).toBeNull();
		expect(
			resolveWidget(
				"caption-plugin:caption",
				{},
				publish.call(
					{ pluginStates: new Map([["caption-plugin", "disabled"]]) },
					meta,
				),
			),
		).toBeNull();

		let change: InputChange | undefined;
		const Widget = new Function(
			"React$1",
			"jsx",
			"jsxs",
			"Input",
			"useLingui",
			"findDarkVariantErrors",
			`${renderer}; return BlockKitFieldWidget;`,
		)(
			react,
			createElement,
			createElement,
			(props: { onChange: InputChange }) => {
				change = props.onChange;
				return createElement(Input, props);
			},
			() => ({ _: () => "" }),
			(
				(await import(
					pathToFileURL(require.resolve("@emdash-cms/blocks")).href
				)) as { findDarkVariantErrors: unknown }
			).findDarkVariantErrors,
		);
		const onChange = vi.fn();
		const markup = renderToStaticMarkup(
			createElement(Widget, {
				label: widget.label,
				elements: resolved.elements,
				value: { caption: "<script>not executable</script>", sibling: "keep" },
				onChange,
			}),
		);
		expect(markup).toContain("<input");
		expect(markup).toContain("&lt;Caption&gt;");
		expect(markup).toContain("&lt;script&gt;not executable&lt;/script&gt;");
		expect(markup).not.toContain("<script>");
		expect(onChange).not.toHaveBeenCalled();
		expect(change).toBeTypeOf("function");
		change!({ target: { value: "Updated caption" } });
		expect(onChange).toHaveBeenCalledWith({
			caption: "Updated caption",
			sibling: "keep",
		});
	});
});
