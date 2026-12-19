import {
	type DescopeRbacSnapshot,
	readDescopeRolePermissionNames,
} from "./descope-rbac-snapshot";
import type { DescopeRbacPlan } from "./descope-rbac-sync";

export interface DescopeRbacReadResponse<T> {
	ok: boolean;
	code?: number;
	data?: T;
	error?: { errorMessage?: string; errorDescription?: string };
}

/**
 * The read half of the management surface, kept separate from
 * {@link DescopeRbacManagementClient} so a caller that only reports drift never
 * has to satisfy — or be handed — the create/update methods that mutate the
 * live project.
 */
export interface DescopeRbacReadClient {
	management: {
		permission: {
			loadAll(): Promise<
				DescopeRbacReadResponse<Array<{ name: string; description?: string }>>
			>;
		};
		role: {
			loadAll(): Promise<
				DescopeRbacReadResponse<
					Array<{
						name: string;
						description?: string;
						permissionNames?: string[] | null;
						permissionsNames?: string[] | null;
					}>
				>
			>;
		};
	};
}

/**
 * Read the live Descope RBAC state for provisioning and drift reporting.
 * Throw on failure: an empty snapshot would tell the planner to provision
 * everything, even though we couldn't read the existing grants.
 */
export async function readDescopeRbacSnapshot(
	client: DescopeRbacReadClient,
): Promise<DescopeRbacSnapshot> {
	const [permissionsResponse, rolesResponse] = await Promise.all([
		client.management.permission.loadAll(),
		client.management.role.loadAll(),
	]);

	const unwrap = <T>(
		response: DescopeRbacReadResponse<T>,
		label: string,
	): T => {
		if (!response.ok || response.data === undefined) {
			const detail =
				response.error?.errorMessage ??
				response.error?.errorDescription ??
				"(no data)";
			throw new Error(
				`Descope ${label} failed${response.code ? ` [${response.code}]` : ""}: ${detail}`,
			);
		}
		return response.data;
	};

	const permissions = unwrap(permissionsResponse, "permission.loadAll");
	const roles = unwrap(rolesResponse, "role.loadAll");

	return {
		permissions: permissions.map((permission) => ({
			name: permission.name,
			description: permission.description,
		})),
		roles: roles.map((role) => ({
			name: role.name,
			description: role.description,
			permissionNames: readDescopeRolePermissionNames(role),
		})),
	};
}

/** Result shape shared by Descope management SDK calls. */
export interface DescopeSdkResult {
	ok: boolean;
	code?: number;
	error?: { errorMessage?: string; errorDescription?: string };
}

/**
 * Narrow structural view of the Descope management client this sync needs.
 * Matches `@descope/node-sdk`'s `management.permission` / `management.role`
 * surface but keeps this module free of an SDK import so it stays testable.
 */
export interface DescopeRbacManagementClient {
	management: {
		permission: {
			create(name: string, description?: string): Promise<DescopeSdkResult>;
			update(
				name: string,
				newName: string,
				description?: string,
			): Promise<DescopeSdkResult>;
		};
		role: {
			create(
				name: string,
				description?: string,
				permissionNames?: string[],
			): Promise<DescopeSdkResult>;
			update(
				name: string,
				newName: string,
				description?: string,
				permissionNames?: string[],
			): Promise<DescopeSdkResult>;
		};
	};
}

export interface ApplyDescopeRbacResult {
	appliedPermissionOps: number;
	appliedRoleOps: number;
}

function assertOk(result: DescopeSdkResult, label: string): void {
	if (!result.ok) {
		const detail =
			result.error?.errorMessage ??
			result.error?.errorDescription ??
			"(no error detail)";
		throw new Error(
			`Descope RBAC sync failed [${label}${result.code ? ` ${result.code}` : ""}]: ${detail}`,
		);
	}
}

/**
 * Execute a plan against a live Descope management client. This performs real
 * mutations and must only run when the caller has explicitly opted out of
 * dry-run. The planner preserves existing grants in each role update.
 */
export async function applyDescopeRbacPlan(
	client: DescopeRbacManagementClient,
	plan: DescopeRbacPlan,
): Promise<ApplyDescopeRbacResult> {
	for (const op of plan.permissions) {
		if (op.kind === "create-permission") {
			assertOk(
				await client.management.permission.create(op.name, op.description),
				`permission.create ${op.name}`,
			);
		} else {
			assertOk(
				await client.management.permission.update(
					op.name,
					op.name,
					op.description,
				),
				`permission.update ${op.name}`,
			);
		}
	}

	for (const op of plan.roles) {
		if (op.kind === "create-role") {
			assertOk(
				await client.management.role.create(
					op.name,
					op.description,
					op.permissionNames,
				),
				`role.create ${op.name}`,
			);
		} else {
			assertOk(
				await client.management.role.update(
					op.name,
					op.name,
					op.description,
					op.permissionNames,
				),
				`role.update ${op.name}`,
			);
		}
	}

	return {
		appliedPermissionOps: plan.permissions.length,
		appliedRoleOps: plan.roles.length,
	};
}
