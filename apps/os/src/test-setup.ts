import net from "node:net";
import { afterEach, beforeEach, expect } from "vite-plus/test";

/**
 * Unit tests must never reach the network. A leaked request otherwise
 * surfaces as an unhandled ECONNREFUSED or "socket hang up" error attributed
 * to whichever test happened to be running. Fail instead, naming the target
 * and the test, so the leaking test gets a clear message. Tests that need
 * fetch stub it themselves; this only replaces the default one.
 */
const realFetch = globalThis.fetch;
const realConnect = net.Socket.prototype.connect;

function currentTest(): string {
	return expect.getState().currentTestName ?? "(outside a test)";
}

function blockedMessage(target: string): string {
	return `Unmocked network request to ${target} during "${currentTest()}". Mock the API or stub fetch in the test.`;
}

function blockedFetch(input: RequestInfo | URL): Promise<Response> {
	const url =
		typeof input === "string"
			? input
			: input instanceof URL
				? input.href
				: input.url;
	return Promise.reject(new Error(blockedMessage(url)));
}

// Catches clients that bypass fetch (XHR, happy-dom page loads, node http).
function blockedConnect(this: net.Socket, ...args: unknown[]): net.Socket {
	const options = args[0];
	const target =
		typeof options === "object" && options !== null
			? `${(options as net.TcpNetConnectOpts).host ?? "localhost"}:${(options as net.TcpNetConnectOpts).port}`
			: String(options);
	const error = new Error(blockedMessage(target));
	queueMicrotask(() => this.destroy(error));
	return this;
}

// `dev/` and `scripts/` suites exercise real local servers on purpose.
const guarded = () => /[\\/]src[\\/]/.test(expect.getState().testPath ?? "");

beforeEach(() => {
	if (!guarded()) return;
	globalThis.fetch = blockedFetch as typeof fetch;
	net.Socket.prototype.connect = blockedConnect as typeof net.Socket.prototype.connect;
});
afterEach(() => {
	globalThis.fetch = realFetch;
	net.Socket.prototype.connect = realConnect;
});
