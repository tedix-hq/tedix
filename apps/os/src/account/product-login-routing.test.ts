// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { resolveProductLoginIntent } from "./product-login-routing";

const INTENT = "request_1234567890abcdefghij";

afterEach(() => vi.unstubAllGlobals());

describe("central product login routing", () => {
	it("uses the installation auth host only on its exact OS login origin", () => {
		vi.stubGlobal("__OS_URL__", "https://os.acme.example");
		vi.stubGlobal("__SESSION_BROKER_URL__", "https://auth.acme.example");
		expect(
			resolveProductLoginIntent(
				`https://os.acme.example/login?intent=${INTENT}`,
			),
		).toMatchObject({
			authorizeUrl: `https://auth.acme.example/tedix/session/authorize?intent=${INTENT}`,
		});
		expect(
			resolveProductLoginIntent(`https://os.tedix.dev/login?intent=${INTENT}`),
		).toBeNull();
	});

	it("returns only the fixed auth-host authorize URL", () => {
		expect(
			resolveProductLoginIntent(
				`https://os.tedix.dev/login?intent=${INTENT}&surface=cms&return_to=https://evil.example`,
			),
		).toEqual({
			authorizeUrl: `https://auth.tedix.dev/tedix/session/authorize?intent=${INTENT}`,
			intentId: INTENT,
			skipOrganizationPreparation: false,
		});
	});
});
