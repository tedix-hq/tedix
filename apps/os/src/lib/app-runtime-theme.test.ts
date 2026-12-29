import { expect, it } from "vite-plus/test";
import { buildAppRuntimeDocument } from "./build-app-runtime-document";
import {
	APP_RUNTIME_THEME_PLACEHOLDER,
	withAppRuntimeTheme,
} from "./app-runtime-theme";

it("fills the app document's theme slot and cannot break out of it", () => {
	const html = buildAppRuntimeDocument({ "client.js": "" });
	expect(html).toContain(APP_RUNTIME_THEME_PLACEHOLDER);
	const themed = withAppRuntimeTheme(html, {
		mode: "light",
		reducedMotion: false,
		tokens: { "--tedix-bg": "red;}</style><script>alert(1)</script>" },
	});
	expect(themed).not.toContain(APP_RUNTIME_THEME_PLACEHOLDER);
	expect(themed).toContain(
		'<style id="tedix-theme">:root{color-scheme:light;--tedix-bg:red/style',
	);
	expect(themed).not.toContain("<script>alert(1)");
});
