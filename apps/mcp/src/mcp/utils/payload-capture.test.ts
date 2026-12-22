import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	capturePayloadRecord,
	type PayloadCaptureRecord,
	redactAndTruncate,
} from "./payload-capture";

describe("capturePayloadRecord", () => {
	const env = {
		MCP_PAYLOAD_STREAM_ENDPOINT: "https://example.com/payloads",
		MCP_PAYLOAD_STREAM_TOKEN: "test-token",
	};
	const record: PayloadCaptureRecord = {
		traceId: "",
		executionId: "",
		appId: "test-app",
		appSlug: "test",
		organizationId: "test-org",
		toolName: "test-tool",
		eventType: "tool_call",
		success: 1,
		errorCode: "",
		durationMs: 0,
		timestamp: "2026-01-01T00:00:00Z",
		userId: "",
		tediId: "",
		authType: "",
		inputArgs: "{}",
		inputBytes: 2,
		outputBody: "{}",
		outputBytes: 2,
		truncated: 0,
	};

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	function capture() {
		const waitUntil = vi.fn<(pending: Promise<unknown>) => void>();
		capturePayloadRecord(env, { waitUntil }, record);
		expect(waitUntil).toHaveBeenCalledOnce();
		return waitUntil.mock.calls[0]![0];
	}

	it("aborts a stalled POST and logs the failed telemetry write", async () => {
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(20));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const fetchPayload = vi.fn(
			(_url: string, init: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					const signal = init.signal;
					signal?.addEventListener("abort", () => reject(signal.reason));
				}),
		);
		vi.stubGlobal("fetch", fetchPayload);

		const pending = capture();
		expect(fetchPayload).toHaveBeenCalledOnce();
		await expect(fetchPayload.mock.results[0]!.value).rejects.toMatchObject({
			name: "TimeoutError",
		});
		await pending;
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "telemetry.write_failed",
				component: "mcp.payload_capture",
			}),
		);
	});

	it.each([200, 503])(
		"cancels the response body for HTTP %i",
		async (status) => {
			const cancel = vi.fn();
			vi.stubGlobal(
				"fetch",
				vi
					.fn()
					.mockResolvedValue(
						new Response(new ReadableStream({ cancel }), { status }),
					),
			);

			await capture();

			expect(cancel).toHaveBeenCalledOnce();
		},
	);

	it("does not send unconsented payloads when capture defaults to off", () => {
		const send = vi.fn();
		vi.stubGlobal("fetch", send);
		capturePayloadRecord(
			{ ...env, MCP_PAYLOAD_CAPTURE_DEFAULT: "off" },
			{ waitUntil: vi.fn() },
			record,
		);
		expect(send).not.toHaveBeenCalled();
	});
});

describe("redactAndTruncate", () => {
	it("redacts sensitive nested keys and keeps non-sensitive values", () => {
		const { json } = redactAndTruncate({
			authorization: "opaque",
			nested: {
				api_key: "sk_live_123",
				password: "hunter2",
				safeField: "keep-me",
				deeper: { client_secret: "xyz", normal: 5 },
			},
		});
		const parsed = JSON.parse(json);
		expect(parsed.authorization).toBe("[REDACTED]");
		expect(parsed.nested.api_key).toBe("[REDACTED]");
		expect(parsed.nested.password).toBe("[REDACTED]");
		expect(parsed.nested.safeField).toBe("keep-me");
		expect(parsed.nested.deeper.client_secret).toBe("[REDACTED]");
		expect(parsed.nested.deeper.normal).toBe(5);
	});

	it("redacts secret VALUES passed under innocuous keys", () => {
		const { json } = redactAndTruncate({
			note: "call with Bearer abc123DEF456ghi789",
			jwt: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N",
			stripe: "sk_live_FAKEFAKEFAKEFAKE",
			cf: "cfat-0123456789abcdef0123456789abcdef0123",
			// Assembled so the published source holds no token-shaped literal.
			gh: ["ghp", "0123456789abcdefghij0123"].join("_"),
			webhook: "https://u:p@example.com/hook",
		});
		expect(JSON.parse(json)).toEqual({
			note: "call with [REDACTED]",
			jwt: "[REDACTED]",
			stripe: "[REDACTED]",
			cf: "[REDACTED]",
			gh: "[REDACTED]",
			webhook: "https://[REDACTED]@example.com/hook",
		});
	});
});
