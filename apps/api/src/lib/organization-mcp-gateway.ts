import { MCP_GRANULAR_CAPABILITY_SCOPES } from "@tedix/api-contract/schemas/mcp-capability-scopes";
import { resolveManagedAssignmentForApp } from "@tedix/auth/app-assignment-policy";
import { getManagementClient } from "@tedix/auth/client";
import { getAssignedAppRoles } from "@tedix/auth/fga";
import {
	grantAppObserver,
	grantAppOperator,
	revokeAppAccess,
} from "@tedix/auth/fga-app-access";
import type { DbClient } from "@tedix/db/client";
import {
	createApp,
	getAppMetadataJson,
	updateApp,
} from "@tedix/db/queries/app-records";
import { isAppSlugTaken } from "@tedix/db/queries/app-reference-maintenance";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import type { AppMetadata } from "@tedix/db/schema/apps";
import { syncTediAihClientForAssignment } from "../services/tedi-mcp-access";
import { ensureDescopeMcpServer } from "./organization-mcp-gateway-descope";
import { isCredentialFreeLocalDemo } from "./organization-mcp-gateway-local-demo";
import {
	OrganizationGatewaySlugConflictError,
	organizationGatewaySlug,
} from "./organization-mcp-gateway-slug";

const DEFAULT_TOOL_SCOPES: Record<string, string[]> = {
	tedis: ["mcp:tedis.write"],
	apps: ["mcp:apps.write"],
	memory: ["mcp:memory.write"],
	skills: ["mcp:skills.write"],
	content: ["mcp:content.write"],
	catalog: ["mcp:catalog.write"],
	observe: ["mcp:observe.write"],
	messaging: ["mcp:messaging.write"],
	work: ["mcp:work.read", "mcp:work.write"],
	// Lets an operator tedi open a file. The key matches no tool or namespace, so
	// it only joins the tedi's credential allowlist (`tedi-aih-scopes.ts`). On
	// `apps` it would make every read there require write as well.
	file_reads: ["mcp:apps.read"],
};

type OrganizationGatewayInput = {
	organizationId: string;
	organizationName: string;
	organizationSlug: string;
	gatewaySlug?: string | null;
};

export type OrganizationGatewayProvisioningResult = {
	appId: string;
	descopeResourceId: string;
	gatewaySlug: string;
	mcpUrl: string;
};

function mergedAggregateTedis(
	existingConfig: Record<string, unknown>,
	firstTedi: { slug: string } | undefined,
) {
	const existing = Array.isArray(existingConfig.aggregateTedis)
		? existingConfig.aggregateTedis.filter(
				(entry): entry is Record<string, unknown> =>
					Boolean(entry) && typeof entry === "object" && !Array.isArray(entry),
			)
		: [];
	if (!firstTedi) return existing;
	if (existing.some((entry) => entry.slug === firstTedi.slug)) return existing;
	return [...existing, { slug: firstTedi.slug, surface: "full" }];
}

function mergedToolScopes(existingConfig: Record<string, unknown>) {
	const existing =
		existingConfig.toolScopes &&
		typeof existingConfig.toolScopes === "object" &&
		!Array.isArray(existingConfig.toolScopes)
			? (existingConfig.toolScopes as Record<string, unknown>)
			: DEFAULT_TOOL_SCOPES;
	const work = Array.isArray(existing.work)
		? existing.work.filter(
				(scope): scope is string => typeof scope === "string",
			)
		: [];
	return {
		...existing,
		work: [...new Set([...work, "mcp:work.read", "mcp:work.write"])],
	};
}

/**
 * Move an existing unified gateway onto the organization's new handle.
 *
 * The handle is an address, not an identity: people read and paste
 * `<handle>-unified.mcp.tedix.dev/mcp`, so a corrected handle has to take the
 * gateway with it. Renaming the app row BEFORE {@link
 * ensureOrganizationUnifiedGateway} is what makes that a move instead of a
 * second gateway — `ensure` resolves by slug, so on a fresh slug it would
 * create a new shell and strand the old one, still holding the AIH resource.
 *
 * Returns null when there is nothing to move; the caller's later `ensure`
 * creates the gateway on the new handle.
 */
export async function renameOrganizationUnifiedGateway(
	db: DbClient,
	env: CloudflareEnv,
	input: {
		organizationId: string;
		organizationName: string;
		currentGatewaySlug: string | null | undefined;
		nextOrganizationSlug: string;
	},
): Promise<OrganizationGatewayProvisioningResult | null> {
	const nextGatewaySlug = organizationGatewaySlug(
		input.nextOrganizationSlug,
		input.organizationId,
	).toLowerCase();
	if (!input.currentGatewaySlug) return null;
	const current = await getAppBySlugForOrg(
		db,
		input.currentGatewaySlug,
		input.organizationId,
	);
	if (!current) return null;
	if (current.slug !== nextGatewaySlug) {
		// Refuse before any write when the destination is already in use.
		if (await isAppSlugTaken(db, nextGatewaySlug))
			throw new OrganizationGatewaySlugConflictError(nextGatewaySlug);
		await updateApp(db, current.id, { slug: nextGatewaySlug });
	}
	// Converges name, expectedAudience and the AIH resource on the new handle,
	// updating the resource in place because the app carries its id.
	return ensureOrganizationUnifiedGateway(db, env, {
		organizationId: input.organizationId,
		organizationName: input.organizationName,
		organizationSlug: input.nextOrganizationSlug,
		gatewaySlug: nextGatewaySlug,
	});
}

/**
 * Ensure the organization has one externally connectable Code Mode gateway.
 *
 * The D1 shell is created before the external Descope mutation, but it is not
 * discoverable as a gateway until the AIH resource id is persisted. If a call
 * stops after either mutation, the next call reuses the shell and the
 * ownership-tagged AIH server instead of creating another resource.
 */
export async function ensureOrganizationUnifiedGateway(
	db: DbClient,
	env: CloudflareEnv,
	input: OrganizationGatewayInput,
): Promise<OrganizationGatewayProvisioningResult> {
	const gatewaySlug = (
		input.gatewaySlug ??
		organizationGatewaySlug(input.organizationSlug, input.organizationId)
	).toLowerCase();
	const gatewayName = `${input.organizationName} Unified MCP`;
	const gatewayDescription = `Unified MCP gateway for ${input.organizationName}.`;
	const localDemo = isCredentialFreeLocalDemo(env);
	const mcpUrl = localDemo
		? env.MCP_URL
		: `https://${gatewaySlug}.mcp.tedix.dev/mcp`;

	let app = await getAppBySlugForOrg(db, gatewaySlug, input.organizationId);

	if (!app) {
		if (
			await isAppSlugTaken(db, gatewaySlug, {
				exceptOrganizationId: input.organizationId,
			})
		)
			throw new OrganizationGatewaySlugConflictError(gatewaySlug);
		try {
			app =
				(await createApp(db, {
					organizationId: input.organizationId,
					name: gatewayName,
					slug: gatewaySlug,
					primaryDomain: null,
					description: gatewayDescription,
					logoUrl: null,
					visibility: "private",
					discoveryStatus: "pending",
					metadata: {
						mcpConfig: {
							serverName: gatewayName,
							expectedAudience: mcpUrl,
							provisioningStatus: "pending",
						},
					} as AppMetadata,
				})) ?? null;
		} catch (error) {
			// A concurrent retry may have won the unique slug insert. Reload and
			// continue only when it created the same organization's gateway shell.
			app = await getAppBySlugForOrg(db, gatewaySlug, input.organizationId);
			if (!app) throw error;
		}
	}
	if (!app) {
		throw new OrganizationGatewaySlugConflictError(gatewaySlug);
	}

	const currentMetadata = getAppMetadataJson(app) ?? {};
	const currentConfig =
		currentMetadata.mcpConfig && typeof currentMetadata.mcpConfig === "object"
			? (currentMetadata.mcpConfig as Record<string, unknown>)
			: {};
	const currentResourceId =
		typeof currentConfig.descopeResourceId === "string"
			? currentConfig.descopeResourceId
			: null;
	const descopeResourceId = localDemo
		? `local-${gatewaySlug}`
		: (
				await ensureDescopeMcpServer(env, {
					currentResourceId,
					description: gatewayDescription,
					gatewaySlug,
					name: gatewayName,
				})
			).id;

	if (localDemo) {
		// A fresh local database has no shared platform catalog. Project the
		// canonical workspace tools into this tenant's own gateway instead.
		const { runToolSchemaSync } = await import("../services/tool-schema-sync");
		const { contractProjectionOverrides } =
			await import("../services/tool-schema-overrides");
		const { toolIdOverrides, kindOverrides } =
			contractProjectionOverrides("osWorkspaces");
		const result = await runToolSchemaSync(db, {
			appId: app.id,
			mode: "projection",
			router: "osWorkspaces",
			includeInternal: false,
			apply: true,
			toolIdOverrides,
			kindOverrides,
		});
		if (result.failed > 0 || result.total === 0) {
			throw new Error("Failed to provision local workspace tools");
		}
	}

	const [firstTedi] = await getTedisByOrganization(db, input.organizationId);
	const finalMetadata: AppMetadata = {
		...currentMetadata,
		mcpConfig: {
			...currentConfig,
			serverName: gatewayName,
			authMode: "authenticated",
			codeMode: true,
			// The first tedi predates this app; later tedis use this same managed policy.
			assignmentConfig: currentConfig.assignmentConfig ?? {
				mode: "profile-default",
				role: "operator",
			},
			expectedAudience: mcpUrl,
			descopeResourceId,
			toolScopes: mergedToolScopes(currentConfig),
			scopeDescriptions: {
				...MCP_GRANULAR_CAPABILITY_SCOPES,
				...(currentConfig.scopeDescriptions &&
				typeof currentConfig.scopeDescriptions === "object"
					? (currentConfig.scopeDescriptions as Record<string, string>)
					: {}),
			},
			aggregateTedis: mergedAggregateTedis(currentConfig, firstTedi),
			provisioningStatus: "ready",
		},
	};
	// A ready gateway is unusable to its first tedi until both FGA and the AIH
	// client exist, so converge those effects BEFORE persisting "ready": a
	// failed grant or sync then leaves the gateway undiscovered, and the next
	// onboarding retry re-enters this reconciler instead of skipping it.
	const assignedApp = {
		...app,
		name: gatewayName,
		description: gatewayDescription,
		metadata: finalMetadata,
	};
	if (firstTedi && !localDemo) {
		const assignment = resolveManagedAssignmentForApp(
			{
				id: assignedApp.id,
				name: assignedApp.name,
				slug: assignedApp.slug,
				metadata: getAppMetadataJson(assignedApp),
			},
			firstTedi,
		);
		if (assignment) {
			if (!firstTedi.descopeUserId) {
				throw new Error(`First tedi ${firstTedi.id} has no Descope identity`);
			}
			const mgmt = getManagementClient(env);
			const currentRole = (
				await getAssignedAppRoles(mgmt, firstTedi.descopeUserId, [
					assignedApp.id,
				])
			)[assignedApp.id];
			if (currentRole !== assignment.role) {
				if (currentRole) {
					await revokeAppAccess(mgmt, firstTedi.descopeUserId, assignedApp.id);
				}
				await (assignment.role === "operator"
					? grantAppOperator(mgmt, firstTedi.descopeUserId, assignedApp.id)
					: grantAppObserver(mgmt, firstTedi.descopeUserId, assignedApp.id));
			}
			const synced = await syncTediAihClientForAssignment({
				db,
				env,
				tedi: firstTedi,
				app: assignedApp,
				role: assignment.role,
			});
			if (synced.status === "skipped") {
				throw new Error(
					`First tedi MCP access was not provisioned for ${gatewaySlug}: ${synced.reason ?? "AIH client sync skipped"}`,
				);
			}
		}
	}

	const updated = await updateApp(db, app.id, {
		name: gatewayName,
		description: gatewayDescription,
		metadata: finalMetadata,
	});
	if (!updated) {
		throw new Error(`Failed to finalize MCP gateway ${gatewaySlug}`);
	}

	return {
		appId: app.id,
		descopeResourceId,
		gatewaySlug,
		mcpUrl,
	};
}
