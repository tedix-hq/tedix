import { ORPCError } from "@orpc/client";
import { call, os } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { requireOrgId, requireOrgIdOrInput, withOrg } from "./org-scope";
import type { BaseContext } from "./orpc";

const ctx = (organizationId?: string) =>
	({ organizationId }) as unknown as BaseContext;

// oRPC v2's ORPCError carries no `status` — the HTTP status is resolved by the
// handler codec from the code — so assert the code, which is what actually
// pins the 403 behaviour.
function codeOf(fn: () => unknown): string {
	try {
		fn();
	} catch (error) {
		if (error instanceof ORPCError) return error.code;
		throw error;
	}
	throw new Error("expected a throw");
}

describe("requireOrgId", () => {
	// 31 copies of this guard disagreed on the code for the same condition:
	// 17 threw UNAUTHORIZED, 10 FORBIDDEN, 6 BAD_REQUEST. FORBIDDEN is canonical
	// because withAuth has already run — the caller is authenticated and merely
	// unscoped. It also matters that this is NOT 401: browser clients treat that
	// as a sign-in failure, so a 401 here would bounce users with a valid session.
	it("rejects a missing scope with FORBIDDEN (403), never UNAUTHORIZED", () => {
		expect(codeOf(() => requireOrgId(ctx()))).toBe("FORBIDDEN");
	});
});

describe("requireOrgIdOrInput", () => {
	it("lets an internal call or a platform principal name the organization", () => {
		expect(
			requireOrgIdOrInput(
				{ authType: "service-binding" } as unknown as BaseContext,
				"org_from_input",
			),
		).toBe("org_from_input");
		expect(
			requireOrgIdOrInput(
				{
					authType: "apikey",
					apiKey: { scopes: ["platform:admin"] },
				} as unknown as BaseContext,
				"org_from_input",
			),
		).toBe("org_from_input");
	});

	it("refuses a tedi or member with no organization naming one", () => {
		for (const authType of ["tedi", "user", "apikey"])
			expect(
				codeOf(() =>
					requireOrgIdOrInput(
						{ authType } as unknown as BaseContext,
						"org_from_input",
					),
				),
			).toBe("FORBIDDEN");
	});

	// A scoped credential must not be widened by passing a different org in the
	// body — context always wins.
	it("ignores the input when the credential is already scoped", () => {
		expect(requireOrgIdOrInput(ctx("org_ctx"), "org_other")).toBe("org_ctx");
	});
});

describe("withOrg", () => {
	const guarded = os
		.$context<BaseContext>()
		.use(withOrg)
		.handler(({ context }) => {
			const organizationId: string = context.organizationId;
			return { organizationId, membership: context.organizationMembership };
		});

	it("does not require human membership for an org-scoped machine", async () => {
		await expect(
			call(guarded, undefined, {
				context: {
					...ctx("org_1"),
					authType: "apikey",
				},
			}),
		).resolves.toEqual({ organizationId: "org_1", membership: undefined });
	});
});
