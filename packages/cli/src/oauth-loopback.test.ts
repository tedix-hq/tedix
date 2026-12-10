import { describe, expect, test } from "bun:test";
import type * as http from "node:http";
import { runLoopbackCapture } from "./oauth-loopback.js";
import { OAuthError } from "./oauth-error.js";

// Minimal fake HTTP server that lets the test drive requests programmatically
function makeFakeServer(
	_onRequest: (
		req: { url: string },
		res: {
			writeHead: (s: number, h?: Record<string, string>) => void;
			end: (b: string) => void;
		},
	) => void,
): {
	createServer: typeof http.createServer;
	triggerRequest: (url: string) => void;
} {
	type ReqHandler = (
		req: http.IncomingMessage,
		res: http.ServerResponse,
	) => void;
	let handler: ReqHandler | null = null;
	let listenCallback: (() => void) | null = null;
	let boundPort = 0;

	const fakeServer = {
		address: () => ({ address: "127.0.0.1", family: "IPv4", port: boundPort }),
		close: () => {},
		listen: (port: number, _host: string, cb: () => void) => {
			boundPort = port === 0 ? 54321 : port;
			listenCallback = cb;
			// Call listen callback async so server is "ready"
			Promise.resolve().then(() => listenCallback?.());
		},
		on: (_event: string, _fn: unknown) => fakeServer,
	};

	const createServer = (h: ReqHandler): typeof fakeServer => {
		handler = h;
		return fakeServer;
	};

	const triggerRequest = (url: string) => {
		const fakeReq = {
			url,
		} as unknown as http.IncomingMessage;

		const responseState: {
			status: number;
			headers: Record<string, string>;
			body: string;
		} = {
			body: "",
			headers: {},
			status: 200,
		};
		const fakeRes = {
			end: (body: string) => {
				responseState.body = body;
			},
			writeHead: (status: number, headers?: Record<string, string>) => {
				responseState.status = status;
				if (headers) responseState.headers = headers;
			},
		} as unknown as http.ServerResponse;

		handler?.(fakeReq, fakeRes);
	};

	return {
		createServer: createServer as unknown as typeof http.createServer,
		triggerRequest,
	};
}

describe("runLoopbackCapture", () => {
	test("rejects with OAuthError on state mismatch", async () => {
		const { createServer, triggerRequest } = makeFakeServer(() => {});

		const capturePromise = runLoopbackCapture(
			{
				authorizeUrl: "https://example.com/auth",
				expectedState: "correct-state",
				openBrowser: (_url) => {
					triggerRequest("/callback?code=X&state=wrong-state");
				},
				port: 19877,
				timeoutMs: 5000,
			},
			{ createServer },
		);

		await expect(capturePromise).rejects.toBeInstanceOf(OAuthError);
		try {
			await runLoopbackCapture(
				{
					authorizeUrl: "https://example.com/auth",
					expectedState: "correct-state",
					openBrowser: (_url) => {
						triggerRequest("/callback?code=X&state=wrong-state");
					},
					port: 19877,
					timeoutMs: 5000,
				},
				{ createServer },
			);
		} catch (err) {
			expect((err as OAuthError).errorCode).toBe("state_mismatch");
		}
	});

	test("rejects with iss_mismatch when iss differs from the expected issuer", async () => {
		const { createServer, triggerRequest } = makeFakeServer(() => {});

		const err = await runLoopbackCapture(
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
				port: 19882,
				timeoutMs: 5000,
			},
			{ createServer },
		).catch((e) => e);
		expect(err).toBeInstanceOf(OAuthError);
		expect((err as OAuthError).errorCode).toBe("iss_mismatch");
	});
});
