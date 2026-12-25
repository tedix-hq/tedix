import type { CmsDatabase } from "@tedix/db/queries/cms-control-plane/client";
import type { JWTPayload } from "@tedix/auth/types";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	CMS_HUMAN_ASSERTION_HEADER,
	CMS_HUMAN_IDENTITY_HEADER,
	decodeCmsHumanIdentity,
	mintCmsHumanAssertion,
} from "../../../cms-runtime/src/tenant-human-auth";
import { authenticate } from "../../templates/tedix/src/auth/descope";
import {
	cmsAuditActor,
	describeCmsHumanAuthDenial,
	mapCmsEditorialRole,
	requiresCmsHumanAuth,
	resolveCmsHumanAuthorization,
	type CmsHumanIdentity,
} from "./cms-human-auth";
import { buildCmsAuthHeaderCandidates } from "./cms-proxy-auth";
import { mediaUpload } from "./cms-proxy-media";
import { menuSetItems } from "./cms-proxy-menu-items";
import { callCmsRest } from "./cms-proxy-rest";
import type { CmsProxyContext } from "./cms-proxy-runtime";
import { buildServiceKeyProvisionAuthCandidates } from "./service-key-auth";

const resolverStubs = vi.hoisted(() => ({
	authority: vi.fn(),
	awaitingFirstDeploy: vi.fn(),
	editorial: vi.fn(),
}));
vi.mock("./storage", () => ({
	getCmsHumanSiteAuthority: resolverStubs.authority,
	isCmsSiteAwaitingFirstThemeDeploy: resolverStubs.awaitingFirstDeploy,
}));
vi.mock("@tedix/auth/descope", () => ({
	loadUserTenantEditorialIdentity: resolverStubs.editorial,
}));
vi.mock("cloudflare:workers", () => ({
	env: {
		CMS_HUMAN_AUTH_KEY: "tenant-key",
		CMS_HUMAN_AUTH_SITE_ID: "site-one",
		CMS_HUMAN_AUTH_BUNDLE_ETAG: "bundle-one",
		ORG_SLUG: "acme",
	},
}));

const editor: CmsHumanIdentity = {
	siteId: "site-one",
	slug: "acme",
	bundleEtag: "bundle-one",
	tenantId: "org_acme",
	subject: "user-one",
	email: "editor@example.com",
	name: "李 😀",
	role: 40,
};
const viewer: CmsHumanIdentity = { ...editor, role: 10 };
const human = {
	sub: "user-one",
	client_id: "oauth-app",
	email: "stale@example.com",
	dct: "org_other",
	roles: ["owner"],
} as JWTPayload;
const machine = { sub: "machine-one", client_id: "m2m-app" } as JWTPayload;
const tedi = { ...human, sub: "tedi-cto", entityType: "tedi" } as JWTPayload;
const authority = {
	siteId: editor.siteId,
	tenantId: editor.tenantId,
	activeBundleEtag: editor.bundleEtag,
	humanAssertionBundleEtag: editor.bundleEtag,
};
const editorial = { email: editor.email, name: editor.name, roles: ["editor"] };

describe("CMS editorial authority", () => {
	const descope = { DESCOPE_PROJECT_ID: "project" };
	const resolve = (user: JWTPayload = human) =>
		resolveCmsHumanAuthorization({
			db: {} as CmsDatabase,
			descope,
			slug: editor.slug,
			user,
		});

	beforeEach(() => {
		resolverStubs.authority.mockReset().mockResolvedValue(authority);
		resolverStubs.awaitingFirstDeploy.mockReset().mockResolvedValue(false);
		resolverStubs.editorial.mockReset().mockResolvedValue(editorial);
	});

	it("uses the site's current Descope membership instead of stale token claims", async () => {
		const result = await resolve();
		expect(result).toEqual({ identity: editor, denial: null });
		expect(resolverStubs.editorial).toHaveBeenCalledWith(
			descope,
			"user-one",
			"org_acme",
		);
		expect(cmsAuditActor(human, result.identity)).toEqual({
			actorId: "user-one",
			actorType: "user",
		});
	});

	it.each([
		["an M2M token", machine],
		["a token without a subject", { email: human.email } as JWTPayload],
	] as const)("refuses %s before consulting Descope", async (_, user) => {
		expect(await resolve(user)).toEqual({
			identity: null,
			denial: { reason: "not_human_subject" },
		});
		expect(resolverStubs.editorial).not.toHaveBeenCalled();
	});

	it.each([
		["missing membership", null],
		["membership without an editorial role", { ...editorial, roles: [] }],
	] as const)(
		"denies %s despite the token's owner claim",
		async (_, record) => {
			resolverStubs.editorial.mockResolvedValueOnce(record);
			expect(await resolve()).toEqual({
				identity: null,
				denial: {
					reason: "no_editorial_role",
					slug: "acme",
					tenantId: "org_acme",
				},
			});
		},
	);

	it.each([
		["marker_stale", { ...authority, activeBundleEtag: "rollback-bundle" }],
		["marker_missing", { ...authority, humanAssertionBundleEtag: null }],
		["site_unavailable", null],
	] as const)("denies %s before consulting Descope", async (reason, record) => {
		resolverStubs.authority.mockResolvedValueOnce(record);
		expect(await resolve()).toMatchObject({
			identity: null,
			denial: { reason },
		});
		expect(resolverStubs.editorial).not.toHaveBeenCalled();
	});

	it("tells a new site's owner to deploy a theme before activating human auth", async () => {
		resolverStubs.authority.mockResolvedValueOnce(null);
		resolverStubs.awaitingFirstDeploy.mockResolvedValueOnce(true);
		const result = await resolve();
		expect(result).toMatchObject({
			identity: null,
			denial: { reason: "theme_not_deployed" },
		});
		expect(describeCmsHumanAuthDenial(result.denial!)).toMatch(
			/theme_deploy\b.*set_human_auth_activation/,
		);
	});

	it.each([
		["owner", 50],
		["Content Manager", 40],
		["Member", 40],
		["viewer", 10],
		["unrelated-role", null],
	] as const)("maps the tenant role %s to %s", (role, expected) => {
		expect(mapCmsEditorialRole([role])).toBe(expected);
	});
});

describe("CMS proxy credentials", () => {
	const serviceApiKey = "ec_pat_site_admin";
	const internalAuthToken = "shared";
	const proxy: CmsProxyContext = {
		orgSlug: "acme",
		environment: "production",
		forwardedAuth: undefined,
		serviceApiKey,
		internalAuthToken,
	};

	it.each([
		["tedi", tedi, "tedi-cto"],
		["m2m", machine, "machine-one"],
	] as const)(
		"offers the service PAT with %s attribution",
		(actorType, user, actorId) => {
			const candidates = buildCmsAuthHeaderCandidates({
				...proxy,
				humanAuthRequired: requiresCmsHumanAuth("aaa.bbb.ccc", user),
			});
			expect(candidates[0]?.headers.Authorization).toBe(
				`Bearer ${serviceApiKey}`,
			);
			expect(cmsAuditActor(user, null)).toEqual({ actorId, actorType });
		},
	);

	it.each([
		{
			label: "a verified human on a stale bundle",
			context: {
				humanAuthRequired: requiresCmsHumanAuth("aaa.bbb.ccc", human),
				humanAuthDenial: {
					reason: "marker_stale",
					slug: "acme",
					markerEtag: "bundle-one",
					activeBundleEtag: "bundle-two",
				},
			},
			message:
				/^\[UNAUTHORIZED\].*bundle-one.*bundle-two.*set_human_auth_activation/,
		},
		{
			label: "an unverified forwarded bearer",
			context: {
				humanAuthRequired: requiresCmsHumanAuth("invalid-bearer", undefined),
			},
			message: /^\[UNAUTHORIZED\].*could not be verified/,
		},
		{
			label: "a verified human without assertion transport",
			context: {
				humanAuthRequired: true,
				humanIdentity: editor,
				internalAuthToken: undefined,
			},
			message: /^\[UNAUTHORIZED\].*CMS_INTERNAL_AUTH_TOKEN/,
		},
		{
			label: "a service call without credentials",
			context: { serviceApiKey: undefined, internalAuthToken: undefined },
			message: /^\[UNAUTHORIZED\].*CMS_SERVICE_KEYS/,
		},
	] as const)(
		"refuses $label before dispatch",
		async ({ context, message }) => {
			const fetch = vi.fn(async () => Response.json({ success: true }));
			const result = await callCmsRest(
				{
					...proxy,
					...context,
					cmsDispatch: { fetch } as unknown as Fetcher,
				},
				"schema_list_collections",
				{},
			);
			expect(result.isError).toBe(true);
			const text = result.content[0]?.text;
			expect(text).toMatch(message);
			expect(text).not.toContain(serviceApiKey);
			expect(text).not.toContain(internalAuthToken);
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	it("does not use the internal admin credential to provision a PAT for a human", () => {
		expect(
			buildServiceKeyProvisionAuthCandidates({
				...proxy,
				humanAuthRequired: true,
			}),
		).toEqual([]);
	});

	it("keeps the viewer identity on media and menu calls even when the tenant denies them", async () => {
		const requests: Request[] = [];
		const ctx: CmsProxyContext = {
			...proxy,
			humanAuthRequired: true,
			humanIdentity: viewer,
			cmsDispatch: {
				fetch: async (request: Request) => {
					requests.push(request);
					return Response.json({ error: "denied" }, { status: 403 });
				},
			} as unknown as Fetcher,
		};
		const media = await mediaUpload(ctx, {
			filename: "a.txt",
			mimeType: "text/plain",
			dataBase64: "YQ==",
		});
		const menu = await menuSetItems(ctx, { name: "main", items: [] });
		expect([media.isError, menu.isError]).toEqual([true, true]);
		expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
			"/_emdash/api/media",
			"/_emdash/api/menus/main/items",
		]);
		for (const { headers } of requests) {
			expect(
				decodeCmsHumanIdentity(headers.get(CMS_HUMAN_IDENTITY_HEADER)),
			).toEqual(viewer);
			expect(headers.get("X-Tedix-CMS-Forwarded-User-Auth")).toBe(
				internalAuthToken,
			);
			expect(headers.get("Authorization")).toBeNull();
			expect(headers.get("X-Tedix-CMS-Internal-Auth")).toBeNull();
		}
	});
});

describe("assertion-aware Emdash auth adapter", () => {
	const url = "https://acme.cms.tedix.dev/_emdash/api/content?locale=de";
	const config = { tenantId: "org_acme" };

	async function signedRequest(
		options: {
			identity?: CmsHumanIdentity;
			signedUrl?: string;
			now?: number;
		} = {},
	) {
		const request = new Request(url);
		request.headers.set(
			CMS_HUMAN_ASSERTION_HEADER,
			await mintCmsHumanAssertion({
				key: "tenant-key",
				identity: options.identity ?? viewer,
				request: options.signedUrl ? new Request(options.signedUrl) : request,
				now: options.now,
			}),
		);
		return request;
	}

	it("keeps the identity and viewer role minted by the parent runtime", async () => {
		expect(await authenticate(await signedRequest(), config)).toMatchObject({
			subject: "user-one",
			email: "editor@example.com",
			name: "李 😀",
			role: 10,
		});
	});

	it.each([
		["tenant", { ...viewer, tenantId: "org_other" }],
		["site", { ...viewer, siteId: "site-other" }],
		["bundle", { ...viewer, bundleEtag: "bundle-other" }],
	] as const)(
		"rejects an assertion minted for a different %s",
		async (_, identity) => {
			await expect(
				authenticate(await signedRequest({ identity }), config),
			).rejects.toThrow("CMS human assertion is not valid for this request");
		},
	);

	it("rejects an assertion replayed on a different URL", async () => {
		const request = await signedRequest({
			signedUrl: url.replace("locale=de", "locale=en"),
		});
		await expect(authenticate(request, config)).rejects.toThrow(
			"CMS human assertion is not valid for this request",
		);
	});

	it("rejects an expired assertion", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const now = Math.floor(Date.now() / 1000);
			const request = await signedRequest({ now: now - 30 });
			await expect(authenticate(request, config)).rejects.toThrow(
				"CMS human assertion is not valid for this request",
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("rejects a modified signature before accepting the claimed role", async () => {
		const request = await signedRequest();
		const assertion = request.headers.get(CMS_HUMAN_ASSERTION_HEADER)!;
		const [payload, signature] = assertion.split(".") as [string, string];
		const firstCharacter = signature.startsWith("A") ? "B" : "A";
		request.headers.set(
			CMS_HUMAN_ASSERTION_HEADER,
			`${payload}.${firstCharacter}${signature.slice(1)}`,
		);
		await expect(authenticate(request, config)).rejects.toThrow(
			"Invalid CMS human assertion",
		);
	});
});
