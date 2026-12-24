// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	emailedDesktopAppLink,
	emailedLinkTarget,
	resolveProductLoginIntent,
} from "./product-login-routing";

const INTENT = "request_1234567890abcdefghij";

afterEach(() => vi.unstubAllGlobals());

describe("emailed Desktop sign-in", () => {
	const href = `https://os.example/login?intent=${INTENT}&desktop=nightly`;
	it.each([
		["TedixDesktop/1", "tedix:"],
		["TedixDesktop/2 TedixChannel/stable", "tedix:"],
		["TedixDesktop/2 TedixChannel/local", "tedix-local:"],
		["TedixDesktop/2 TedixChannel/nightly", "tedix-nightly:"],
	])("returns %s to its registered app", (agent, protocol) => {
		const email = new URL(emailedLinkTarget(href, agent));
		expect(emailedDesktopAppLink(email.href)).toBeUndefined();
		email.searchParams.set("descope-login-flow", "test");
		email.hash = "example";
		const callback = new URL(emailedDesktopAppLink(email.href)!);
		expect(callback.protocol).toBe(protocol);
		expect(callback.host).toBe("sign-in");
		expect(callback.searchParams.get("link")).toBe(email.href);
	});
	it("does not open an app for browser, unknown or ambiguous destinations", () => {
		const continuation = `${href}&descope-login-flow=test`;
		for (const agent of ["Safari", "TedixDesktop/2 TedixChannel/other"]) {
			expect(
				emailedDesktopAppLink(emailedLinkTarget(continuation, agent)),
			).toBeUndefined();
		}
		expect(
			emailedDesktopAppLink(continuation.replace("nightly", "other")),
		).toBeUndefined();
		expect(emailedDesktopAppLink(`${continuation}&desktop=1`)).toBeUndefined();
	});
});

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
