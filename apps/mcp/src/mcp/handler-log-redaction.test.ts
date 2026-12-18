import { describe, expect, it } from "vite-plus/test";
import {
	redactLogValue,
	scrubSensitiveLogText,
	summarizeRpcErrorResponse,
} from "./handler-log-redaction";

describe("handler log redaction", () => {
	it("scrubs normalized sensitive keys recursively without dropping safe fields", () => {
		expect(
			redactLogValue({
				"API-Key": "hidden",
				nested: { refresh_token: "hidden", title: "safe" },
				password: "hidden",
			}),
		).toEqual({
			"API-Key": "<redacted>",
			nested: { refresh_token: "<redacted>", title: "safe" },
			password: "<redacted>",
		});
	});

	it("scrubs auth schemes, assignments, and JWTs in free text", () => {
		expect(
			scrubSensitiveLogText(
				"Bearer abc123 Basic YWJj password=hidden api_key:hidden aaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbb.cccccccccccccccc",
			),
		).toBe(
			"Bearer <redacted> Basic <redacted> password=<redacted> api_key:<redacted> <redacted.jwt>",
		);
	});

	it("redacts credential variants from RPC error summaries", () => {
		const { summary } = summarizeRpcErrorResponse({
			"Proxy-Authorization": "x",
			"X-Authorization": "other-auth",
			"X-Cookie": "structured-cookie",
			session: "structured-session",
			message: "token=abc id_token=def session=ghi\nCookie: a=jkl; b=mno",
		});

		expect(JSON.parse(summary)).toEqual({
			"Proxy-Authorization": "<redacted>",
			"X-Authorization": "<redacted>",
			"X-Cookie": "<redacted>",
			session: "<redacted>",
			message:
				"token=<redacted> id_token=<redacted> session=<redacted>\nCookie: <redacted>",
		});
	});
});
