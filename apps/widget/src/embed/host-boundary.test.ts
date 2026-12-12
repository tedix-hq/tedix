import { describe, expect, it } from "vite-plus/test";
import {
	DEFAULT_EMBEDDED_LOCALE,
	escapeEmbeddedHtml,
	normalizeEmbeddedLocale,
	resolveEmbeddedTranslation,
	normalizeEmbeddedPageContext,
	safeEmbeddedAccent,
	safeEmbeddedHostRoute,
	safeEmbeddedImageUrl,
} from "./host-boundary";

describe("embedded host boundary", () => {
	it("escapes markup and restricts branding inputs", () => {
		expect(escapeEmbeddedHtml('<img src=x onerror="steal()">')).toBe(
			"&lt;img src=x onerror=&quot;steal()&quot;&gt;",
		);
		expect(safeEmbeddedAccent("#0a7")).toBe("#0a7");
		expect(
			safeEmbeddedAccent("red; background:url(https://evil.example)"),
		).toBe("#2557d6");
		expect(safeEmbeddedImageUrl("/brand.svg", "https://customer.example")).toBe(
			"https://customer.example/brand.svg",
		);
		expect(
			safeEmbeddedImageUrl(
				"data:image/svg+xml,evil",
				"https://customer.example",
			),
		).toBeNull();
	});

	it("bounds host context without treating it as authority", () => {
		const context = normalizeEmbeddedPageContext(
			{
				pathname: "/orders?state=open",
				title: `  ${"T".repeat(250)}  `,
				sections: Array.from(
					{ length: 20 },
					(_, index) => ` Section ${index} `,
				),
				entity: { type: "order", id: "123", label: "Repair" },
				event: {
					name: "order.opened",
					metadata: { safe: true, note: "n".repeat(300), "bad key": "drop" },
				},
			},
			"/fallback",
		);
		expect(context.pathname).toBe("/orders?state=open");
		expect(context.title).toHaveLength(200);
		expect(context.sections).toHaveLength(12);
		expect(context.entity).toEqual({
			type: "order",
			id: "123",
			label: "Repair",
		});
		expect(context.event?.metadata).toEqual({
			safe: true,
			note: "n".repeat(160),
		});
	});

	it("fails closed for privileged, cross-origin, and protocol-relative routes", () => {
		const origin = "https://customer.example";
		expect(safeEmbeddedHostRoute("/orders/1?tab=work#note", origin)).toBe(
			"/orders/1?tab=work#note",
		);
		for (const value of [
			null,
			undefined,
			"",
			"null",
			"undefined",
			"https://evil.example/orders/1",
			"//evil.example/orders/1",
			"/api/admin",
			"/auth/logout",
			"/widgets/mcp",
		]) {
			expect(safeEmbeddedHostRoute(value, origin)).toBeNull();
		}
	});
});

describe("normalizeEmbeddedLocale", () => {
	it("preserves valid casing and multi-part tags", () => {
		for (const tag of ["en", "EN-us", "zh-Hans-CN"])
			expect(normalizeEmbeddedLocale(tag)).toBe(tag);
	});
	it("falls back safely for malformed host locales", () => {
		for (const value of [123, null, undefined, {}, "en_US", "   "]) {
			expect(normalizeEmbeddedLocale(value)).toBe(DEFAULT_EMBEDDED_LOCALE);
		}
		expect(
			() => new Intl.DateTimeFormat(DEFAULT_EMBEDDED_LOCALE),
		).not.toThrow();
		expect(normalizeEmbeddedLocale("en_US", "es-MX")).toBe("es-MX");
		expect(normalizeEmbeddedLocale(null, "es-MX")).toBe("es-MX");
	});
});

describe("resolveEmbeddedTranslation", () => {
	const bundles = {
		"en-US": { title: "Assistant" },
		es: { title: "Asistente" },
	};

	it("resolves exact, regional and default locales", () => {
		expect(resolveEmbeddedTranslation(bundles, "EN-us")).toEqual(
			bundles["en-US"],
		);
		expect(resolveEmbeddedTranslation(bundles, "es-MX")).toEqual(bundles.es);
		expect(resolveEmbeddedTranslation(bundles, "en_US")).toEqual(
			bundles["en-US"],
		);
		expect(resolveEmbeddedTranslation(bundles, 123 as never)).toEqual(
			bundles["en-US"],
		);
	});

	it("returns an empty bundle for missing or invalid translations", () => {
		expect(resolveEmbeddedTranslation(bundles, "de-DE")).toEqual({});
		for (const value of [null, "nope", { "en-US": "Assistant" }])
			expect(resolveEmbeddedTranslation(value, "en-US")).toEqual({});
	});
});
