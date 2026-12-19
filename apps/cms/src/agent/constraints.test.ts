import { describe, expect, it } from "vite-plus/test";

import { TEMPLATE_SNAPSHOT_PATHS_BY_TEMPLATE } from "../template-snapshot-paths";

import { isPathEditable, isPathLocked } from "./constraints";
import { normalizeCmsTemplateSlug } from "../template-policy";

describe("template-aware CMS constraints", () => {
	it("keeps the default Tedix theme surface editable", () => {
		expect(isPathEditable("src/layouts/Custom.astro", "tedix")).toBe(true);
		expect(isPathEditable("src/styles/tokens.css", "tedix")).toBe(true);
		expect(isPathEditable("src/layouts/Base.astro", "tedix")).toBe(true);
	});

	it("leaves marketing presentation site-owned while preserving infrastructure", () => {
		for (const path of [
			"src/layouts/Base.astro",
			"src/styles/tokens.css",
			"src/components/blocks/Hero.astro",
			"src/components/blocks/future/NewBlock.astro",
		]) {
			expect(isPathLocked(path, "marketing"), path).toBe(false);
			expect(isPathEditable(path, "marketing"), path).toBe(true);
		}
		expect(isPathLocked("src/lib/platform-branding.ts", "marketing")).toBe(
			true,
		);
		expect(isPathLocked("cms.config.mjs", "marketing")).toBe(true);
		expect(isPathEditable("src/theme-source.json", "marketing")).toBe(true);
		expect(isPathEditable("src/i18n/strings.ts", "marketing")).toBe(true);
		expect(isPathEditable("src/pages/[slug].astro", "marketing")).toBe(true);
		expect(isPathLocked("src/pages/[slug].astro", "marketing")).toBe(false);
	});

	it("rejects unknown template metadata before choosing a policy", () => {
		expect(() => normalizeCmsTemplateSlug("unknown")).toThrow(
			"Unknown CMS template",
		);
		expect(normalizeCmsTemplateSlug(" portfolio ")).toBe("portfolio");
		expect(normalizeCmsTemplateSlug(undefined)).toBe("tedix");
	});

	it("keeps generated snapshots in parity with the template policy", () => {
		const marketingPaths = TEMPLATE_SNAPSHOT_PATHS_BY_TEMPLATE.marketing;
		const tedixPaths = TEMPLATE_SNAPSHOT_PATHS_BY_TEMPLATE.tedix;
		for (const path of [
			"UPSTREAM.md",
			"cms.config.mjs",
			"src/components/PageView.astro",
			"src/components/blocks/CTA.astro",
			"src/components/blocks/Contact.astro",
			"src/components/blocks/Features.astro",
			"src/components/blocks/Hero.astro",
			"src/components/blocks/Logos.astro",
			"src/components/blocks/Split.astro",
			"src/components/blocks/Text.astro",
		]) {
			expect(marketingPaths, path).toContain(path);
			expect(tedixPaths, path).not.toContain(path);
		}
		expect(marketingPaths).toContain("src/lib/platform-branding.ts");
		expect(tedixPaths).toContain("src/lib/platform-branding.ts");
		expect(marketingPaths).toContain("src/pages/[slug].astro");
		for (const path of [
			"src/layouts/BaseMarketing.astro",
			"src/pages/kontakt.astro",
			"src/components/blocks/Prose.astro",
		]) {
			expect(marketingPaths, path).not.toContain(path);
		}
	});

	it("rejects traversal and ambiguous paths before directory checks", () => {
		for (const path of [
			"src/pages/../worker.ts",
			"src/pages//index.astro",
			"./src/pages/index.astro",
			"",
		]) {
			expect(isPathEditable(path, "marketing"), path).toBe(false);
		}
	});
});
