import { describe, expect, test } from "bun:test";
import type * as http from "node:http";
import { runLoopbackCapture } from "./oauth-loopback.js";
import { OAuthError } from "./oauth-error.js";

// Minimal fake HTTP server that lets the test drive requests programmatically
function makeFakeServer() {
	type ReqHandler = (
		req: { url: string },
		res: { end(): void; writeHead(): void },
	) => void;
	let handler: ReqHandler | null = null;

	const fakeServer = {
		address: () => ({ port: 54321 }),
		close: () => {},
		listen: (_port: number, _host: string, cb: () => void) =>
			queueMicrotask(cb),
		on: (_event: string, _fn: unknown) => fakeServer,
	};

	const createServer = (h: ReqHandler): typeof fakeServer => {
		handler = h;
		return fakeServer;
	};

	const triggerRequest = (url: string) => {
		handler?.({ url }, { end() {}, writeHead() {} });
	};

	return {
		createServer: createServer as unknown as typeof http.createServer,
		triggerRequest,
	};
}

describe("runLoopbackCapture", () => {
	test("rejects with OAuthError on state mismatch", async () => {
		const { createServer, triggerRequest } = makeFakeServer();

		const capturePromise = runLoopbackCapture(
			{
				authorizeUrl: "https://example.com/auth",
				expectedState: "correct-state",
				openBrowser: (_url) => {
					triggerRequest("/callback?code=X&state=wrong-state");
				},
				timeoutMs: 5000,
			},
			{ createServer },
		);

		await expect(capturePromise).rejects.toBeInstanceOf(OAuthError);
		await expect(capturePromise).rejects.toMatchObject({
			errorCode: "state_mismatch",
		});
	});

	test("rejects with iss_mismatch when iss differs from the expected issuer", async () => {
		const { createServer, triggerRequest } = makeFakeServer();

		const capturePromise = runLoopbackCapture(
			{
				authorizeUrl: "https://example.com/auth",
				expectedIssuer: "https://as.example.com",
				expectedState: "s-iss-2",
				openBrowser: (_url) => {
					triggerRequest(
						"/callback?code=CODE&state=s-iss-2&iss=" +
							encodeURIComponent("https://evil.example.com"),
					);
				},
				timeoutMs: 5000,
			},
			{ createServer },
		);
		await expect(capturePromise).rejects.toBeInstanceOf(OAuthError);
		await expect(capturePromise).rejects.toMatchObject({
			errorCode: "iss_mismatch",
		});
	});
});
