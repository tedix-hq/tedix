import { describe, expect, it } from "vite-plus/test";
import { planRoleSync } from "./descope-rbac-sync";
import { readDescopeRbacSnapshot } from "./descope-rbac-sync-client";
import { ROLE_PERMISSION_GRANTS } from "./rbac-definitions";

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

describe("readDescopeRbacSnapshot", () => {
	it("keeps alias grants in role updates when permissionNames is empty", async () => {
		const snapshot = await readDescopeRbacSnapshot({
			management: {
				permission: { loadAll: async () => ({ ok: true, data: [] }) },
				role: {
					loadAll: async () => ({
						ok: true,
						data: [
							{
								name: "admin",
								permissionNames: [],
								permissionsNames: ["console:only"],
							},
						],
					}),
				},
			},
		});
		const ops = planRoleSync(snapshot.roles, {
			admin: ["apps:read"],
		});
		const op = ops.find((o) => o.name === "admin");
		if (op?.kind !== "update-role-permissions") {
			throw new Error("expected grant op");
		}
		expect(op.permissionNames).toContain("console:only");
		expect(op.permissionNames).toContain("apps:read");
	});
});
