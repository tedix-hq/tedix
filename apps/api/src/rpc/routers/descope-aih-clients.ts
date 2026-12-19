import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	createDescopeMcpServerClient,
	deleteDescopeMcpServerClient,
	type McpServerClientRecord,
	searchDescopeMcpServerClients,
	updateDescopeMcpServerClient,
} from "@tedix/auth/aih-client";
import { loadDescopeMcpServer } from "@tedix/auth/aih-mcp-server";
import { exchangeAihClientCredentials } from "@tedix/auth/aih-token";
import { forgetMcpServerClients } from "../../lib/provider-facts-cache";
import { createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { requireAihEnv } from "./descope-aih-env";
import {
	assertAihManagementAccess,
	authedOs,
	sameStringSet,
	sortedUnique,
} from "./descope-aih-shared";

function clientIdOf(client: McpServerClientRecord): string | null {
	return client.clientId ?? client.client_id ?? null;
}

function clientAudit(client: McpServerClientRecord) {
	return {
		id: client.id,
		name: client.name ?? null,
		clientId: clientIdOf(client),
		mcpServerId: client.mcpServerId ?? null,
		status: client.status ?? null,
		scopes: sortedUnique(client.scopes ?? []),
		tags: sortedUnique(client.tags ?? []),
	};
}

function extractApprovedScopeNames(
	approvedScopes: Record<string, unknown> | null | undefined,
): string[] {
	const names: string[] = [];
	for (const value of Object.values(approvedScopes ?? {})) {
		if (!Array.isArray(value)) continue;
		for (const entry of value) {
			if (typeof entry === "string") {
				names.push(entry);
				continue;
			}
			if (entry && typeof entry === "object" && "name" in entry) {
				const name = (entry as { name?: unknown }).name;
				if (typeof name === "string" && name.trim()) names.push(name);
			}
		}
	}
	return sortedUnique(names);
}

function slugifyTag(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

export const createMcpClientProcedure = authedOs.createMcpClient
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		assertAihManagementAccess(context);
		const aihEnv = requireAihEnv(context.env);
		// Delegate to the canonical helper, which handles the request (including
		// retry/base-url policy) and the nested-client response shape. Rethrow as
		// createError to preserve this procedure's error envelope (the helper
		// throws plain Error).
		try {
			return await createDescopeMcpServerClient(aihEnv, {
				name: input.name,
				mcpServerId: input.mcpServerId,
				scopes: input.scopes,
				tags: input.tags,
				approvedCallbackUrls: input.approvedCallbackUrls,
				logo: input.logo,
				forceAddAllAuthorizationInfo: input.forceAddAllAuthorizationInfo,
			});
		} catch (error) {
			throw createError(
				ErrorCodes.BAD_GATEWAY,
				error instanceof Error
					? `AIH client create failed: ${error.message}`
					: "AIH client create failed",
			);
		}
	});

export const searchMcpClientsProcedure = authedOs.searchMcpClients
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		assertAihManagementAccess(context);
		const aihEnv = requireAihEnv(context.env);
		const clients = await searchDescopeMcpServerClients(aihEnv, {
			mcpServerId: input.mcpServerId,
			clientId: input.clientId,
		});
		return {
			clients: clients.map((client) => {
				const audit = clientAudit(client);
				return {
					...audit,
					name: audit.name ?? "",
					clientId: audit.clientId ?? "",
				};
			}),
		};
	});

export const updateMcpClientProcedure = authedOs.updateMcpClient
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		assertAihManagementAccess(context);
		const aihEnv = requireAihEnv(context.env);
		forgetMcpServerClients(input.mcpServerId, input.id);
		const client = await updateDescopeMcpServerClient(aihEnv, {
			id: input.id,
			mcpServerId: input.mcpServerId,
			name: input.name,
			scopes: input.scopes,
			tags: input.tags,
			approvedCallbackUrls: input.approvedCallbackUrls,
			logo: input.logo,
		});
		return { client: clientAudit(client) };
	});

export const deleteMcpClientProcedure = authedOs.deleteMcpClient
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		assertAihManagementAccess(context);
		const aihEnv = requireAihEnv(context.env);
		forgetMcpServerClients(input.mcpServerId, input.id);
		await deleteDescopeMcpServerClient(aihEnv, {
			id: input.id,
			mcpServerId: input.mcpServerId,
		});
		return { success: true as const };
	});

export const repairDevtoolDcrClientsProcedure = authedOs.repairDevtoolDcrClients
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		assertAihManagementAccess(context);
		const aihEnv = requireAihEnv(context.env);
		const dryRun = input.dryRun ?? true;
		const server = await loadDescopeMcpServer(aihEnv, input.mcpServerId);
		const clients = await searchDescopeMcpServerClients(aihEnv, {
			mcpServerId: input.mcpServerId,
		});
		const names = new Set(
			(input.clientNames ?? ["Codex", "Claude Code", "MCPJam"]).map((name) =>
				name.toLowerCase(),
			),
		);
		const desiredScopes = sortedUnique(
			input.scopes ?? extractApprovedScopeNames(server.approvedScopes),
		);
		const serverTag = `server:${slugifyTag(server.name) || server.id}`;
		const matched = clients.filter(
			(client) =>
				names.has((client.name ?? "").toLowerCase()) ||
				(client.tags ?? []).includes("purpose:devtool"),
		);

		let updated = 0;
		let pruned = 0;
		let skipped = 0;
		const actions = [];

		for (const client of matched) {
			const currentScopes = sortedUnique(client.scopes ?? []);
			const currentTags = sortedUnique(client.tags ?? []);
			const clientNameTag = client.name
				? `client:${slugifyTag(client.name)}`
				: "client:devtool";
			const desiredTags = sortedUnique([
				...currentTags,
				clientNameTag,
				"purpose:devtool",
				client.clientId?.startsWith("https://")
					? "registration:cimd"
					: "registration:dcr",
				serverTag,
				...(input.tags ?? []),
			]);
			const shouldPrune =
				input.pruneEmptyScopeClients === true && currentScopes.length === 0;
			const needsUpdate =
				!sameStringSet(currentScopes, desiredScopes) ||
				!sameStringSet(currentTags, desiredTags);
			const action = {
				id: client.id,
				name: client.name ?? null,
				clientId: clientIdOf(client),
				status: client.status ?? null,
				action: shouldPrune
					? dryRun
						? ("would_delete" as const)
						: ("deleted" as const)
					: needsUpdate
						? dryRun
							? ("would_update" as const)
							: ("updated" as const)
						: ("skipped" as const),
				reason: shouldPrune
					? dryRun
						? "Empty-scope devtool client would be pruned"
						: "Empty-scope devtool client pruned"
					: needsUpdate
						? dryRun
							? "Client differs from desired devtool scopes/tags"
							: "Client repaired with desired devtool scopes/tags"
						: "Client already matches desired scopes/tags",
				before: { scopes: currentScopes, tags: currentTags },
				after: shouldPrune
					? { scopes: [], tags: currentTags }
					: { scopes: desiredScopes, tags: desiredTags },
			};

			if (shouldPrune && !dryRun) {
				await deleteDescopeMcpServerClient(aihEnv, {
					id: client.id,
					mcpServerId: input.mcpServerId,
				});
				pruned++;
			} else if (shouldPrune) {
				pruned++;
			} else if (needsUpdate && !dryRun) {
				await updateDescopeMcpServerClient(aihEnv, {
					id: client.id,
					mcpServerId: input.mcpServerId,
					name: client.name ?? "Devtool",
					scopes: desiredScopes,
					tags: desiredTags,
					approvedCallbackUrls: Array.isArray(client.approvedCallbackUrls)
						? (client.approvedCallbackUrls as string[])
						: undefined,
					logo: typeof client.logo === "string" ? client.logo : undefined,
				});
				updated++;
			} else if (needsUpdate) {
				updated++;
			} else {
				skipped++;
			}
			actions.push(action);
		}

		return {
			dryRun,
			mcpServerId: input.mcpServerId,
			serverName: server.name,
			matched: matched.length,
			updated,
			pruned,
			skipped,
			desiredScopes,
			desiredTags: sortedUnique([
				"purpose:devtool",
				"registration:dcr",
				"registration:cimd",
				serverTag,
				...(input.tags ?? []),
			]),
			actions,
		};
	});

export const exchangeClientCredentialsProcedure =
	authedOs.exchangeClientCredentials
		.use(AUTHZ.platformAdmin)
		.handler(async ({ input, context }) => {
			assertAihManagementAccess(context);
			const aihEnv = requireAihEnv(context.env);
			const server = await loadDescopeMcpServer(aihEnv, input.mcpServerId);
			const resource = server.audienceWhitelist?.[0];
			if (!resource) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message: "AIH MCP server is missing its Resource audience",
				});
			}
			const result = await exchangeAihClientCredentials(
				{ DESCOPE_PROJECT_ID: aihEnv.DESCOPE_PROJECT_ID },
				resource,
				input.clientId,
				input.clientSecret,
			);
			return result;
		});
