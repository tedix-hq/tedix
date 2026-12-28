/**
 * Tenant-isolation guards for confirmed cross-tenant defects.
 *
 * 1. Control-plane get-by-id returned ANY org's runtime profile / policy pack /
 *    workspace template set, because the handlers asserted only that the CALLER
 *    had an organization — never that the RECORD belonged to it. The
 *    update/delete siblings were correctly guarded the whole time, which is what
 *    made the gap easy to miss.
 * 2. acceptInvitation let any authenticated caller accept any pending
 *    invitation, and linked whatever `descopeUserId` the body carried.
 * 3. organizations.getBySlug returned another tenant's organization when its
 *    public slug was known, because the result was never bound to the caller.
 *
 * Foreign control-plane records and misaddressed invitations must look absent.
 */

import { MCP_GRANULAR_CAPABILITY_SCOPES } from "@tedix/api-contract/schemas/mcp-capability-scopes";
import { describe, expect, test } from "vite-plus/test";
import {
	requireOrganizationAccess as requireScopedOrganizationAccess,
	requireTediRequestIdentity,
} from "../org-scope";
import type { BaseContext } from "../orpc";
import { assertReadableControlPlaneRecord } from "./control-plane-access";
import {
	assertInvitationAddressedToCaller,
	assertInvitationLinkTarget,
} from "../../lib/member-roles";
import { requireBillingOrganization } from "./usage-ledger/shared";
import { requireOrganizationAccess } from "./organizations-base";

const ORG_A = "org-aaaa";
const ORG_B = "org-bbbb";
const forbidden = expect.objectContaining({ code: "FORBIDDEN" });
const notFound = expect.objectContaining({ code: "NOT_FOUND" });

const tenantCtx = (organizationId: string): BaseContext =>
	({ organizationId }) as unknown as BaseContext;

const platformCtx = (): BaseContext =>
	({
		organizationId: ORG_A,
		tediScopes: ["platform:admin"],
		authType: "service-binding",
	}) as unknown as BaseContext;

const record = (scope: string, organizationId: string | null) => ({
	scope,
	organizationId,
});

describe("organization resource scoping", () => {
	test.each(Object.keys(MCP_GRANULAR_CAPABILITY_SCOPES))(
		"%s cannot widen the shared object guard to a foreign tenant",
		(scope) => {
			for (const authType of ["apikey", "m2m", "tedi"] as const) {
				const context = {
					organizationId: ORG_A,
					authType,
					apiKey: { scopes: [scope] },
					tediScopes: [scope],
				} as BaseContext;
				expect(() => requireScopedOrganizationAccess(context, ORG_B)).toThrow(
					forbidden,
				);
				expect(() =>
					assertReadableControlPlaneRecord(
						context,
						record("organization", ORG_B),
						"Record not found",
					),
				).toThrow(notFound);
			}
		},
	);

	test("slug lookups allow only the caller's organization", () => {
		expect(() => requireOrganizationAccess(tenantCtx(ORG_A), ORG_B)).toThrow(
			forbidden,
		);
		expect(() =>
			requireOrganizationAccess(tenantCtx(ORG_A), ORG_A),
		).not.toThrow();
	});
});

describe("caller-supplied tenant identifiers", () => {
	test("OS billing remains bound to the active workspace", () => {
		expect(() =>
			requireBillingOrganization(tenantCtx(ORG_A), ORG_B, "billing usage"),
		).toThrow(forbidden);
		expect(
			requireBillingOrganization(tenantCtx(ORG_A), ORG_A, "billing usage"),
		).toBe(ORG_A);
	});

	test("OS billing rejects a caller without workspace scope", () => {
		expect(() =>
			requireBillingOrganization({} as BaseContext, ORG_A, "billing usage"),
		).toThrow(forbidden);
	});

	test("an organization id in the body cannot widen tenant scope", () => {
		expect(() =>
			requireScopedOrganizationAccess(tenantCtx(ORG_A), ORG_B),
		).toThrow(forbidden);
		expect(requireScopedOrganizationAccess(tenantCtx(ORG_A), ORG_A)).toBe(
			ORG_A,
		);
	});

	test("a tedi JWT cannot request another tedi id", () => {
		const context = {
			authType: "tedi",
			tediId: "tedi-a",
			headers: new Headers(),
		} as unknown as BaseContext;
		expect(() => requireTediRequestIdentity(context, "tedi-b")).toThrow(
			forbidden,
		);
	});

	test("a service binding must bind its forwarded tedi header", () => {
		const context = {
			authType: "service-binding",
			headers: new Headers({ "X-Tedix-Tedi-Id": "tedi-a" }),
		} as unknown as BaseContext;
		expect(() => requireTediRequestIdentity(context, "tedi-a")).not.toThrow();
		expect(() => requireTediRequestIdentity(context, "tedi-b")).toThrow(
			forbidden,
		);
	});
});

describe("control-plane read scoping", () => {
	test("foreign and missing records both return NOT_FOUND", () => {
		for (const result of [record("organization", ORG_B), null]) {
			expect(() =>
				assertReadableControlPlaneRecord(
					tenantCtx(ORG_A),
					result,
					"Runtime profile not found",
				),
			).toThrow(notFound);
		}
	});

	test("a tenant can read its own record", () => {
		expect(() =>
			assertReadableControlPlaneRecord(
				tenantCtx(ORG_A),
				record("organization", ORG_A),
				"Runtime profile not found",
			),
		).not.toThrow();
	});

	test("system-scoped records stay readable by every tenant", () => {
		// Read visibility must mirror what list* returns (own org OR system).
		// Reusing the mutation guard here would have broken this case.
		expect(() =>
			assertReadableControlPlaneRecord(
				tenantCtx(ORG_A),
				record("system", null),
				"Policy pack not found",
			),
		).not.toThrow();
	});

	test("a platform principal may read across organizations", () => {
		expect(() =>
			assertReadableControlPlaneRecord(
				platformCtx(),
				record("organization", ORG_B),
				"Policy pack not found",
			),
		).not.toThrow();
	});
});

describe("invitation acceptance is bound to the authenticated caller", () => {
	const caller = (over: Partial<{ sub: string; email: string }> = {}) =>
		({
			user: {
				iss: "https://auth.example.com/Pexample",
				sub: over.sub ?? "descope-user-1",
				email: over.email ?? "invitee@example.com",
			},
			env: {
				DESCOPE_PROJECT_ID: "Pexample",
				DESCOPE_BASE_URL: "https://api.example.com",
			},
		}) as unknown as BaseContext;

	test("rejects linking a THIRD PARTY's Descope account", () => {
		// The account-grafting hole: descopeUserId came straight from the body.
		expect(() =>
			assertInvitationLinkTarget(caller(), "descope-user-2"),
		).toThrow(forbidden);
	});

	test("links the existing sign-in identity when the API host differs from the verified issuer", () => {
		expect(assertInvitationLinkTarget(caller(), "descope-user-1")).toEqual({
			provider: "descope",
			issuer: "https://auth.example.com/Pexample",
			subject: "descope-user-1",
		});
	});

	test("a principal with no user identity cannot accept at all", () => {
		expect(() =>
			assertInvitationLinkTarget({} as BaseContext, "descope-user-1"),
		).toThrow(forbidden);
	});

	test("rejects an invitation addressed to someone else", () => {
		// The org-join hole: knowing a pending memberId was previously enough.
		expect(() =>
			assertInvitationAddressedToCaller(caller(), "someone.else@example.com"),
		).toThrow(notFound);
	});

	test("accepts an invitation addressed to the caller, case/space insensitively", () => {
		expect(() =>
			assertInvitationAddressedToCaller(
				caller({ email: "Invitee@Example.com" }),
				"  invitee@example.com ",
			),
		).not.toThrow();
	});

	test("a token with no verified email fails closed", () => {
		// M2M / tedi principals carry no email claim and have no business
		// accepting a human's invitation.
		expect(() =>
			assertInvitationAddressedToCaller(
				{ descopeUserId: "tedi-1" } as unknown as BaseContext,
				"invitee@example.com",
			),
		).toThrow(forbidden);
	});
});
