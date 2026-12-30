import { describe, expect, it } from "vite-plus/test";
import { OS_EXPORT_RESOURCE_WAIT } from "./os-export-browser-resources";
import { renderOsOutputHtml } from "./os-output-html";

const revisionMeta = { revision: 3, createdAt: "2026-08-13T00:00:00.000Z" };

describe("export resource loading", () => {
	it("allows CMS raster assets and font hosts, rejecting arbitrary hosts and paths", () => {
		const allowed = (url: string) =>
			OS_EXPORT_RESOURCE_WAIT.allowRequestPattern.some((pattern) =>
				new RegExp(pattern).test(url),
			);
		expect(
			allowed("https://tedix.dev/_emdash/api/media/file/example.png"),
		).toBe(true);
		expect(allowed("https://fonts.googleapis.com/css2?family=DM+Sans")).toBe(
			true,
		);
		expect(allowed("https://fonts.gstatic.com/s/dmsans/v1/font.woff2")).toBe(
			true,
		);
		// Calibri and other Office fonts.
		expect(
			allowed("https://fonts.gstatic.com/l/font?kit=J7afnp-V_B&skey=a1&v=v15"),
		).toBe(true);
		for (const url of [
			"http://127.0.0.1/a.png",
			"https://tedix.dev.evil.test/_emdash/api/media/file/a.png",
			"https://tedix.dev/_emdash/api/media/file/a.svg",
			"https://tedix.dev/admin",
			"https://fonts.gstatic.com.evil.test/font.woff2",
			"https://tedix.dev/_emdash/api/media/file/a.png?redirect=http://localhost",
		])
			expect(allowed(url)).toBe(false);
	});
});

describe("renderOsOutputHtml", () => {
	it("escapes user text in every position, including title, cells, and bullets", () => {
		const hostile = `<img src=x onerror=alert(1)>`;
		const documentHtml = renderOsOutputHtml(
			{ kind: "document", title: hostile },
			{
				...revisionMeta,
				content: {
					kind: "document",
					blocks: [
						{ type: "paragraph", text: hostile },
						{ type: "code", language: `"><script>`, text: hostile },
					],
				},
			},
		);
		const sheetHtml = renderOsOutputHtml(
			{ kind: "sheet", title: "s" },
			{
				...revisionMeta,
				content: { kind: "sheet", columns: [hostile], rows: [[hostile]] },
			},
		);
		const presentationHtml = renderOsOutputHtml(
			{ kind: "presentation", title: "p" },
			{
				...revisionMeta,
				content: {
					kind: "presentation",
					slides: [{ title: hostile, bullets: [hostile], notes: hostile }],
				},
			},
		);
		for (const html of [documentHtml, sheetHtml, presentationHtml]) {
			expect(html).not.toContain(hostile);
			expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
		}
	});

	it("is self-contained: no scripts and no external references", () => {
		const html = renderOsOutputHtml(
			{ kind: "document", title: "t" },
			{
				...revisionMeta,
				content: {
					kind: "document",
					blocks: [{ type: "paragraph", text: "body" }],
				},
			},
		);
		expect(html).not.toContain("<script");
		expect(html).not.toContain("src=");
		expect(html).not.toContain("href=");
		expect(html).not.toContain("@import");
		expect(html).not.toContain("url(");
		expect(html).toContain("font-family:Inter, ui-sans-serif");
	});
});

it.each([
	["Raleway", "font-family:Raleway", "Raleway"],
	["serif; background:url(https://example.com)", null, null],
	['serif"><img src=x onerror=alert(1)>', null, null],
] as const)(
	"validates presentation font CSS: %s",
	(fontFamily, expected, webfont) => {
		const html = renderOsOutputHtml(
			{ kind: "presentation", title: "Fonts" },
			{
				...revisionMeta,
				content: {
					kind: "presentation",
					slides: [],
					deck: {
						width: 1200,
						height: 675,
						activeSlideId: "one",
						slides: [
							{
								id: "one",
								name: "Font",
								layout: "blank",
								background: "#ff6633",
								elements: [
									{
										id: "text",
										type: "text",
										x: 0,
										y: 0,
										width: 1200,
										height: 675,
										text: "Hello",
										style: { fontFamily },
									},
								],
							},
						],
					},
				},
			},
		);
		if (expected) expect(html).toContain(expected);
		else expect(html).not.toContain(`font-family:${fontFamily}`);
		if (webfont)
			expect(html).toContain(
				`href="https://fonts.googleapis.com/css2?family=${webfont}:wght@400&amp;display=block"`,
			);
		else expect(html).not.toContain('rel="stylesheet"');
		expect(html).not.toContain("https://example.com");
		expect(html).not.toContain("<img");
		expect(html).toContain('style="background:#ff6633"');
	},
);

it.each([
	"red;position:fixed",
	"url(https://example.com/a)",
	'image-set("https://example.com/a" 1x)',
	"u\\72l(https://example.com/a)",
	"</style><script>alert(1)</script>",
])("rejects CSS declaration and resource injection: %s", (background) => {
	const content = {
		kind: "presentation" as const,
		slides: [],
		deck: {
			width: 1200 as const,
			height: 675 as const,
			activeSlideId: "one",
			slides: [
				{
					id: "one",
					name: "Safe",
					layout: "blank" as const,
					background: "#fff",
					notes: "",
					elements: [
						{
							id: "shape",
							type: "shape" as const,
							x: 0,
							y: 0,
							width: 100,
							height: 100,
							style: { background },
						},
					],
				},
			],
		},
	};
	const html = renderOsOutputHtml(
		{ kind: "presentation", title: "Safe" },
		{ ...revisionMeta, content },
	);
	expect(html).not.toContain(background);
});
