/**
 * The /oauth/callback route never promotes a credential by itself. Descope
 * writes the grant at its native user or tenant level before returning here;
 * the connection counts as complete only once this page redeems the staged
 * ticket over the signed-in person's own session.
 */

import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const callbackState = vi.hoisted(() => ({
	cimdState: undefined as string | undefined,
	cimdCode: undefined as string | undefined,
}));
const redeem = vi.hoisted(() => vi.fn());
const settle = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	createFileRoute: () => (options: { component: () => unknown }) => ({
		options,
		useSearch: () => callbackState,
	}),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		connections: { redeemConnectTicket: redeem, settleOutboundOAuth: settle },
	},
}));

import { Route } from "./_session/_chrome-free/oauth.callback";
import {
	CONNECT_FLOW_KEY,
	CONNECTION_COMPLETE_MESSAGE,
	CONNECTION_FAILED_MESSAGE,
} from "@/lib/connections-messages";

// autoCodeSplitting wraps the route component in a lazy chunk whose first
// preload is a multi-second module-runner import. Resolve it during module
// evaluation — outside any test's 20s budget and before fake timers install.
// Inside a test, that import timed the first test out under full-suite load
// and its torn act scope swallowed the renders of the tests after it.
await (
	Route.options.component as { preload?: () => Promise<unknown> }
).preload?.();

async function render() {
	(
		globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
	).IS_REACT_ACT_ENVIRONMENT = true;
	const container = document.createElement("div");
	const root = createRoot(container);
	await act(async () =>
		root.render(
			createElement(StrictMode, null, createElement(Route.options.component!)),
		),
	);
	return { container, root };
}

/**
 * The effect's redemption resolves through the promise queue, and an empty
 * `await act(async () => {})` only hopes act's macrotask yields outlast it.
 * Poll the observable outcome — the postMessage to the opener — while
 * advancing the fake clock inside one act scope, bounded so a missing
 * outcome fails fast instead of hanging the test.
 */
async function actUntil(observed: () => boolean) {
	await act(async () => {
		for (let round = 0; round < 200 && !observed(); round++)
			await vi.advanceTimersByTimeAsync(1);
	});
	expect(observed(), "the callback's outcome never became observable").toBe(
		true,
	);
}

describe("oauth callback correlation", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		redeem.mockReset();
		settle.mockReset();
		callbackState.cimdState = undefined;
		callbackState.cimdCode = undefined;
		window.sessionStorage.clear();
	});

	it.each([
		{ scope: "user", recorded: false, expected: "grant_unverified" },
		{ scope: "tenant", recorded: true, expected: "ticket_rejected" },
	])(
		"rejects a named result with scope $scope and recorded $recorded",
		async ({ scope, recorded, expected }) => {
			vi.useFakeTimers();
			const postMessage = vi.fn();
			vi.stubGlobal("opener", { postMessage });
			redeem.mockResolvedValue({
				appId: "provider",
				scope,
				connectionInstanceId: "slot",
				recorded,
			});
			const flow = {
				nonce: "unique",
				appId: "provider",
				effectiveScope: "user",
				connectionInstanceId: "slot",
			};
			window.sessionStorage.setItem(
				CONNECT_FLOW_KEY,
				JSON.stringify({ ...flow, ticket: "raw-ticket" }),
			);
			const { container, root } = await render();
			try {
				await actUntil(() => postMessage.mock.calls.length === 1);
				expect(container.querySelector('[role="alert"]')).not.toBeNull();
				expect(postMessage).toHaveBeenCalledWith(
					{ type: CONNECTION_FAILED_MESSAGE, ...flow, reason: expected },
					window.location.origin,
				);
			} finally {
				act(() => root.unmount());
			}
		},
	);

	it("shows success only after the redemption resolves", async () => {
		vi.useFakeTimers();
		const postMessage = vi.fn();
		vi.stubGlobal("opener", { postMessage });
		vi.stubGlobal("close", vi.fn());
		let finish: (value: unknown) => void = () => {};
		redeem.mockReturnValue(new Promise((resolve) => (finish = resolve)));
		const flow = { nonce: "unique", appId: "provider", effectiveScope: "user" };
		window.sessionStorage.setItem(
			CONNECT_FLOW_KEY,
			JSON.stringify({ ...flow, ticket: "raw-ticket" }),
		);
		const { container, root } = await render();
		try {
			await actUntil(() => redeem.mock.calls.length === 1);
			expect(
				container.querySelector('[role="status"][aria-busy="true"]'),
			).not.toBeNull();
			expect(postMessage).not.toHaveBeenCalled();
			finish({
				appId: "provider",
				scope: "user",
				connectionInstanceId: null,
				recorded: true,
			});
			await actUntil(() => postMessage.mock.calls.length === 1);
			expect(
				container.querySelector('[role="status"]:not([aria-busy="true"])'),
			).not.toBeNull();
			expect(postMessage).toHaveBeenCalledWith(
				{ type: CONNECTION_COMPLETE_MESSAGE, ...flow },
				window.location.origin,
			);
		} finally {
			act(() => root.unmount());
		}
	});

	it("stays open and names a permission the person left out", async () => {
		vi.useFakeTimers();
		const postMessage = vi.fn();
		const close = vi.fn();
		vi.stubGlobal("opener", { postMessage });
		vi.stubGlobal("close", close);
		redeem.mockResolvedValue({
			appId: "provider",
			scope: "user",
			connectionInstanceId: null,
			recorded: false,
			leftOut: [
				{ label: "Write", description: "Write notes", scopes: ["write"] },
				{ label: "Admin", description: "Manage people", scopes: ["admin"] },
			],
		});
		window.sessionStorage.setItem(
			CONNECT_FLOW_KEY,
			JSON.stringify({
				nonce: "unique",
				appId: "provider",
				effectiveScope: "user",
				ticket: "raw-ticket",
				scopes: ["read", "write"],
			}),
		);
		const { container, root } = await render();
		try {
			await actUntil(() => postMessage.mock.calls.length === 1);
			expect(postMessage.mock.calls[0]?.[0]).toMatchObject({
				type: CONNECTION_COMPLETE_MESSAGE,
			});
			expect(container.textContent).toContain("Write notes");
			// This sign-in never asked for it.
			expect(container.textContent).not.toContain("Manage people");
			act(() => vi.advanceTimersByTime(5000));
			expect(close).not.toHaveBeenCalled();
		} finally {
			act(() => root.unmount());
		}
	});

	it("fails a popup that has no staged flow", async () => {
		const postMessage = vi.fn();
		vi.stubGlobal("opener", { postMessage });
		const { container, root } = await render();
		try {
			expect(container.querySelector('[role="alert"]')).not.toBeNull();
			expect(postMessage).not.toHaveBeenCalled();
		} finally {
			act(() => root.unmount());
		}
	});

	it("never completes a return that carries no staged ticket", async () => {
		vi.useFakeTimers();
		const postMessage = vi.fn();
		const close = vi.fn();
		vi.stubGlobal("opener", { postMessage });
		vi.stubGlobal("close", close);
		const flow = { nonce: "unique", appId: "provider", effectiveScope: "user" };
		window.sessionStorage.setItem(CONNECT_FLOW_KEY, JSON.stringify(flow));
		const { container, root } = await render();
		try {
			await actUntil(() => postMessage.mock.calls.length === 1);
			expect(redeem).not.toHaveBeenCalled();
			expect(container.querySelector('[role="alert"]')).not.toBeNull();
			expect(postMessage).toHaveBeenCalledWith(
				{ type: CONNECTION_FAILED_MESSAGE, ...flow, reason: "ticket_missing" },
				window.location.origin,
			);
			act(() => vi.advanceTimersByTime(2000));
			expect(close).not.toHaveBeenCalled();
		} finally {
			act(() => root.unmount());
		}
	});

	it.each([
		["the API refuses it", () => Promise.reject(new Error("FORBIDDEN"))],
		[
			"the provider exchange fails",
			() =>
				Promise.resolve({
					status: "error",
					provider: "provider",
					reason: "token_exchange_failed",
				}),
		],
	])("does not complete or redeem when %s", async (_label, outcome) => {
		vi.useFakeTimers();
		const postMessage = vi.fn();
		vi.stubGlobal("opener", { postMessage });
		vi.stubGlobal("close", vi.fn());
		callbackState.cimdState = "sealed";
		callbackState.cimdCode = "code";
		settle.mockImplementation(outcome);
		window.sessionStorage.setItem(
			CONNECT_FLOW_KEY,
			JSON.stringify({
				nonce: "refused",
				appId: "provider",
				effectiveScope: "tenant",
				ticket: "raw-ticket",
			}),
		);
		const { container, root } = await render();
		try {
			await actUntil(() => postMessage.mock.calls.length === 1);
			expect(redeem).not.toHaveBeenCalled();
			expect(container.querySelector('[role="alert"]')).not.toBeNull();
			expect(postMessage.mock.calls[0]![0]).toMatchObject({
				type: CONNECTION_FAILED_MESSAGE,
				nonce: "refused",
			});
		} finally {
			act(() => root.unmount());
		}
	});
});
