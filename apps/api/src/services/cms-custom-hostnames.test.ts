import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	createCmsCustomHostname,
	createCmsDomainVerificationToken,
	cmsCustomHostnameTarget,
	cmsDomainVerificationName,
	verifyCmsDnsChallenge,
	verifyCmsDnsTarget,
} from "./cms-custom-hostnames";
import { organizationHostnameProvider } from "./organization-custom-hostnames";

const env = {
	CF_CMS_SAAS_ZONE_ID: "00000000000000000000000000000001",
	CF_CMS_HOSTNAMES_TOKEN: "scoped-test-token",
	CF_CMS_SAAS_TARGET_DOMAIN: "cms.tedix.dev",
};

afterEach(() => vi.unstubAllGlobals());

describe("CMS custom hostname provider", () => {
	it("fails closed without the scoped provider credential or target", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		await expect(
			createCmsCustomHostname(
				{ ...env, CF_CMS_HOSTNAMES_TOKEN: "" },
				"blog.example.com",
			),
		).rejects.toThrow(/not configured/);
		expect(() =>
			cmsCustomHostnameTarget(
				{ ...env, CF_CMS_SAAS_TARGET_DOMAIN: "" },
				"alpha",
			),
		).toThrow(/not configured/);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("rejects a provider identity mismatch and platform hostnames", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(
				Response.json({
					success: true,
					result: { id: "provider-a", hostname: "other.example.com" },
				}),
			),
		);
		await expect(
			createCmsCustomHostname(env, "blog.example.com"),
		).rejects.toThrow(/invalid identity/);
		await expect(createCmsCustomHostname(env, "os.tedix.dev")).rejects.toThrow(
			/Invalid CMS custom hostname/,
		);
	});
});

describe("CMS domain DNS proof", () => {
	it("reports an unreadable DNS response for an HTML 200", async () => {
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<html>")));

		await expect(
			verifyCmsDnsChallenge("blog.example.com", "a".repeat(64)),
		).rejects.toThrow(/^CMS DNS check returned an unreadable response$/);
	});

	it("treats a non-array DNS answer as no records", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(Response.json({ Status: 0, Answer: {} })),
		);

		await expect(
			verifyCmsDnsChallenge("blog.example.com", "a".repeat(64)),
		).resolves.toBe(false);
	});

	it("requires a fresh challenge and the site's exact tenant CNAME", async () => {
		const token = createCmsDomainVerificationToken();
		expect(token).toMatch(/^[a-f0-9]{64}$/);
		const hostname = "blog.example.com";
		const name = cmsDomainVerificationName(hostname);
		const target = cmsCustomHostnameTarget(env, "alpha");
		const fetchMock = vi.fn().mockImplementation((url: URL) => {
			const question = new URL(String(url));
			return Promise.resolve(
				Response.json({
					Status: 0,
					Answer:
						question.searchParams.get("type") === "TXT"
							? [{ name: `${name}.`, type: 16, data: `"${token}"` }]
							: [{ name: `${hostname}.`, type: 5, data: `${target}.` }],
				}),
			);
		});
		vi.stubGlobal("fetch", fetchMock);
		expect(await verifyCmsDnsChallenge(hostname, token)).toBe(true);
		expect(await verifyCmsDnsTarget(hostname, target)).toBe(true);
		expect(await verifyCmsDnsTarget(hostname, "beta.cms.tedix.dev")).toBe(
			false,
		);
	});
});

it("rejects OS hostname provider config that points at CMS targets", async () => {
	const osEnv = {
		CF_OS_SAAS_ZONE_ID: "00000000000000000000000000000001",
		CF_OS_HOSTNAMES_TOKEN: "scoped-os-token",
		CF_OS_SAAS_TARGET_DOMAIN: "domains.tedix.dev",
		CF_OS_CUSTOM_ORIGIN: "os-origin.tedix.dev",
	};
	for (const invalid of [
		{ ...osEnv, CF_OS_SAAS_TARGET_DOMAIN: "" },
		{ ...osEnv, CF_OS_SAAS_TARGET_DOMAIN: "cms.tedix.dev" },
		{ ...osEnv, CF_OS_SAAS_TARGET_DOMAIN: "alpha.cms.tedix.dev" },
		{ ...osEnv, CF_OS_SAAS_TARGET_DOMAIN: "https://domains.tedix.dev" },
		{ ...osEnv, CF_OS_CUSTOM_ORIGIN: "" },
		{ ...osEnv, CF_OS_CUSTOM_ORIGIN: "cms.tedix.dev" },
		{ ...osEnv, CF_OS_CUSTOM_ORIGIN: "192.0.2.1" },
		{ ...osEnv, CF_OS_CUSTOM_ORIGIN: "configured-via-private-overlay" },
	]) {
		expect(() => organizationHostnameProvider(invalid)).toThrow(
			/not configured/,
		);
	}
	await expect(
		verifyCmsDnsTarget("share.example.com", "cms.tedix.dev", "os"),
	).rejects.toThrow(/Invalid CMS SaaS target/);
});
