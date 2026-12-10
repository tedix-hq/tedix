import { describe, expect, it } from "vite-plus/test";
import { injectSharePreview } from "./share-preview";

const SHELL_HTML =
	'<!doctype html><html><head><meta charset="utf-8"><meta name="description" content="Tedix OS"><meta property="og:title" content="Tedix OS"><meta property="og:image" content="https://tedix.dev/images/tedix-preview.jpg"><meta name="twitter:description" content="Tedix OS"><title>Tedix OS</title></head><body><div id="root"></div></body></html>';

function shell(): Response {
	return new Response(SHELL_HTML, {
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"X-Robots-Tag": "noindex, nofollow, noarchive",
			"Cache-Control": "private, no-store",
		},
	});
}

const PAGE = new URL(
	"https://acme.os.tedix.dev/s/AbCdEfGhIjKlMnOpQrStUv/launch?utm=x",
);

describe("injectSharePreview (workerd)", () => {
	it("escapes the link's own title and keeps the stamped headers", async () => {
		const result = injectSharePreview(
			shell(),
			{
				kind: "content",
				title: 'Launch "brief" <draft>',
				description: null,
				resourceType: "output",
				organizationName: "Example Co",
			},
			PAGE,
		);
		const html = await result.text();
		const head = html.slice(0, html.indexOf("</head>"));
		expect(head).toContain(
			'<meta property="og:title" content="Launch &quot;brief&quot; &lt;draft&gt;" />',
		);
		expect(head).toContain('<title>Launch "brief" &lt;draft&gt;</title>');
		expect(result.headers.get("X-Robots-Tag")).toContain("noindex");
		expect(result.headers.get("Cache-Control")).toBe("private, no-store");
	});
});
