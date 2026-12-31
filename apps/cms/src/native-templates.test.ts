import { describe, expect, it } from "vite-plus/test";
import { TEMPLATE_SNAPSHOTS } from "./template-snapshot";
import {
	CMS_TEMPLATE_SLUGS,
	normalizeCmsTemplateSlug,
} from "./template-policy";

describe("native site scaffolds", () => {
	it("keeps marketing sample content in drafts without fabricated claims", () => {
		const seed = JSON.parse(
			TEMPLATE_SNAPSHOTS.marketing!["seed/seed.json"]!,
		) as {
			content: Record<string, { status: string; data: { title: string } }[]>;
		};
		const entries = Object.values(seed.content).flat();
		expect(entries.length).toBeGreaterThan(0);
		for (const entry of entries) {
			expect(entry.status).toBe("draft");
			expect(entry.data.title).toMatch(/^Example:/);
		}
		const content = JSON.stringify(seed.content);
		expect(content).not.toMatch(
			/Sarah Chen|Streamline|Marcus Johnson|Volt Labs|Elena Rodriguez|Nexus|80%|SOC 2|end-to-end encryption|0ms|∞|load instantly|marketing_testimonials|marketing_stats/,
		);
	});
	it.each([
		["starter", "pages"],
		["blog", "posts"],
		["portfolio", "projects"],
		["marketing", "pages"],
	] as const)(
		"ships %s with its native seed and complete presentation",
		(slug, collection) => {
			const snapshot = TEMPLATE_SNAPSHOTS[normalizeCmsTemplateSlug(slug)]!;
			const seed = JSON.parse(snapshot["seed/seed.json"]!) as {
				collections: { slug: string }[];
			};
			expect(seed.collections.some((entry) => entry.slug === collection)).toBe(
				true,
			);
			expect(JSON.parse(snapshot["package.json"]!).emdash.seed).toBe(
				"seed/seed.json",
			);
			expect(snapshot["src/layouts/Base.astro"]).toContain("EmDashHead");
			expect(snapshot["src/pages/index.astro"]).toBeTruthy();
			expect(snapshot["cms.config.mjs"]).toContain(
				"siteBuilderAuthBridgeEntrypoint",
			);
		},
	);

	// An unregistered font still builds; every public page then answers 502.
	it.each(CMS_TEMPLATE_SLUGS)("registers every font %s asks for", (slug) => {
		const snapshot = TEMPLATE_SNAPSHOTS[slug]!;
		const registered = [
			...snapshot["astro.config.mjs"]!.matchAll(/cssVariable: "([^"]+)"/g),
		].map((match) => match[1]);
		// Patches change the emdash package, whose own fonts render only when registered.
		const requested = Object.entries(snapshot)
			.filter(([path]) => !path.startsWith("patches/"))
			.flatMap(([, source]) =>
				[...source.matchAll(/<Font\s+cssVariable="([^"]+)"/g)].map(
					(match) => match[1],
				),
			);
		expect(registered).toEqual(expect.arrayContaining(requested));
	});
});
