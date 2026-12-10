import { describe, expect, it } from "vite-plus/test";
import type { SessionBrokerRpc } from "./session-broker";
import {
	mountSessionBroker,
	PRODUCT_SESSION_BROKER_POLICIES,
} from "./mount-session-broker";

const INTENT = "intent_123456789012345678901234";

function broker(): SessionBrokerRpc {
	return {
		async createIntent() {
			return {
				authorizeUrl: `https://auth.tedix.dev/tedix/session/authorize?intent=${INTENT}`,
				expiresAt: Math.floor(Date.now() / 1000) + 60,
				intentId: INTENT,
			};
		},
		async exchangeCode() {
			return { kind: "logout" };
		},
	};
}

describe("mountSessionBroker", () => {
	it("keeps OS and CLI product sessions distinct", () => {
		expect(PRODUCT_SESSION_BROKER_POLICIES.os.productCookie).not.toBe(
			PRODUCT_SESSION_BROKER_POLICIES.cli.productCookie,
		);
		expect(mountSessionBroker("os", broker()).productCookie).toBe(
			"__Host-tedix-os-session",
		);
		expect(mountSessionBroker("cli", broker()).productCookie).toBe(
			"__Host-tedix-cli-session",
		);
	});
});
