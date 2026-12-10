import { describe, expect, it } from "vite-plus/test";
import {
	buildCertMeterEvent,
	CERT_METER_VALUE,
	type CertStripeClient,
	runMeterCertification,
	verifyTestModeKey,
} from "./stripe-certification";

describe("verifyTestModeKey", () => {
	it.each([
		["live secret", "sk_live_abc123"],
		["restricted key", "rk_live_abc123"],
		["publishable key", "pk_test_abc123"],
		["garbage", "not-a-key"],
	])("fails closed for a %s", (_label, key) => {
		expect(verifyTestModeKey(key)).toEqual({
			ok: false,
			reason: "not_test_mode",
		});
	});
});

describe("buildCertMeterEvent", () => {
	it("never targets the production token_usage meter", () => {
		const event = buildCertMeterEvent({ customerId: "c", runKey: "r1" });
		expect(event.eventName).not.toBe("token_usage");
	});
});

describe("runMeterCertification", () => {
	it("fails certification when the duplicate double-counts", async () => {
		const stripe: CertStripeClient = {
			retrieveAccountId: () => Promise.resolve("acct_test_cert"),
			ensureMeter: () => Promise.resolve("mtr_cert"),
			ensureCustomer: () => Promise.resolve("cus_cert"),
			createMeterEvent: (event) =>
				Promise.resolve({ identifier: event.identifier }),
			readMeterSummaryValue: () => Promise.resolve(CERT_METER_VALUE * 2),
		};
		const receipt = await runMeterCertification({
			stripe,
			runKey: "run-1",
			now: () => new Date("2026-07-29T00:00:00.000Z"),
			summaryPoll: { attempts: 1, delayMs: 0 },
		});
		expect(receipt.mode).toBe("failed");
		expect(receipt.error).toContain("double-counted");
	});
});
