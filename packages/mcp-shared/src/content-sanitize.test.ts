import { describe, expect, it } from "vite-plus/test";
import { sanitizeUntrustedText } from "./content-sanitize";

describe("sanitizeUntrustedText", () => {
	it("removes invisible and bidi controls without losing surrounding text", () => {
		const hidden = String.fromCodePoint(
			0x200b,
			0x202e,
			0x202c,
			0x2060,
			0xe0061,
		);
		expect(sanitizeUntrustedText(`before${hidden}after`)).toBe("beforeafter");
	});

	it("drops slash-malformed tags after decoding entities", () => {
		expect(sanitizeUntrustedText('<img/src="x"/onerror="alert(1)">')).toBe("");
		expect(sanitizeUntrustedText("<svg/onload=alert(1)>")).toBe("");
		expect(sanitizeUntrustedText("&lt;img/src=x/onerror=alert(1)&gt;")).toBe(
			"",
		);
	});

	it("escapes the opening bracket when parsing fails", () => {
		expect(sanitizeUntrustedText("<img =x>")).toBe("&lt;img =x>");
	});

	it("drops scripts and event handlers, keeps safe markup and text", () => {
		const html =
			'Hello <b>world</b>. <script>fetch("https://evil.example")</script>' +
			'<a href="javascript:alert(1)" onclick="x()">link</a>' +
			'<img src="https://ok.example/i.png" onerror="boom()">' +
			"<style>body{display:none}</style>";
		expect(sanitizeUntrustedText(html)).toBe(
			'Hello <b>world</b>. <a>link</a><img src="https://ok.example/i.png"/>',
		);
	});
});
