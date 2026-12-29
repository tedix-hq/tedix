import { call, ORPCError } from "@orpc/server";
import {
	WorkspaceConnectionSetupInputSchema,
	type WorkspaceConnectionSetupAction,
	type WorkspaceConnectionSetupResult,
} from "@tedix/api-contract/schemas/workspace-connection-setup";
import {
	buildConnectionSetupUrl,
	connectionCheckGuidance,
	missingCapabilities,
} from "@tedix/api-contract/utils/connection-capabilities";
import { workspaceOnlyOpenableBy } from "@tedix/api-contract/utils/os-collaborator-graph";
import { getCatalogSlugs } from "@tedix/db/queries/catalog/get-app";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import { loadOsWorkspacePermissionRows } from "@tedix/db/queries/os-collaborators/permission-graph";
import { getToolByAppAndToolIdForOrganization } from "@tedix/db/queries/tools/app-tools";
import type { BaseContext } from "../rpc/context";
import { createError, ErrorCodes } from "../rpc/orpc";
import { appSecretsContractRouter } from "../rpc/routers/app-secrets";
import { appToolsContractRouter } from "../rpc/routers/app-tools";
import { appsContractRouter } from "../rpc/routers/apps";
import { catalogContractRouter } from "../rpc/routers/catalog";
import { connectionsContractRouter } from "../rpc/routers/connections";
import { mcpServerContractRouter } from "../rpc/routers/mcp-server";
import { listOrgSecrets } from "../rpc/routers/organization-secrets";
import { workspaceSenderContext } from "./workspace-sender";
import { workspaceCatalogRead } from "./workspace-catalog-read";

const PAGE = 50;

/** Procedure refusals raised before anything is written. */
const REFUSALS = new Set<string>([
	ErrorCodes.BAD_REQUEST,
	ErrorCodes.FORBIDDEN,
	ErrorCodes.NOT_FOUND,
	ErrorCodes.PRECONDITION_FAILED,
	ErrorCodes.UNAUTHORIZED,
]);

const refused = (message: string): WorkspaceConnectionSetupResult => ({
	status: "refused",
	message,
});

/**
 * Accounts, installed apps and tools for a private workspace chat. Called only
 * by the dedicated WorkerEntrypoint. The store asserts who sent the turn; their
 * membership and that nobody else can open the workspace are read live here,
 * and each existing procedure checks what they may do.
 */
export async function workspaceConnectionSetup(
	env: CloudflareEnv,
	input: unknown,
): Promise<WorkspaceConnectionSetupResult> {
	const parsed = WorkspaceConnectionSetupInputSchema.safeParse(input);
	if (!parsed.success) return refused("The connections request is invalid.");
	const request = parsed.data;
	const sender = await workspaceSenderContext(
		env,
		request,
		"workspace-connection-setup",
	).catch((error) => {
		console.warn("[Connections] sender not confirmed", error);
		return null;
	});
	if (!sender)
		return refused(
			"Your access to this workspace could not be confirmed. Nothing was changed.",
		);
	const permissions = await loadOsWorkspacePermissionRows(sender.context.db, {
		...request,
		collaborators: false,
	});
	if (
		!workspaceOnlyOpenableBy({
			userId: request.userId,
			workspace: sender.workspace,
			edges: permissions.edges,
			links: permissions.links,
		})
	)
		return refused(
			"Connections and tools can be managed only from the person's own private workspace. Nothing was changed.",
		);
	try {
		return {
			status: "ok",
			result: await run(sender.context, request.organizationId, request.call),
		};
	} catch (error) {
		if (error instanceof ORPCError && REFUSALS.has(error.code))
			return refused(error.message);
		throw error;
	}
}

async function run(
	context: BaseContext,
	organizationId: string,
	request: WorkspaceConnectionSetupAction,
): Promise<unknown> {
	const rpc = { context };
	const requireApp = async (slug: string) => {
		const app = await getAppBySlugForOrg(context.db, slug, organizationId);
		if (!app)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"No installed app has that name. Use the slug from env.connections.apps().",
			);
		return app;
	};
	switch (request.action) {
		case "accounts": {
			const inventory = await call(
				connectionsContractRouter.getConnectionsOverview,
				{
					scope: request.connectionScope,
					q: request.query ?? "",
					status: request.needsAttention ? "attention" : "all",
					...(request.providerId ? { providerId: request.providerId } : {}),
					limit: PAGE,
					offset: request.offset,
				},
				rpc,
			);
			return {
				accounts: inventory.rows.map((row) => ({
					providerId: row.provider.appId,
					service: row.provider.name,
					label: row.instanceLabel ?? null,
					connectionScope: request.connectionScope,
					state: row.accountState,
					...connectionCheckGuidance(row),
					missingAccess: missingCapabilities(row.capabilities).map(
						({ label }) => label,
					),
					usedBy: [...new Set(row.references.map(({ appSlug }) => appSlug))],
					setupUrl: buildConnectionSetupUrl({
						providerId: row.provider.appId,
						scope: row.scope,
						connectionInstanceId: row.connectionInstanceId,
					}),
				})),
				total: inventory.total,
				hasMore: inventory.hasMore,
				complete: inventory.verificationComplete,
			};
		}
		case "apps": {
			const [page, gateway] = await Promise.all([
				call(
					appsContractRouter.list,
					{ query: request.query, limit: PAGE, offset: request.offset },
					rpc,
				),
				call(appsContractRouter.listGatewayMemberships, undefined, rpc),
			]);
			const slugs = await getCatalogSlugs(
				context.db,
				page.data.flatMap((app) =>
					app.catalogAppId ? [app.catalogAppId] : [],
				),
			);
			const available = new Set(
				gateway.memberships.flatMap(({ appId, enabled }) =>
					enabled ? [appId] : [],
				),
			);
			return {
				apps: page.data.map((app) => ({
					id: app.id,
					app: app.slug,
					name: app.name,
					description: app.description,
					visibility: app.visibility,
					catalogAppId: app.catalogAppId ?? null,
					catalogUrl:
						app.catalogAppId && slugs.has(app.catalogAppId)
							? `/explore/apps/${slugs.get(app.catalogAppId)}`
							: null,
					availableToAgents: available.has(app.id),
				})),
				total: page.pagination.total,
				hasMore: page.pagination.hasMore,
			};
		}
		case "readTool":
		case "tools": {
			const app = await requireApp(request.app);
			if (
				request.action === "readTool" ||
				(app.sourceAppId && app.catalogAppId)
			) {
				const result = await workspaceCatalogRead(
					context,
					organizationId,
					app,
					request,
					PAGE,
				);
				if (result) return result;
				if (request.action === "readTool")
					throw createError(
						ErrorCodes.FORBIDDEN,
						"This tool is unavailable for public reads.",
					);
			}
			const page = await call(
				appToolsContractRouter.list,
				{
					appId: app.id,
					query: request.query,
					limit: PAGE,
					offset: request.offset,
				},
				rpc,
			);
			return {
				tools: page.data.map((tool) => ({
					tool: tool.toolId,
					title: tool.title,
					description: tool.description,
					enabled: tool.enabled,
					readOnly: tool.annotations?.readOnlyHint === true,
					destructive: tool.annotations?.destructiveHint === true,
				})),
				total: page.pagination.total,
				hasMore: page.pagination.hasMore,
			};
		}
		case "serverStatus": {
			const app = await requireApp(request.app);
			const status = await call(
				mcpServerContractRouter.getStatus,
				{ appId: app.id },
				rpc,
			);
			return {
				registered: status.registered,
				scopesSynced: status.scopesSynced,
				lastSyncedAt: status.lastSyncedAt,
				lastSyncError: status.lastSyncError,
			};
		}
		case "catalog": {
			const page = await call(
				catalogContractRouter.list,
				{
					search: request.query,
					limit: PAGE,
					offset: request.offset,
					...(request.noSignIn ? { noSignIn: true, installable: true } : {}),
				},
				rpc,
			);
			return {
				apps: page.apps.map((app) => ({
					catalogApp: app.slug,
					url: app.slug ? `/explore/apps/${app.slug}` : null,
					catalogAppId: app.id,
					noSignIn: app.noSignIn === true,
					toolCount: app.mcpToolCount,
					name: app.name,
					description: app.description,
					canInstall: app.slug !== null && app.installability.installable,
					...(app.installability.installable
						? {}
						: { reason: app.installability.reason }),
				})),
				total: page.total,
				hasMore: page.pagination.hasMore,
			};
		}
		case "secretNames": {
			// The stored hint repeats part of the value, so it stays out of chats.
			const { data } = request.app
				? await call(
						appSecretsContractRouter.list,
						{ appId: (await requireApp(request.app)).id },
						rpc,
					)
				: await call(listOrgSecrets, { organizationId }, rpc);
			return {
				secrets: data.map((secret) => ({
					name: secret.name,
					updatedAt: secret.updatedAt,
				})),
			};
		}
		case "setTool": {
			const app = await requireApp(request.app);
			const tool = await getToolByAppAndToolIdForOrganization(context.db, {
				organizationId,
				appId: app.id,
				toolId: request.tool,
			});
			if (!tool)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"That app has no tool with this name. List them with env.connections.tools().",
				);
			const saved = await call(
				request.enabled
					? appToolsContractRouter.enable
					: appToolsContractRouter.disable,
				{ appId: app.id, toolId: tool.id },
				rpc,
			);
			return { app: app.slug, tool: saved.toolId, enabled: saved.enabled };
		}
		case "setAppAvailability": {
			const app = await requireApp(request.app);
			await call(
				appsContractRouter.setGatewayMembership,
				{ appId: app.id, enabled: request.enabled },
				rpc,
			);
			return { app: app.slug, availableToAgents: request.enabled };
		}
		case "renameAccount": {
			const inventory = await call(
				connectionsContractRouter.getConnectionsOverview,
				{
					scope: request.connectionScope,
					providerId: request.providerId,
					accountChecks: "later",
					limit: 100,
				},
				rpc,
			);
			const matches = inventory.rows.filter(
				(row) =>
					row.connectionInstanceId &&
					row.instanceLabel === request.currentLabel,
			);
			const id = matches[0]?.connectionInstanceId;
			if (!id || matches.length > 1 || inventory.hasMore)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"No single named account has that label. The person can rename it on the Connections page.",
				);
			await call(
				connectionsContractRouter.renameConnectionInstance,
				{
					id,
					label: request.label,
					scope: request.connectionScope === "personal" ? "user" : "tenant",
				},
				rpc,
			);
			return { providerId: request.providerId, label: request.label };
		}
		case "installApp": {
			const catalogApp = await call(
				catalogContractRouter.getBySlug,
				{ slug: request.catalogApp },
				rpc,
			);
			if (!catalogApp)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"No catalog app has that name. Search with env.connections.catalog().",
				);
			const { app } = await call(
				catalogContractRouter.installFromCatalog,
				{ catalogAppId: catalogApp.id },
				rpc,
			);
			return {
				id: app.id,
				app: app.slug,
				name: app.name,
				next:
					catalogApp.authTypes?.length === 1 &&
					catalogApp.authTypes[0] === "NONE"
						? "No sign-in required. Check tool availability before use."
						: "Check env.connections.accounts() for an account this app still needs. The person signs in.",
			};
		}
	}
}
