import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { fetchOsExportImage, inlineOsExportImages } from "./os-export-images";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("export image boundary", () => {
	it("inlines public HTTPS raster bytes without forwarding credentials", async () => {
		const fetcher = vi.fn().mockResolvedValue(
			new Response("raster", {
				headers: { "content-type": "image/jpeg; charset=binary" },
			}),
		);
		vi.stubGlobal("fetch", fetcher);
		expect(
			await fetchOsExportImage(
				"https://tedix.dev/images/founders/example.jpeg",
			),
		).toBe("data:image/jpeg;base64,cmFzdGVy");
		const init = fetcher.mock.calls[0]![1];
		expect(init.redirect).toBe("manual");
		expect(init.signal).toBeInstanceOf(AbortSignal);
		expect(new Headers(init.headers).has("authorization")).toBe(false);
		expect(new Headers(init.headers).has("cookie")).toBe(false);
	});
	it.each([
		"http://example.com/a.png",
		"https://127.0.0.1/a.png",
		"https://[::1]/a.png",
		"https://169.254.169.254/a",
		"https://api.tedix.dev/a",
		"https://foo.tedix.dev/a",
		"https://user:pass@example.com/a",
	])("blocks %s before fetching", async (url) => {
		const fetcher = vi.fn();
		vi.stubGlobal("fetch", fetcher);
		await expect(fetchOsExportImage(url)).rejects.toThrow();
		expect(fetcher).not.toHaveBeenCalled();
	});
	it.each([
		"https://localhost/a",
		"http://example.com/a",
		"https://api.tedix.dev/a",
	])("guards redirect to %s", async (url) => {
		const fetcher = vi
			.fn()
			.mockResolvedValue(
				new Response(null, { status: 302, headers: { location: url } }),
			);
		vi.stubGlobal("fetch", fetcher);
		await expect(fetchOsExportImage("https://example.com/a")).rejects.toThrow();
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
	it.each([true, false])(
		"caps bytes with declared length %s",
		async (declared) => {
			vi.stubGlobal(
				"fetch",
				vi.fn().mockResolvedValue(
					new Response(new Uint8Array(10 * 1024 * 1024 + 1), {
						headers: {
							"content-type": "image/png",
							...(declared ? { "content-length": "10485761" } : {}),
						},
					}),
				),
			);
			await expect(fetchOsExportImage("https://example.com/a")).rejects.toThrow(
				/10 MB/,
			);
		},
	);
	it("applies the caller's larger limit", async () => {
		const bytes = 11 * 1000 * 1000;
		vi.stubGlobal(
			"fetch",
			vi.fn().mockImplementation(
				async () =>
					new Response(new Uint8Array(bytes), {
						headers: { "content-type": "image/png" },
					}),
			),
		);
		const limit = 12 * 1024 * 1024;
		expect(await fetchOsExportImage("https://example.com/a", limit)).toMatch(
			/^data:image\/png;base64,/,
		);
		await expect(
			fetchOsExportImage("https://example.com/a", 8 * 1024 * 1024),
		).rejects.toThrow(/8 MB/);
	});
});

it.each([
	"body",
	'<svg onload="alert(1)"/>',
	"<svg><script>alert(1)</script></svg>",
	'<svg><image href="https://example.org/a.png"/></svg>',
	'<svg><style>@import "https://example.org/a.css";</style></svg>',
	'<svg><rect fill="url(https://example.org/a.svg)"/></svg>',
])("rejects active or externally referenced SVG: %s", async (svg) => {
	vi.stubGlobal(
		"fetch",
		vi
			.fn()
			.mockResolvedValue(
				new Response(svg, { headers: { "content-type": "image/svg+xml" } }),
			),
	);
	await expect(
		fetchOsExportImage("https://example.org/logo.svg"),
	).rejects.toThrow("self-contained");
});

describe("inline export image validation", () => {
	const document = (src: string) => ({
		kind: "document" as const,
		blocks: [],
		richText: {
			type: "doc" as const,
			content: [{ type: "image", attrs: { src } }],
		},
	});

	it.each([
		'<svg onload="alert(1)"/>',
		"<svg><script>alert(1)</script></svg>",
		'<svg><image href="https://example.org/a.png"/></svg>',
		'<svg><rect fill="url(https://example.org/a.svg)"/></svg>',
		'<!-- Logo --><!DOCTYPE svg [<!ENTITY x "value">]><svg/>',
	])("rejects embedded active SVG: %s", async (svg) => {
		for (const source of [
			`data:image/svg+xml;base64,${btoa(svg)}`,
			`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
		]) {
			await expect(inlineOsExportImages(document(source))).rejects.toThrow(
				"self-contained",
			);
		}
	});

	it.each([
		String.raw`<svg><style>rect { fill: u\72l(https://example.org/a.svg); }</style><rect/></svg>`,
		String.raw`<svg><style>@\69mport 'https://example.org/a.css';</style></svg>`,
		'<svg><rect style="fill: &#117;rl(https://example.org/a.svg)"/></svg>',
	])(
		"rejects obfuscated CSS references in inline and fetched SVG: %s",
		async (svg) => {
			const fetcher = vi
				.fn()
				.mockImplementation(
					async () =>
						new Response(svg, { headers: { "content-type": "image/svg+xml" } }),
				);
			vi.stubGlobal("fetch", fetcher);
			for (const source of [
				`data:image/svg+xml;base64,${btoa(svg)}`,
				`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
				"https://example.org/logo.svg",
			]) {
				await expect(inlineOsExportImages(document(source))).rejects.toThrow(
					"self-contained",
				);
			}
			expect(fetcher).toHaveBeenCalledTimes(1);
		},
	);

	it("refuses an SVG of nothing but comments without stalling", async () => {
		const svg = `${"<!---->".repeat(28)}x`;
		const started = performance.now();
		await expect(
			inlineOsExportImages(document(`data:image/svg+xml,${svg}`)),
		).rejects.toThrow("self-contained");
		// Each further comment doubled the time; 28 took about two seconds.
		expect(performance.now() - started).toBeLessThan(1_000);
	});

	it.each([
		'<?xml version="1.0" encoding="UTF-8"?>\n<!-- Created with Inkscape -->\n<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h10v10z"/></svg>',
		'\uFEFF<?xml version="1.0"?>\n<!-- Creator -->\n<!-- Source -->\n<svg/>',
		"<!-- Logo -->\n<svg/>",
		'<svg><defs><linearGradient id="paint"/></defs><rect fill="url(#paint)"/></svg>',
		`<svg><style>rect { fill: url( '#paint' ); }</style><defs><linearGradient id="paint"/></defs><rect style="filter: url(&quot;#blur&quot;)"/><filter id="blur"/></svg>`,
		'<svg><path id="shape"/><use href="#shape"/><text>&#71;r&#xfc;&#223;e &amp; hello</text></svg>',
	])("preserves self-contained inline and fetched SVG: %s", async (svg) => {
		const fetcher = vi
			.fn()
			.mockImplementation(
				async () =>
					new Response(svg, { headers: { "content-type": "image/svg+xml" } }),
			);
		vi.stubGlobal("fetch", fetcher);
		const data = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
		for (const source of [
			data,
			`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
		]) {
			const content = document(source);
			expect(await inlineOsExportImages(content)).toEqual(content);
		}
		expect(fetcher).not.toHaveBeenCalled();
		expect(await fetchOsExportImage("https://example.org/logo.svg")).toBe(data);
	});
});
