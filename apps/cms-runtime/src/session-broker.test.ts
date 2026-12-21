import { describe, expect, it } from "vite-plus/test";
import type { SessionBrokerRpc } from "@tedix/auth/session-broker";
import {
	CMS_BROKER_SESSION_COOKIE,
	CMS_FORWARDED_USER_AUTH_HEADER,
} from "./session-broker-config";
import {
	cmsAuthRejectionCodes,
	diagnoseCmsProductSession,
	diagnoseCmsTenantRejection,
} from "./session-broker-diagnostics";
import {
	handleCmsSessionBroker,
	withCmsProductSession,
} from "./session-broker";

function unsignedSession(claims: Record<string, unknown>): string {
	return `header.${btoa(JSON.stringify(claims)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_")}.signature`;
}

const broker: SessionBrokerRpc = {
	async createIntent(input) {
		expect(input.tenantId).toBe("org_tedix");
		return {
			authorizeUrl:
				"https://auth.tedix.dev/tedix/session/authorize?intent=intent_123456789012345678901234",
			expiresAt: Math.floor(Date.now() / 1000) + 60,
			intentId: "intent_123456789012345678901234",
		};
	},
	async exchangeCode() {
		return { kind: "logout" };
	},
};

const env = {
	CMS_SESSION_BROKER: broker,
	ENVIRONMENT: "production",
};

function cmsRequest(path: string, headers?: HeadersInit): Request {
	return new Request(new URL(path, "https://tedix.cms.tedix.dev"), { headers });
}

function brokerRequest(path: string, headers?: HeadersInit, environment = env) {
	return handleCmsSessionBroker(
		cmsRequest(path, headers),
		environment,
		"org_tedix",
		"tedix",
	);
}

describe("CMS product session broker", () => {
	it.each([
		[
			"/_emdash/admin/posts?view=draft",
			"%2F_emdash%2Fadmin%2Fposts%3Fview%3Ddraft",
		],
		["/_emdash/admin/login", "%2F_emdash%2Fadmin"],
	])(
		"routes signed-out navigation from %s through the broker",
		async (path, target) => {
			const response = await brokerRequest(path, {
				Accept: "text/html",
				Cookie: "DS=legacy",
			});
			expect(response?.status).toBe(302);
			expect(response?.headers.get("location")).toBe(
				`https://tedix.cms.tedix.dev/_emdash/api/auth/session-broker/continue?redirect_to=${target}`,
			);
		},
	);

	it("rejects a start from another Tedix surface but binds a direct start to the CMS tenant", async () => {
		const path =
			"/_emdash/api/auth/session-broker/start?redirect_to=%2F_emdash%2Fadmin";
		const crossOrigin = await brokerRequest(path, {
			"Sec-Fetch-Site": "same-site",
		});
		expect(crossOrigin?.status).toBe(403);

		const direct = await brokerRequest(path, { "Sec-Fetch-Site": "none" });
		expect(direct?.status).toBe(302);
		expect(direct?.headers.get("location")).toContain(
			"https://auth.tedix.dev/tedix/session/authorize?intent=",
		);
	});

	it.each([
		["%2F_emdash%2Fadmin%2Fposts", "%2F_emdash%2Fadmin%2Fposts"],
		["https%3A%2F%2Fevil.example", "%2F_emdash%2Fadmin"],
	])(
		"re-issues sign-in from the CMS origin with a safe target for %s",
		async (redirect, target) => {
			const response = await brokerRequest(
				`/_emdash/api/auth/session-broker/continue?redirect_to=${redirect}`,
				{ Accept: "text/html", "Sec-Fetch-Site": "same-site" },
			);
			expect(response?.status).toBe(200);
			expect(await response?.text()).toContain(
				`content="0; url=/_emdash/api/auth/session-broker/start?redirect_to=${target}"`,
			);
		},
	);

	it("never dispatches the CMS login document into an authenticated tenant bundle", async () => {
		const response = await brokerRequest("/_emdash/admin/login", {
			Accept: "text/html",
			Cookie: `${CMS_BROKER_SESSION_COOKIE}=broker-session`,
		});
		expect(response?.status).toBe(302);
		expect(response?.headers.get("location")).toBe(
			"https://tedix.cms.tedix.dev/_emdash/admin",
		);
	});

	it.each([
		["production", "https://tedix.cms.tedix.dev"],
		["development", "https://tedix.cms.tedix.tech"],
	])(
		"canonicalizes custom-domain admin navigation in %s",
		async (environment, origin) => {
			const response = await brokerRequest(
				"https://blog.example.com/_emdash/admin/posts?view=draft",
				{ Accept: "text/html" },
				{ ...env, ENVIRONMENT: environment },
			);
			expect(response?.status).toBe(302);
			expect(response?.headers.get("location")).toBe(
				`${origin}/_emdash/admin/posts?view=draft`,
			);
			expect(response?.headers.get("cache-control")).toBe("no-store");
		},
	);
});

function projectSession(headers: HeadersInit) {
	return withCmsProductSession(
		cmsRequest("/_emdash/api/posts", headers),
		"shared_secret",
	).headers;
}

describe("CMS tenant session projection", () => {
	it("canonicalizes only the host-only product session for external auth", () => {
		const headers = projectSession({
			Cookie: `keep=value; DS=legacy; ${CMS_BROKER_SESSION_COOKIE}=broker`,
		});
		expect(headers.get("Authorization")).toBeNull();
		expect(headers.get("Cookie")).toBe("keep=value; DS=broker");
	});

	it.each([
		[
			"browser session",
			{ Cookie: `DS=legacy; ${CMS_BROKER_SESSION_COOKIE}=browser` },
		],
		[
			"attested Studio session",
			{
				Cookie: "DS=aaa.bbb.ccc",
				[CMS_FORWARDED_USER_AUTH_HEADER]: "shared_secret",
			},
		],
	] as const)(
		"preserves explicit Bearer authority over a %s",
		(_, sessionHeaders) => {
			const headers = projectSession({
				...sessionHeaders,
				Authorization: "Bearer ec_pat_explicit",
			});
			expect(headers.get("Authorization")).toBe("Bearer ec_pat_explicit");
			expect(headers.get("Cookie")).toBeNull();
		},
	);

	it.each([
		["missing", ""],
		[
			"duplicate",
			`; ${CMS_BROKER_SESSION_COOKIE}=one; ${CMS_BROKER_SESSION_COOKIE}=two`,
		],
		["empty", `; ${CMS_BROKER_SESSION_COOKIE}=`],
	])(
		"never falls back to legacy DS when the product session is %s",
		(_, productCookies) => {
			const headers = projectSession({
				Cookie: `keep=value; DS=legacy${productCookies}`,
			});
			expect(headers.get("Authorization")).toBeNull();
			expect(headers.get("Cookie")).toBe("keep=value");
		},
	);

	it("keeps an attested Studio user session without passing admin authority", () => {
		const headers = projectSession({
			Cookie: "keep=value; DS=aaa.bbb.ccc",
			[CMS_FORWARDED_USER_AUTH_HEADER]: "shared_secret",
		});
		expect(headers.get("Cookie")).toBe("keep=value; DS=aaa.bbb.ccc");
		expect(headers.get("X-Tedix-CMS-Internal-Auth")).toBeNull();
		expect(headers.get(CMS_FORWARDED_USER_AUTH_HEADER)).toBe("");
	});

	it.each([
		["invalid attestation", "wrong_secret", "DS=aaa.bbb.ccc"],
		["ambiguous cookies", "shared_secret", "DS=aaa.bbb.ccc; DS=ddd.eee.fff"],
	])("strips a Studio user session with %s", (_, attestation, cookie) => {
		const headers = projectSession({
			Cookie: cookie,
			[CMS_FORWARDED_USER_AUTH_HEADER]: attestation,
		});
		expect(headers.get("Cookie")).toBeNull();
		expect(headers.get(CMS_FORWARDED_USER_AUTH_HEADER)).toBe("");
	});
});

describe("CMS product session diagnostic", () => {
	it.each([
		{
			name: "a current tenant session with a URL issuer",
			tenant: "org_tedix",
			lifetime: 60,
			issuer: "https://auth.tedix.dev/v1/apps/P-test",
			expected: {
				dctMatchesTenant: true,
				expiresInFuture: true,
				issuerIsProjectId: false,
			},
		},
		{
			name: "an expired session for another tenant with a bare issuer",
			tenant: "org_other",
			lifetime: -60,
			issuer: "P-test",
			expected: {
				dctMatchesTenant: false,
				expiresInFuture: false,
				issuerIsProjectId: true,
			},
		},
	])(
		"reports only claim-shape diagnostics for $name",
		({ tenant, lifetime, issuer, expected }) => {
			const session = unsignedSession({
				aud: "P-test",
				dct: tenant,
				email: "private@example.com",
				exp: Math.floor(Date.now() / 1000) + lifetime,
				iss: issuer,
				sub: "user-private",
			});
			const diagnostic = diagnoseCmsProductSession(
				cmsRequest("/_emdash/admin", {
					Cookie: `${CMS_BROKER_SESSION_COOKIE}=${session}`,
				}),
				{ projectId: "P-test", tenantId: "org_tedix" },
			);
			expect(diagnostic).toEqual({
				audienceMatchesProject: true,
				hasEmail: true,
				hasSubject: true,
				issuerMatchesProject: true,
				...expected,
			});
		},
	);
});

describe("CMS tenant rejection diagnostic", () => {
	it.each([
		new Headers({ Cookie: "keep=value; DS=private-session" }),
		new Headers({ Authorization: "Bearer private-token" }),
	])(
		"reports projected authentication without returning its value",
		(headers) => {
			const diagnostic = diagnoseCmsTenantRejection(
				new Request(
					"https://tenant.cms.tedix.dev/_emdash/admin?email=private@example.com",
					{ headers },
				),
				new Response(null, {
					status: 302,
					headers: {
						Location:
							"https://private@example.com:secret@auth.example.com/_emdash/api/auth/session-broker/start?token=private-token#private-fragment",
					},
				}),
			);
			expect(diagnostic).toEqual({
				hasProjectedSession: true,
				redirectPath: "/_emdash/api/auth/session-broker/start",
			});
		},
	);

	it("reports a dropped session and a relative broker redirect", () => {
		expect(
			diagnoseCmsTenantRejection(
				new Request("https://tenant.cms.tedix.dev/_emdash/admin", {
					headers: {
						Cookie: `${CMS_BROKER_SESSION_COOKIE}=private; DS=; other=private`,
						Authorization: "Bearer ",
					},
				}),
				new Response(null, {
					status: 302,
					headers: {
						Location:
							"/_emdash/api/auth/session-broker/start?redirect_to=private",
					},
				}),
			),
		).toEqual({
			hasProjectedSession: false,
			redirectPath: "/_emdash/api/auth/session-broker/start",
		});
	});

	it.each([null, "http://[", "javascript:private-secret"])(
		"omits missing, malformed or non-HTTP redirect paths (%s)",
		(location) => {
			expect(
				diagnoseCmsTenantRejection(
					new Request("https://tenant.cms.tedix.dev/_emdash/admin"),
					new Response(null, {
						status: 401,
						headers: location === null ? {} : { Location: location },
					}),
				),
			).toEqual({ hasProjectedSession: false, redirectPath: null });
		},
	);
});

it("deduplicates safe CMS auth rejection codes and drops raw log data", () => {
	const event = "cms.descope_auth_rejected";
	const expired = JSON.stringify({
		event,
		code: "jwt_validation:ERR_JWT_EXPIRED",
		message: "private@example.com",
	});
	expect(
		cmsAuthRejectionCodes([
			{ message: ["private@example.com secret", expired, expired] },
			{ message: JSON.stringify({ event, code: "issuer_mismatch" }) },
			{
				message: JSON.stringify({
					event: "untrusted",
					code: "missing_session",
				}),
			},
			{
				message: JSON.stringify({
					event,
					code: "jwt_validation:private@example.com",
				}),
			},
		]),
	).toEqual(["jwt_validation:ERR_JWT_EXPIRED", "issuer_mismatch"]);
});
