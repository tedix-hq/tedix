import { describe, expect, test } from "vite-plus/test";
import { isTelegramSecretPilotTarget } from "@tedix/db/utils/telegram-secret-pilot";
import {
	operatorReceipt,
	pilotReceiptFromAdminFetch,
} from "./telegram-secret-pilot";

describe("owner-local Telegram token pilot transport", () => {
	test("keeps ciphertext and unapproved runtime fields from the operator", () => {
		const step = pilotReceiptFromAdminFetch({
			ok: true,
			status: 200,
			json: {
				ok: true,
				revision: 3,
				legacyCiphertext: "CIPHERTEXT",
				token: "PLAINTEXT",
			},
		});
		expect(step.legacyCiphertext).toBe("CIPHERTEXT");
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
