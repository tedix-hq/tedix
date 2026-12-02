import { afterEach, describe, expect, it } from "vite-plus/test";
import { buildAppRuntimeDocument } from "./app-runtime-host";
import { setOrganizationTheme } from "./organization-theme";
import {
	APP_RUNTIME_COLOR_SCHEME_SCRIPT,
	APP_RUNTIME_THEME_METHOD,
	APP_RUNTIME_THEME_PLACEHOLDER,
	APP_RUNTIME_THEME_STYLE_ID,
	appRuntimeThemeCss,
	readAppRuntimeTheme,
	withAppRuntimeTheme,
} from "./app-runtime-theme";

const root = document.documentElement;
afterEach(() => {
	setOrganizationTheme(null);
	root.removeAttribute("style");
	root.removeAttribute("data-mode");
	root.removeAttribute("data-motion");
	root.classList.remove("dark");
});

describe("app runtime theme", () => {
	it("reads the OS look as plain values an app frame can use", () => {
		root.style.setProperty("--background", "#101010");
		root.style.setProperty("--foreground", "#fafafa");
		root.style.setProperty("--primary", "rgb(124, 58, 237)");
		root.style.setProperty("--font-sans", '"FT Kunst Grotesk", sans-serif');
		root.style.setProperty("--radius", "0.5rem");
		root.dataset.mode = "dark";
		root.dataset.motion = "reduced";
		const theme = readAppRuntimeTheme();
		expect(theme.mode).toBe("dark");
		expect(theme.reducedMotion).toBe(true);
		expect(theme.tokens["--tedix-font"]).toBe('"FT Kunst Grotesk", sans-serif');
		expect(theme.tokens["--font-sans"]).toBe('"FT Kunst Grotesk", sans-serif');
		expect(theme.tokens["--tedix-radius"]).toBe("0.5rem");
		expect(theme.tokens["--tedix-chart-1"]).toBeTruthy();
		expect(theme.tokens["--color-background-primary"]).toBeTruthy();
		expect(Object.keys(theme.tokens)).not.toContain("--tedix-border");
		const css = appRuntimeThemeCss(theme);
		expect(css).toContain(":root{color-scheme:dark;");
		expect(css).toContain("transition-duration:.01ms!important");
	});

	it("resolves a gadget mode override without changing the OS root element", () => {
		root.dataset.mode = "dark";
		setOrganizationTheme({
			version: 1,
			uiFont: "tedix",
			codeFont: "tedix-mono",
			light: {
				background: "#fbfbfb",
				foreground: "#171717",
				accent: "#6d28d9",
				contrast: 50,
			},
			dark: {
				background: "#09090b",
				foreground: "#fafafa",
				accent: "#a78bfa",
				contrast: 50,
			},
		});
		const darkBg = root.style.getPropertyValue("--background");
		const gadgetLight = readAppRuntimeTheme(root, "light");
		expect(gadgetLight.mode).toBe("light");
		expect(["#fbfbfb", "rgb(251, 251, 251)"]).toContain(
			gadgetLight.tokens["--tedix-bg"],
		);
		expect(root.dataset.mode).toBe("dark");
		expect(root.classList.contains("dark")).toBe(false);
		expect(root.style.getPropertyValue("--background")).toBe(darkBg);
	});

	it("fills the app document's theme slot and cannot break out of it", () => {
		const html = buildAppRuntimeDocument({ "client.js": "" });
		expect(html).toContain(APP_RUNTIME_THEME_PLACEHOLDER);
		expect(html).toContain("var(--tedix-fg,CanvasText)");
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

	it("keeps sandboxed matchMedia and prefers-color-scheme rules in sync with host mode", () => {
		const prevMatchMedia = window.matchMedia;
		const styleEl = document.createElement("style");
		styleEl.id = APP_RUNTIME_THEME_STYLE_ID;
		styleEl.textContent = ":root{color-scheme:light}";
		const appStyle = document.createElement("style");
		appStyle.textContent =
			"@media (prefers-color-scheme: dark) { body { color: white; } }";
		document.head.append(styleEl, appStyle);
		try {
			new Function(APP_RUNTIME_COLOR_SCHEME_SCRIPT)();
			const darkMql = window.matchMedia("(prefers-color-scheme: dark)");
			const changes: boolean[] = [];
			darkMql.addEventListener("change", (ev) => changes.push(ev.matches));
			expect(darkMql.matches).toBe(false);
			expect(root.dataset.mode).toBe("light");

			window.dispatchEvent(
				new MessageEvent("message", {
					source: window.parent,
					data: {
						jsonrpc: "2.0",
						method: APP_RUNTIME_THEME_METHOD,
						params: { css: ":root{color-scheme:dark}", mode: "dark" },
					},
				}),
			);
			expect(darkMql.matches).toBe(true);
			expect(root.dataset.mode).toBe("dark");
			// Tenant apps may rely on Tailwind's class-based dark: variant.
			expect(root.classList.contains("dark")).toBe(true);
			expect(changes).toEqual([true]);
		} finally {
			window.matchMedia = prevMatchMedia;
			styleEl.remove();
			appStyle.remove();
		}
	});
});
