import { OrganizationPermissionSchema } from "@tedix/api-contract/schemas/user-settings";
import { describe, expect, it } from "vite-plus/test";
import { hasPermission } from "./rbac";
import {
	ALL_PERMISSIONS,
	ASSIGNABLE_ROLES,
	ROLE_METADATA,
	ROLE_PERMISSION_GRANTS,
} from "./rbac-definitions";
import type { JWTPayload } from "./types";

function makeJwtUser(
	tenantId: string,
	roles: string[],
	permissions: string[],
): JWTPayload {
	return {
		sub: "user-123",
		iat: 0,
		exp: 9999999999,
		iss: "https://api.descope.com/P1",
		aud: "P1",
		dct: tenantId,
		roles,
		permissions,
	};
}

describe("hasPermission", () => {
	describe("role-based grants", () => {
		it("owner grants org permissions without becoming a platform wildcard", () => {
			const user = makeJwtUser("org-1", ["owner"], []);
			expect(hasPermission(user, "apps:delete")).toBe(true);
			expect(hasPermission(user, "billing:manage")).toBe(true);
			expect(hasPermission(user, "secrets:manage")).toBe(true);
			expect(hasPermission(user, "platform:admin")).toBe(false);
			expect(hasPermission(user, "catalog:manage")).toBe(false);
		});

		it("admin grants org write permissions without billing or platform admin", () => {
			const user = makeJwtUser("org-1", ["admin"], []);
			expect(hasPermission(user, "apps:delete")).toBe(true);
			expect(hasPermission(user, "settings:manage")).toBe(true);
			expect(hasPermission(user, "billing:manage")).toBe(false);
			expect(hasPermission(user, "platform:admin")).toBe(false);
		});
	});

	describe("Current-Tenant-Only JWT", () => {
		it("reads roles/permissions already flattened to dct's tenant", () => {
			const user: JWTPayload = {
				sub: "u1",
				iat: 0,
				exp: 9999999999,
				iss: "https://api.descope.com/P1",
				aud: "P1",
				dct: "org-2",
				roles: ["member"],
				permissions: ["apps:read"],
			};
			expect(hasPermission(user, "apps:read")).toBe(true);
			expect(hasPermission(user, "apps:delete")).toBe(false);
		});
	});
});

describe("ALL_PERMISSIONS", () => {
	// `@tedix/api-contract` cannot import this package (the dependency runs the
	// other way), so `OrganizationPermissionSchema` hand-mirrors this list. That
	// mirror is what every operator projection of caller authority renders from:
	// a permission added here but not there would be silently dropped from the
	// wire — the projection would under-report real authority and nothing would
	// fail. This asserts set equality in BOTH directions so neither side can
	// drift alone.
	it("matches the contract's mirror enum exactly", () => {
		const contractPermissions = new Set<string>(
			OrganizationPermissionSchema.options,
		);
		const authPermissions = new Set<string>(ALL_PERMISSIONS);
		expect([...authPermissions].sort()).toEqual(
			[...contractPermissions].sort(),
		);
	});
});

describe("RBAC presentation catalog", () => {
	it("never marks a platform or machine role assignable", () => {
		// A tenant admin must not be able to hand out platform authority from a
		// role picker. `platform-admin` is the one role that grants
		// `platform:admin`, so this is the seam that keeps it out of the product.
		for (const role of ASSIGNABLE_ROLES) {
			expect(
				ROLE_PERMISSION_GRANTS[role].includes("platform:admin"),
				`${role} must not grant platform:admin`,
			).toBe(false);
		}
		expect(ROLE_METADATA["platform-admin"].assignable).toBe(false);
		expect(ROLE_METADATA.tedi.assignable).toBe(false);
	});
});
