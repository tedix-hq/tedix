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
	connectError: undefined as string | undefined,
	status: undefined as string | undefined,
	reason: undefined as string | undefined,
	provider: undefined as string | undefined,
	cimdState: undefined as string | undefined,
	cimdCode: undefined as string | undefined,
	cimdIss: undefined as string | undefined,
	cimdError: undefined as string | undefined,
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
} from "@/lib/connections-actions";

// autoCodeSplitting wraps the route component in a lazy chunk whose first
// preload is a multi-second module-runner import. Resolve it during module
// evaluation — outside any test's 20s budget and before fake timers install.
// Inside a test, that import timed the first test out under full-suite load
// and its torn act scope swallowed the renders of the tests after it.
await (
	Route.options.component as { preload?: () => Promise<unknown> }
).preload?.();

describe("oauth callback guards", () => {
	it("keeps connectError through search validation, even beside bad fields", () => {
		const validate = Route.options.validateSearch as (
			search: Record<string, unknown>,
		) => Record<string, unknown>;
		expect(validate({ connectError: "reauth_required" }).connectError).toBe(
			"reauth_required",
		);
		// A malformed sibling must not reset the whole search (and with it the
		// failed-connect guard).
		expect(
			validate({ connectError: "reauth_required", status: 42 }).connectError,
		).toBe("reauth_required");
		expect(validate({ connectError: 42 }).connectError).toBeUndefined();
	});
});

async function render(strict = true) {
	(
		globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
	).IS_REACT_ACT_ENVIRONMENT = true;
	const container = document.createElement("div");
	const root = createRoot(container);
	await act(async () =>
		root.render(
			strict
				? createElement(
						StrictMode,
						null,
						createElement(Route.options.component!),
					)
				: createElement(Route.options.component!),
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
		callbackState.cimdIss = undefined;
		callbackState.cimdError = undefined;
		callbackState.connectError = undefined;
		callbackState.status = undefined;
		callbackState.reason = undefined;
		callbackState.provider = undefined;
		window.sessionStorage.clear();
	});

	it.each(["user", "tenant"] as const)(
		"redeems the named %s ticket once, then reports its flow and closes",
		async (scope) => {
			vi.useFakeTimers();
			const postMessage = vi.fn();
			const close = vi.fn();
			vi.stubGlobal("opener", { postMessage });
			vi.stubGlobal("close", close);
			redeem.mockResolvedValue({
				appId: "provider",
				scope,
				connectionInstanceId: "slot",
				recorded: true,
			});
			const flow = {
				nonce: "unique",
				appId: "provider",
				effectiveScope: scope,
				connectionInstanceId: "slot",
				ticket: "raw-ticket",
			};
			window.sessionStorage.setItem(CONNECT_FLOW_KEY, JSON.stringify(flow));
			const { container, root } = await render();
			try {
				await actUntil(() => postMessage.mock.calls.length === 1);
				expect(postMessage).toHaveBeenCalledTimes(1);
				expect(redeem).toHaveBeenCalledTimes(1);
				expect(redeem).toHaveBeenCalledWith({ ticket: "raw-ticket" });
				expect(container.querySelector('[role="status"]')).not.toBeNull();
				expect(container.textContent).toContain("Authorization returned");
				expect(postMessage).toHaveBeenCalledWith(
					{
						type: CONNECTION_COMPLETE_MESSAGE,
						nonce: "unique",
						appId: "provider",
						effectiveScope: scope,
						connectionInstanceId: "slot",
					},
					window.location.origin,
				);
				expect(window.sessionStorage.getItem(CONNECT_FLOW_KEY)).toBeNull();
				act(() => vi.advanceTimersByTime(2000));
				expect(close).toHaveBeenCalledTimes(1);
			} finally {
				act(() => root.unmount());
			}
		},
	);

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
				expect(container.textContent).toContain("Not connected");
				expect(postMessage).toHaveBeenCalledWith(
					{ type: CONNECTION_FAILED_MESSAGE, ...flow, reason: expected },
					window.location.origin,
				);
			} finally {
				act(() => root.unmount());
			}
		},
	);

	it("reports a provider failure without redeeming anything", async () => {
		vi.useFakeTimers();
		const postMessage = vi.fn();
		const close = vi.fn();
		vi.stubGlobal("opener", { postMessage });
		vi.stubGlobal("close", close);
		const flow = {
			nonce: "unique",
			appId: "provider",
			effectiveScope: "tenant",
			ticket: "raw-ticket",
		};
		window.sessionStorage.setItem(CONNECT_FLOW_KEY, JSON.stringify(flow));
		callbackState.connectError = "reauth_required";
		const { container, root } = await render();
		try {
			// The failed-connect guard notifies synchronously from the effect —
			// once per StrictMode replay.
			await actUntil(() => postMessage.mock.calls.length >= 1);
			expect(redeem).not.toHaveBeenCalled();
			expect(container.querySelector('[role="alert"]')).not.toBeNull();
			expect(
				container.querySelector('a[href="/admin/connections"]')?.textContent,
			).toContain("Return to connections");
			expect(postMessage).toHaveBeenCalledWith(
				{
					type: CONNECTION_FAILED_MESSAGE,
					nonce: "unique",
					appId: "provider",
					effectiveScope: "tenant",
					reason: "reauth_required",
				},
				window.location.origin,
			);
			act(() => vi.advanceTimersByTime(2000));
			expect(close).not.toHaveBeenCalled();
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
			expect(container.textContent).toContain(
				"not started from your own sign-in",
			);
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
		{
			error: { code: "FORBIDDEN" },
			message: "started by someone else",
			reason: "ticket_rejected",
		},
		{
			error: {
				code: "CONFLICT",
				data: { reason: "account_identity_mismatch" },
			},
			message: "Reconnect with the original account",
			reason: "account_identity_mismatch",
		},
	])(
		"keeps $reason visible and tells the opener",
		async ({ error, message, reason }) => {
			vi.useFakeTimers();
			const postMessage = vi.fn();
			const close = vi.fn();
			vi.stubGlobal("opener", { postMessage });
			vi.stubGlobal("close", close);
			redeem.mockRejectedValue(error);
			const flow = {
				nonce: "unique",
				appId: "provider",
				effectiveScope: "user",
				connectionInstanceId: "slot",
				ticket: "someone-elses-ticket",
			};
			window.sessionStorage.setItem(CONNECT_FLOW_KEY, JSON.stringify(flow));
			const { container, root } = await render();
			try {
				await actUntil(() => postMessage.mock.calls.length === 1);
				expect(container.textContent).toContain("Not connected");
				expect(container.textContent).toContain(message);
				expect(postMessage).toHaveBeenCalledWith(
					{
						type: CONNECTION_FAILED_MESSAGE,
						nonce: "unique",
						appId: "provider",
						effectiveScope: "user",
						connectionInstanceId: "slot",
						reason,
					},
					window.location.origin,
				);
				act(() => vi.advanceTimersByTime(2000));
				expect(close).not.toHaveBeenCalled();
			} finally {
				act(() => root.unmount());
			}
		},
	);

	it("keeps a native CIMD failure visible and reports its reason", async () => {
		vi.useFakeTimers();
		const postMessage = vi.fn();
		const close = vi.fn();
		vi.stubGlobal("opener", { postMessage });
		vi.stubGlobal("close", close);
		callbackState.status = "error";
		callbackState.reason = "vault_upload_failed";
		callbackState.provider = "cloudflare";
		const flow = {
			nonce: "cloudflare-flow",
			appId: "cloudflare",
			effectiveScope: "tenant",
		};
		window.sessionStorage.setItem(CONNECT_FLOW_KEY, JSON.stringify(flow));
		const { container, root } = await render(false);
		try {
			await actUntil(() => postMessage.mock.calls.length === 1);
			expect(container.textContent).toContain("Not connected");
			expect(container.textContent).toContain("credential vault");
			expect(postMessage).toHaveBeenCalledWith(
				{
					type: CONNECTION_FAILED_MESSAGE,
					...flow,
					reason: "vault_upload_failed",
				},
				window.location.origin,
			);
			act(() => vi.advanceTimersByTime(2000));
			expect(close).not.toHaveBeenCalled();
		} finally {
			act(() => root.unmount());
		}
	});

	it("finishes a relayed provider response over the signed-in session before redeeming the ticket", async () => {
		vi.useFakeTimers();
		const postMessage = vi.fn();
		vi.stubGlobal("opener", { postMessage });
		vi.stubGlobal("close", vi.fn());
		callbackState.cimdState = "sealed";
		callbackState.cimdCode = "code";
		callbackState.cimdIss = "https://auth.example.com";
		const order: string[] = [];
		settle.mockImplementation(async () => {
			order.push("settle");
			return { status: "success", provider: "provider" };
		});
		redeem.mockImplementation(async () => {
			order.push("redeem");
			return {
				appId: "provider",
				scope: "tenant",
				connectionInstanceId: null,
				recorded: false,
			};
		});
		const flow = {
			nonce: "relayed",
			appId: "provider",
			effectiveScope: "tenant",
			ticket: "raw-ticket",
		};
		window.sessionStorage.setItem(CONNECT_FLOW_KEY, JSON.stringify(flow));
		const { container, root } = await render();
		try {
			await actUntil(() => postMessage.mock.calls.length === 1);
			expect(settle).toHaveBeenCalledTimes(1);
			expect(settle).toHaveBeenCalledWith({
				state: "sealed",
				code: "code",
				iss: "https://auth.example.com",
			});
			expect(order).toEqual(["settle", "redeem"]);
			expect(container.textContent).toContain("Authorization returned");
			expect(postMessage.mock.calls[0]![0]).toMatchObject({
				type: CONNECTION_COMPLETE_MESSAGE,
				nonce: "relayed",
			});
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
		const { container, root } = await render(false);
		try {
			await actUntil(() => postMessage.mock.calls.length === 1);
			expect(redeem).not.toHaveBeenCalled();
			expect(container.textContent).toContain("Not connected");
			expect(postMessage.mock.calls[0]![0]).toMatchObject({
				type: CONNECTION_FAILED_MESSAGE,
				nonce: "refused",
			});
		} finally {
			act(() => root.unmount());
		}
	});
});
