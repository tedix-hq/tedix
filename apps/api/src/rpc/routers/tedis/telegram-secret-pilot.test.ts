import { beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { isTelegramSecretPilotTarget } from "@tedix/db/utils/telegram-secret-pilot";
import type { BaseContext } from "./helpers";
import {
	operatorReceipt,
	pilotReceiptFromAdminFetch,
	runPilotPhase,
} from "./telegram-secret-pilot";

const mocks = vi.hoisted(() => ({
	audit: vi.fn(),
	runtime: vi.fn(),
	deleted: vi.fn(async () => true),
	upserted: vi.fn(),
}));
vi.mock("./runtime-admin", () => ({ agentAdminFetch: mocks.runtime }));
vi.mock("@tedix/db/queries/tedi-secrets", () => ({
	getTediSecret: async () => ({ id: "secret-1", encryptedValue: "CIPHERTEXT" }),
	deleteTediSecret: mocks.deleted,
	upsertTediSecret: mocks.upserted,
}));
vi.mock("../../audit-helpers", async (original) => ({
	...(await original<typeof import("../../audit-helpers")>()),
	emitAuditEvent: mocks.audit,
}));

describe("owner-local Telegram token pilot transport", () => {
	test("keeps ciphertext and unapproved runtime fields from the operator", () => {
		const step = pilotReceiptFromAdminFetch({
			ok: true,
			status: 200,
			json: {
				ok: true,
				revision: 3,
				sharedCiphertext: "CIPHERTEXT",
				token: "PLAINTEXT",
			},
		});
		expect(step.sharedCiphertext).toBe("CIPHERTEXT");
		const receipt = operatorReceipt(step, "rollback", true);
		expect(receipt).toEqual({
			ok: true,
			revision: 3,
			phase: "rollback",
			sharedCopyPresent: true,
		});
		expect(JSON.stringify(receipt)).not.toMatch(/CIPHERTEXT|PLAINTEXT/);
	});

	test("names a runtime refusal by its fixed code only", () => {
		expect(() =>
			pilotReceiptFromAdminFetch({
				ok: false,
				status: 409,
				json: { error: "revision_conflict", detail: "PLAINTEXT" },
			}),
		).toThrow(/^Telegram secret pilot refused: runtime 409 revision_conflict$/);
		expect(() =>
			pilotReceiptFromAdminFetch({
				ok: false,
				status: 500,
				json: { error: "Leaked PLAINTEXT" },
			}),
		).toThrow(/^Telegram secret pilot refused: runtime 500 unclassified$/);
		expect(() =>
			pilotReceiptFromAdminFetch({
				error: "socket closed near PLAINTEXT",
				failure: "transport_failure",
			}),
		).toThrow(/^Telegram secret pilot unavailable: transport_failure$/);
	});

	test("applies to the one designated tedi only", () => {
		const env = { TELEGRAM_SECRET_PILOT: "org-1:tedi-1" };
		expect(isTelegramSecretPilotTarget(env, "org-1", "tedi-1")).toBe(true);
		expect(isTelegramSecretPilotTarget(env, "org-2", "tedi-1")).toBe(false);
		expect(isTelegramSecretPilotTarget(env, "org-1", "tedi-2")).toBe(false);
		expect(isTelegramSecretPilotTarget({}, "org-1", "tedi-1")).toBe(false);
		expect(isTelegramSecretPilotTarget(env, null, "tedi-1")).toBe(false);
	});
});

describe("owner-local Telegram token pilot audit", () => {
	const tedi = { id: "tedi-1", slug: null, organizationId: "org-1" };
	const context = {
		authType: "user",
		db: {},
		env: {},
		user: { sub: "admin", roles: ["platform-admin"] },
	} as unknown as BaseContext;
	const runtimeReply = {
		ok: true,
		revision: 4,
		currentKeyOnly: true,
		restore: { revision: 4, matches: true, staleCheckpoint: "none" },
		sharedCiphertext: "CIPHERTEXT",
	};
	beforeEach(() => {
		mocks.audit.mockReset();
		mocks.runtime.mockReset();
		mocks.runtime.mockResolvedValue({
			ok: true,
			status: 200,
			json: runtimeReply,
		});
	});

	test.each([
		["migrate", { sharedCopyPresent: true }],
		["retire", { sharedCopyPresent: false, removed: true }],
		["rollback", { sharedCopyPresent: true }],
	] as const)(
		"%s writes one row naming the tedi and phase, without the token",
		async (phase, extra) => {
			await runPilotPhase(context, tedi, phase);
			expect(mocks.audit).toHaveBeenCalledTimes(1);
			const event = mocks.audit.mock.calls[0]?.[1];
			expect(event).toMatchObject({
				organizationId: "org-1",
				actorId: "admin",
				action: `tedi.telegram_secret_pilot.${phase}`,
				resourceType: "tedi",
				resourceId: "tedi-1",
				metadata: { phase, revision: 4, ...extra },
			});
			expect(JSON.stringify(event)).not.toContain("CIPHERTEXT");
		},
	);

	test("a refused retire changes nothing and writes no row", async () => {
		mocks.runtime.mockResolvedValue({
			ok: true,
			status: 200,
			json: { ok: true, currentKeyOnly: false },
		});
		await expect(runPilotPhase(context, tedi, "retire")).rejects.toThrow(
			/Verify owner-local recovery/,
		);
		expect(mocks.audit).not.toHaveBeenCalled();
	});
});
