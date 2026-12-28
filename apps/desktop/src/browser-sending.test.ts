import { expect, test } from "bun:test";
import type { FormContent } from "./browser-page";
import { sameSubmission } from "./browser-sending";

const url = "https://shop.example/act";
const urlencoded = "application/x-www-form-urlencoded";

test("only the form the person allowed is the same submission", () => {
	const form: FormContent = {
		url,
		enctype: urlencoded,
		entries: [
			{ name: "action", value: "comment" },
			{ name: "text", value: "a b\r\nc" },
		],
	};
	const sent = {
		url,
		type: urlencoded,
		body: "action=comment&text=a+b%0D%0Ac",
	};
	expect(sameSubmission(form, sent)).toBe(true);
	for (const other of [
		{ body: "action=delete&text=a+b%0D%0Ac" },
		{ body: `${sent.body}&all=1` },
		{ body: undefined },
		{ url: "https://shop.example/delete" },
		{ url: "https://other.example/act" },
		{ type: "text/plain" },
	])
		expect(sameSubmission(form, { ...sent, ...other })).toBe(false);
});

test("a field cannot pass for another part of a multipart form", () => {
	const form: FormContent = {
		url,
		enctype: "multipart/form-data",
		entries: [
			{ name: 'a"b', value: "1" },
			{ name: "file", value: "", noFile: true },
		],
	};
	const part = "--X\r\nContent-Disposition: form-data; name=";
	const body = `${part}"a%22b"\r\n\r\n1\r\n${part}"file"; filename=""\r\nContent-Type: application/octet-stream\r\n\r\n\r\n--X--\r\n`;
	const type = "multipart/form-data; boundary=X";
	expect(sameSubmission(form, { url, type, body })).toBe(true);
	expect(
		sameSubmission(form, {
			url,
			type,
			body: body.replace('filename=""', 'filename="x"'),
		}),
	).toBe(false);
});
