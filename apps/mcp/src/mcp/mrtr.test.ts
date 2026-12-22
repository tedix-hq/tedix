import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	resolveRequestStateKey,
	signRequestState,
	verifyRequestState,
} from "./mrtr";

const SIGNING_KEY = "test-signing-key-at-least-32-bytes-long";

const request = {
	toolId: "delete_app",
	organizationId: "org-1",
	signingKey: SIGNING_KEY,
};

describe("requestState codec (SDK-backed)", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("rejects retries under another signing key or organization", async () => {
		const requestState = await signRequestState(request);
		await expect(
			verifyRequestState({
				...request,
				requestState,
				signingKey: "other-signing-key-also-32-bytes-long!!",
			}),
		).resolves.toEqual({ ok: false, reason: "signature_mismatch" });
		await expect(
			verifyRequestState({ ...request, requestState, organizationId: "org-2" }),
		).resolves.toEqual({ ok: false, reason: "org_mismatch" });
	});

	it("accepts only the original user's approval on retry", async () => {
		const user = { ...request, subjectUserId: "user-a" };
		const requestState = await signRequestState({
			...user,
			signingKey: resolveRequestStateKey({
				ENVIRONMENT: "production",
				PLATFORM_SERVICE_TOKEN: SIGNING_KEY,
			}),
		});
		await expect(
			verifyRequestState({ ...user, requestState, subjectUserId: "user-b" }),
		).resolves.toEqual({ ok: false, reason: "user_mismatch" });
		await expect(
			verifyRequestState({ ...user, requestState }),
		).resolves.toMatchObject({ ok: true });
		// A state minted for a machine caller cannot open a user's gate.
		await expect(
			verifyRequestState({
				...user,
				requestState: await signRequestState(request),
			}),
		).resolves.toEqual({ ok: false, reason: "user_mismatch" });
	});

	it("rejects an expired token (>5 minutes old)", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
		const requestState = await signRequestState(request);

		vi.setSystemTime(new Date("2026-01-01T00:05:01Z"));
		await expect(
			verifyRequestState({ ...request, requestState }),
		).resolves.toEqual({
			ok: false,
			reason: "expired",
		});
	});
});

describe("resolveRequestStateKey", () => {
	it("fails closed in production instead of using the dev fallback", () => {
		expect(() =>
			resolveRequestStateKey({ ENVIRONMENT: "production" }),
		).toThrow();
		expect(() =>
			resolveRequestStateKey({
				PLATFORM_SERVICE_TOKEN: "",
				ENVIRONMENT: "production",
			}),
		).toThrow();
	});
});
