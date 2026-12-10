import { describe, expect, it } from "vite-plus/test";
import { planRoleSync } from "./descope-rbac-sync";
import { ROLE_PERMISSION_GRANTS } from "./rbac";

describe("planRoleSync", () => {
	it("adds canonical grants without removing console grants", () => {
		// Descope already grants `admin` a hand-added permission the model does
		// not know about, and is missing one the model DOES grant.
		const modelAdmin = [...ROLE_PERMISSION_GRANTS.admin];
		const hangOn = "custom:legacy-grant";
		const existing = [
			{
				name: "admin",
				description: "human admin",
				permissionNames: [
					hangOn,
					...modelAdmin.filter((p) => p !== "apps:delete"),
				],
			},
		];
		const ops = planRoleSync(existing, { admin: modelAdmin });
		expect(ops).toHaveLength(1);
		const [op] = ops;
		if (!op || op.kind !== "update-role-permissions") {
			throw new Error("expected grant op");
		}
		expect(op.permissionNames).toContain(hangOn);
		// The missing model grant is added.
		expect(op.addedPermissions).toEqual(["apps:delete"]);
		expect(op.permissionNames).toContain("apps:delete");
		// Description is preserved, not clobbered.
		expect(op.description).toBe("human admin");
	});
});

/**
 * The alias that could have made "superset-safe" a lie.
 *
 * `planRoleSync` never removes a permission because it emits the UNION of what
 * Descope already grants and what the model wants. That holds only if the
 * snapshot is accurate. `management.role.update` REPLACES a role's permission
 * set, so a role whose permissions arrived under Descope's `permissionsNames`
 * alias would snapshot as EMPTY, make the union equal the desired set alone,
 * and silently drop every Console-added permission — precisely the thing the
 * module's contract promises survives untouched.
 */
describe("readDescopeRolePermissionNames", () => {
	it("does not manufacture console-only grants from an incomplete snapshot", () => {
		// Same role, snapshotted the way the script used to: `permissionNames`
		// only, so the alias is invisible and the snapshot reads empty.
		const ops = planRoleSync([{ name: "admin", permissionNames: [] }], {
			admin: ["apps:read", "team:manage"],
		});
		const op = ops.find((o) => o.name === "admin");
		expect(op?.kind).toBe("update-role-permissions");
		if (op?.kind === "update-role-permissions") {
			expect(op.permissionNames).not.toContain("console:only");
		}
	});
});
