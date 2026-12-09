import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("agents", () => ({
	routeAgentEmail: vi.fn(),
}));

vi.mock("agents/email", () => ({
	createSecureReplyEmailResolver: vi.fn(),
}));

import {
	createEmailHeaderReader,
	decodeMimeHeader,
	extractEmailRecipient,
	extractEmailRecipients,
	parseInboundEmail,
} from "../src/email-ingress";

describe("email header parsing", () => {
	it("decodes RFC 2047 encoded subjects", () => {
		expect(
			decodeMimeHeader(
				"=?utf-8?B?W3RlZGl4LWVtYWlsLWUyZS0xNzc5MTM2NjUwOTQ5XSBDVE8gdG8gQ0VP?=",
			),
		).toBe("[tedix-email-e2e-1779136650949] CTO to CEO");
	});

	it("ignores linear whitespace between adjacent RFC 2047 encoded words", () => {
		expect(
			decodeMimeHeader("Prefix =?UTF-8?Q?hel?= \t\r\n =?UTF-8?Q?lo?= suffix"),
		).toBe("Prefix hello suffix");
	});

	it("falls back to raw MIME headers when the Worker header map is incomplete", () => {
		const rawBody = [
			"From: CTO <sender@example.com>",
			"Subject: Tedix local binding validation",
			" mcp-local-send-after-binding-1780348378575",
			'To: "CEO Tedi" <ceo@tedix.tech>',
			"Message-ID: <local-subject-test@tedix.tech>",
			"",
			"Hello CEO.",
		].join("\r\n");
		const reader = createEmailHeaderReader(new Headers(), rawBody);

		expect(reader("subject")).toBe(
			"Tedix local binding validation mcp-local-send-after-binding-1780348378575",
		);
		expect(reader("to")).toBe('"CEO Tedi" <ceo@tedix.tech>');
		expect(reader("message-id")).toBe("<local-subject-test@tedix.tech>");
	});

	it("extracts the usable address from display headers", () => {
		expect(
			extractEmailRecipient('"CTO (Tedi)" <sender@example.com>').email,
		).toBe("sender@example.com");
		expect(extractEmailRecipient('"Ada Lovelace" <Ada@Example.COM>')).toEqual({
			email: "ada@example.com",
			name: "Ada Lovelace",
		});
		expect(
			extractEmailRecipients('"Ops Team" <ops@example.com>, audit@example.com'),
		).toEqual([
			{ email: "ops@example.com", name: "Ops Team" },
			{ email: "audit@example.com" },
		]);
	});

	it("keeps an encoded comma inside one recipient's display name", () => {
		expect(
			extractEmailRecipients(
				"=?UTF-8?Q?Doe=2C_John?= <john@example.test>, audit@example.test",
			),
		).toEqual([
			{ email: "john@example.test", name: "Doe, John" },
			{ email: "audit@example.test" },
		]);
	});

	it("strips raw message headers from plain text bodies", () => {
		expect(
			parseInboundEmail(
				[
					"Content-Type: text/plain; charset=utf-8",
					"Content-Transfer-Encoding: quoted-printable",
					"",
					"Hello CEO=2C",
					"This is the readable body.",
				].join("\r\n"),
			).text,
		).toBe("Hello CEO,\r\nThis is the readable body.");
	});

	it("does not quoted-printable decode non-encoded plain text bodies", () => {
		expect(
			parseInboundEmail(
				[
					"Content-Type: text/plain; charset=utf-8",
					"",
					"Login token: https://os.tedix.dev/login?t=11fabfd05",
				].join("\r\n"),
			).text,
		).toBe("Login token: https://os.tedix.dev/login?t=11fabfd05");
	});

	it("extracts the text/plain part from multipart messages", () => {
		expect(
			parseInboundEmail(
				[
					'Content-Type: multipart/alternative; boundary="tedix-boundary"',
					"",
					"--tedix-boundary",
					"Content-Type: text/html; charset=utf-8",
					"",
					"<p>HTML fallback</p>",
					"--tedix-boundary",
					"Content-Type: text/plain; charset=utf-8",
					"",
					"Plain text wins.",
					"--tedix-boundary--",
				].join("\r\n"),
			).text,
		).toBe("Plain text wins.");
	});

	it.each(["\r\n", "\n"])(
		"preserves boundary-like body text with %j line endings",
		(newline) => {
			const body = ["Keep --part.+ inside text.", "--part.+suffix", "Tail."];
			const parsed = parseInboundEmail(
				[
					'Content-Type: multipart/mixed; boundary="part.+"',
					"",
					"Ignored preamble.",
					"--part.+ \t",
					"Content-Type: text/plain",
					"",
					...body,
					"--part.+",
					"Content-Type: application/octet-stream",
					"Content-Disposition: attachment; filename=notes.txt",
					"",
					"Keep --part.+ in attachment bytes.",
					"--part.+-- \t",
					"Ignored epilogue.",
					"--part.+",
					"Content-Type: application/pdf",
					"",
					"Not an attachment after the closing delimiter.",
				].join(newline),
			);
			expect(parsed.text).toBe(body.join(newline));
			expect(parsed.attachmentParts).toHaveLength(1);
			expect(parsed.attachmentParts[0]?.bytes).toEqual(
				new TextEncoder().encode("Keep --part.+ in attachment bytes."),
			);
		},
	);

	it("falls back to readable text from HTML-only messages", () => {
		expect(
			parseInboundEmail(
				[
					"Content-Type: multipart/alternative; boundary=tedix-boundary",
					"",
					"--tedix-boundary",
					"Content-Type: text/html; charset=utf-8",
					"",
					"<html><body><p>Hello CEO.</p><p>Reply soon.</p></body></html>",
					"--tedix-boundary--",
				].join("\r\n"),
			).text,
		).toBe("Hello CEO. Reply soon.");
	});

	it("strips script and style blocks, including spaced end tags, in linear time", () => {
		const html = (body: string) =>
			parseInboundEmail(
				["Content-Type: text/html; charset=utf-8", "", body].join("\r\n"),
			).text;
		expect(
			html(
				"<p>Hi</p><script>alert(1)</script ><style>.x{}</STYLE><p>there</p>",
			),
		).toBe("Hi there");
		const started = performance.now();
		html(`${"<style".repeat(20_000)}${"<".repeat(20_000)}`);
		expect(performance.now() - started).toBeLessThan(1_000);
	});

	it("keeps attachments out of the readable body and preserves metadata and bytes", () => {
		const parsed = parseInboundEmail(
			[
				'Content-Type: multipart/mixed; boundary="outer"',
				"",
				"--outer",
				"Content-Type: text/plain; charset=utf-8",
				"",
				"Please review the attached invoice.",
				"--outer",
				"Content-Type: application/pdf; name=invoice.pdf",
				"Content-Disposition: attachment; filename=invoice.pdf",
				"Content-Transfer-Encoding: base64",
				"Content-ID: <invoice-1>",
				"",
				"SGVsbG8=",
				"--outer--",
			].join("\r\n"),
		);

		expect(parsed.text).toBe("Please review the attached invoice.");
		expect(parsed.attachmentParts).toEqual([
			{ ...parsed.attachments[0], bytes: new TextEncoder().encode("Hello") },
		]);
		expect(parsed.attachments).toEqual([
			{
				contentId: "invoice-1",
				contentType: "application/pdf",
				disposition: "attachment",
				filename: "invoice.pdf",
				size: 5,
			},
		]);
	});

	it("decodes encoded text bodies with their declared charset", () => {
		const parsed = parseInboundEmail(
			[
				'Content-Type: multipart/alternative; boundary="alt"',
				"",
				"--alt",
				'Content-Type: text/plain; charset="ISO-8859-1"',
				"Content-Transfer-Encoding: base64",
				"",
				"Y2Fm6Q==",
				"--alt",
				"Content-Type: text/html; charset=windows-1252",
				"Content-Transfer-Encoding: quoted-printable",
				"",
				"<p>=80 5 caf=E9</p>",
				"--alt--",
			].join("\r\n"),
		);

		expect(parsed.text).toBe("café");
		expect(parsed.html).toBe("<p>€ 5 café</p>");
	});

	it("falls back to UTF-8 when the declared charset is unknown or absent", () => {
		const body = (charset: string) =>
			parseInboundEmail(
				[
					`Content-Type: text/plain${charset}`,
					"Content-Transfer-Encoding: base64",
					"",
					"Y2Fmw6k=",
				].join("\r\n"),
			).text;

		expect(body("; charset=x-not-a-charset")).toBe("café");
		expect(body("")).toBe("café");
	});

	it("preserves semicolons and escaped quotes in quoted MIME parameters", () => {
		const parsed = parseInboundEmail(
			[
				'Content-Type: multipart/mixed; boundary="outer;final"',
				"",
				"--outer;final",
				"Content-Type: text/plain",
				"",
				"See attachment.",
				"--outer;final",
				"Content-Type: application/pdf",
				'Content-Disposition: attachment; filename="report;\\"final\\".pdf"',
				"",
				"PDF",
				"--outer;final--",
			].join("\r\n"),
		);

		expect(parsed.text).toBe("See attachment.");
		expect(parsed.attachments[0]?.filename).toBe('report;"final".pdf');
	});
});
