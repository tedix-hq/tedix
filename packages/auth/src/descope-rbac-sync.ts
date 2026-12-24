/**
 * @tedix/auth - Descope RBAC Provisioning Sync
 *
 * Provisions Descope's project-level roles and permissions FROM CODE, so the
 * canonical RBAC model in `./rbac-definitions` (`ALL_PERMISSIONS`,
 * `ROLE_PERMISSION_GRANTS`) is the single source of truth instead of
 * hand-maintained Console rows.
 *
 * The model here is a pure, dry-run-first read-modify-write:
 *
 *   1. Read the current Descope permissions + roles (`loadAll`).
 *   2. Diff against the desired state derived from `./rbac-definitions`.
 *   3. Produce a PLAN of create/update operations.
 *   4. (Optionally) apply the plan.
 *
 * Two safety properties are load-bearing and are asserted by the unit tests:
 *
 *   - **Superset-safe.** `management.role.update` REPLACES a role's permission
 *     set, so an update always carries the UNION of the existing grants and the
 *     desired grants. The sync never removes a permission from a role and never
 *     deletes a role or permission — anything provisioned by hand in the Console
 *     survives untouched.
 *   - **Idempotent / fixpoint.** Running the plan builder against a state that
 *     already satisfies the model yields an empty plan, so a second run is a
 *     no-op.
 *
 * Descriptions are only ever FILLED IN (when Descope has none), never
 * overwritten, so human-authored descriptions in the Console are preserved.
 *
 * This module plans and reports from snapshots. `./descope-rbac-sync-client`
 * reads snapshots and applies plans. The provisioning script prints the plan
 * and defaults to dry-run.
 */

import type {
	DescopePermissionSnapshot,
	DescopeRbacSnapshot,
	DescopeRoleSnapshot,
} from "./descope-rbac-snapshot";
import { findUnusableDescopePermissions } from "./rbac";
import {
	ALL_PERMISSIONS,
	type Permission,
	type Role,
	ROLE_PERMISSION_GRANTS,
} from "./rbac-definitions";

// =============================================================================
// PLAN TYPES
// =============================================================================

export type PermissionSyncOp =
	| { kind: "create-permission"; name: string; description: string }
	| {
			kind: "describe-permission";
			name: string;
			description: string;
	  };

export type RoleSyncOp =
	| {
			kind: "create-role";
			name: string;
			description: string;
			permissionNames: string[];
	  }
	| {
			kind: "update-role-permissions";
			name: string;
			/** Existing description, preserved through the update. */
			description: string;
			/** Existing grants union the canonical grant set passed to `role.update`. */
			permissionNames: string[];
			/** The subset actually being added (desired \ existing). */
			addedPermissions: string[];
	  };

export interface DescopeRbacPlan {
	permissions: PermissionSyncOp[];
	roles: RoleSyncOp[];
}

// =============================================================================
// DESIRED-STATE DESCRIPTIONS
// =============================================================================

/**
 * Deterministic description generated for a permission Descope does not yet
 * describe. Kept generic on purpose — this only fills a blank, it never
 * overwrites a Console-authored description.
 */
export function describePermission(name: Permission | string): string {
	return `Tedix RBAC permission ${name}`;
}

/** Deterministic description generated for a role Descope does not yet describe. */
export function describeRole(name: Role | string): string {
	return `Tedix RBAC role ${name}`;
}

// =============================================================================
// PLAN CONSTRUCTION
// =============================================================================

function sortedUnique(values: readonly string[]): string[] {
	return [...new Set(values)].sort();
}

/**
 * Diff the canonical permission list (`ALL_PERMISSIONS`) against Descope.
 * Creates permissions Descope is missing; fills in a description only where
 * Descope has none. Never deletes and never overwrites a description.
 */
export function planPermissionSync(
	existing: readonly DescopePermissionSnapshot[],
	desired: readonly string[] = ALL_PERMISSIONS,
): PermissionSyncOp[] {
	const byName = new Map(existing.map((p) => [p.name, p]));
	const ops: PermissionSyncOp[] = [];

	for (const name of sortedUnique(desired)) {
		const current = byName.get(name);
		if (!current) {
			ops.push({
				kind: "create-permission",
				name,
				description: describePermission(name),
			});
			continue;
		}
		if (!current.description || current.description.trim() === "") {
			ops.push({
				kind: "describe-permission",
				name,
				description: describePermission(name),
			});
		}
	}
	return ops;
}

/**
 * Diff the canonical role→permission grants (`ROLE_PERMISSION_GRANTS`) against
 * Descope. Creates missing roles; for existing roles emits a superset-safe
 * update (existing ∪ desired) ONLY when there are permissions to add. Never
 * removes a grant, never deletes a role, never overwrites a description.
 */
export function planRoleSync(
	existing: readonly DescopeRoleSnapshot[],
	desired: Readonly<Record<string, readonly string[]>> = ROLE_PERMISSION_GRANTS,
): RoleSyncOp[] {
	const byName = new Map(existing.map((r) => [r.name, r]));
	const ops: RoleSyncOp[] = [];

	for (const name of Object.keys(desired).sort()) {
		const desiredPermissions = sortedUnique([
			...(desired[name] ?? []),
			...(desired === ROLE_PERMISSION_GRANTS &&
			["owner", "admin"].includes(name)
				? ["User Admin", "SSO Admin"]
				: []),
		]);
		const current = byName.get(name);

		if (!current) {
			ops.push({
				kind: "create-role",
				name,
				description: describeRole(name),
				permissionNames: sortedUnique(desiredPermissions),
			});
			continue;
		}

		const existingSet = new Set(current.permissionNames);
		const addedPermissions = sortedUnique(
			desiredPermissions.filter((p) => !existingSet.has(p)),
		);
		if (addedPermissions.length === 0) continue;

		ops.push({
			kind: "update-role-permissions",
			name,
			description:
				current.description && current.description.trim() !== ""
					? current.description
					: describeRole(name),
			// Superset: union of what Descope already grants and what we want.
			permissionNames: sortedUnique([
				...current.permissionNames,
				...desiredPermissions,
			]),
			addedPermissions,
		});
	}
	return ops;
}

export interface DescopeRbacDriftSummary {
	inSync: boolean;
	missingPermissions: string[];
	unusablePermissions: string[];
	undescribedPermissions: string[];
	missingRoles: string[];
	rolesMissingPermissions: Array<{
		role: string;
		missingPermissions: string[];
	}>;
}

/**
 * Turn a provisioning plan into a drift REPORT.
 *
 * The plan answers "what would I write?"; drift answers "what is wrong?" — and
 * they are not the same question. `describe-permission` ops exist only because
 * the sync fills in missing descriptions, which is cosmetic; counting them as
 * drift would make an otherwise-aligned project permanently red and train
 * everyone to ignore the signal. So they are reported separately and excluded
 * from `inSync`.
 *
 * Everything reported is something Descope is MISSING relative to the model.
 * The planner is superset-safe and never emits a removal, so this can never say
 * "Descope has too much" — a Console-added permission is not drift.
 */
export function summarizeDescopeRbacDrift(
	plan: DescopeRbacPlan,
	snapshot?: DescopeRbacSnapshot,
): DescopeRbacDriftSummary {
	const missingPermissions = plan.permissions
		.filter((op) => op.kind === "create-permission")
		.map((op) => op.name)
		.sort();
	const undescribedPermissions = plan.permissions
		.filter((op) => op.kind === "describe-permission")
		.map((op) => op.name)
		.sort();
	const missingRoles = plan.roles
		.filter((op) => op.kind === "create-role")
		.map((op) => op.name)
		.sort();
	const rolesMissingPermissions = plan.roles
		.filter((op) => op.kind === "update-role-permissions")
		.map((op) => ({
			role: op.name,
			missingPermissions: [...op.addedPermissions].sort(),
		}))
		.sort((left, right) => left.role.localeCompare(right.role));

	return {
		// `unusablePermissions` is deliberately NOT part of this. No sync can
		// resolve them, so counting them would make the report permanently red
		// about something it cannot ask anyone to fix.
		inSync:
			missingPermissions.length === 0 &&
			missingRoles.length === 0 &&
			rolesMissingPermissions.length === 0,
		missingPermissions,
		unusablePermissions: findUnusableDescopePermissions(
			(snapshot?.permissions ?? []).map((permission) => permission.name),
		),
		undescribedPermissions,
		missingRoles,
		rolesMissingPermissions,
	};
}

/**
 * Build the full provisioning plan from the canonical RBAC model against a
 * Descope snapshot. An empty plan means Descope already satisfies the model.
 */
export function buildDescopeRbacPlan(
	snapshot: DescopeRbacSnapshot,
): DescopeRbacPlan {
	return {
		permissions: planPermissionSync(snapshot.permissions),
		roles: planRoleSync(snapshot.roles),
	};
}

export function planIsEmpty(plan: DescopeRbacPlan): boolean {
	return plan.permissions.length === 0 && plan.roles.length === 0;
}

/** Human-readable, deterministic rendering of a plan for dry-run output. */
export function formatDescopeRbacPlan(plan: DescopeRbacPlan): string {
	if (planIsEmpty(plan)) {
		return "Descope RBAC is in sync with @tedix/auth/rbac-definitions — no changes.";
	}

	const lines: string[] = [];
	lines.push(
		`Descope RBAC plan: ${plan.permissions.length} permission op(s), ${plan.roles.length} role op(s).`,
	);

	for (const op of plan.permissions) {
		if (op.kind === "create-permission")
			lines.push(`  + create permission ${op.name}`);
		else lines.push(`  ~ describe permission ${op.name}`);
	}
	for (const op of plan.roles) {
		if (op.kind === "create-role") {
			lines.push(
				`  + create role ${op.name} (${op.permissionNames.length} permission(s))`,
			);
		} else {
			lines.push(
				`  ~ extend role ${op.name} grants (add [${op.addedPermissions.join(", ")}])`,
			);
		}
	}

	return lines.join("\n");
}
