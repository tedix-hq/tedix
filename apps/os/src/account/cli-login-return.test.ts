import { describe, expect, it } from "vite-plus/test";
import {
	buildCliLoginBrokerTarget,
	buildCliLoginReturnTarget,
} from "./cli-login-return";

describe("buildCliLoginReturnTarget", () => {
	it("rejects a non-loopback redirect attempt via port injection", () => {
		for (const port of [
			"8976@evil.com",
			"8976/../..",
			"0",
			"65536",
			"-1",
			"abc",
			"",
			null,
		]) {
			expect(
				buildCliLoginReturnTarget({
					port,
					state: "s",
					organization: "acme",
					tenant: "org_123",
				}),
			).toBeNull();
		}
	});

	it("rejects a malformed or missing state nonce", () => {
		for (const state of ["", "   ", null, "a b", "a/b", "x".repeat(201)]) {
			expect(
				buildCliLoginReturnTarget({
					port: "8976",
					state,
					organization: "acme",
					tenant: "org_123",
				}),
			).toBeNull();
		}
	});

	it("rejects a missing or malformed Descope tenant binding", () => {
		for (const tenant of [
			"",
			"has space",
			"https://evil.example",
			"x".repeat(201),
		]) {
			expect(
				buildCliLoginReturnTarget({
					port: "8976",
					state: "s",
					organization: "acme",
					tenant,
				}),
			).toBeNull();
		}
	});
});

describe("buildCliLoginBrokerTarget", () => {
	it("rejects duplicate tenants and unrecognized permission names", () => {
		const input = {
			port: "8976",
			state: "abc-123",
			organization: "tedix",
			tenant: "org_tedix",
		};
		expect(
			buildCliLoginBrokerTarget({
				...input,
				selections: [
					{ organization: "tedix", tenant: "org_tedix" },
					{ organization: "other", tenant: "org_tedix" },
				],
			}),
		).toBeNull();
		expect(
			buildCliLoginBrokerTarget({ ...input, scopes: ["platform:root"] }),
		).toBeNull();
	});
});
