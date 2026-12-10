import { describe, expect, it } from "vite-plus/test";

import {
	resolvePlatformBranding,
	safeBrandingHttpUrl,
} from "../../templates/marketing/src/lib/platform-branding";

describe("marketing platform branding adapter", () => {
	it("fails soft for malformed branding", () => {
		const resolved = resolvePlatformBranding({ PLATFORM_BRANDING: "{" });
		expect(resolved.platformBranding).toEqual({});
		expect(resolved.brandCss).toBe("");
		expect(resolved.themeMode).toBe("system");
		expect(resolved.htmlClass).toBeUndefined();
	});

	it("strips CSS delimiters and rejects unsafe font and URL inputs", () => {
		const resolved = resolvePlatformBranding({
			PLATFORM_BRANDING: JSON.stringify({
				colors: { primary: "red;}body{display:none" },
				fonts: { heading: "Bad;Font" },
			}),
		});
		expect(resolved.brandCss).not.toContain("body{");
		expect(resolved.googleFontsHref).toBeNull();
		expect(safeBrandingHttpUrl("javascript:alert(1)")).toBeNull();
		expect(safeBrandingHttpUrl("https://tedix.dev/home")).toBe(
			"https://tedix.dev/home",
		);
	});
});
