import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	createDescopeMcpServerClient,
	deleteDescopeMcpServerClient,
	searchDescopeMcpServerClients,
	updateDescopeMcpServerClient,
} from "@tedix/auth/aih-client";
import { loadDescopeMcpServer } from "@tedix/auth/aih-mcp-server";
import { exchangeAihClientCredentials } from "@tedix/auth/aih-token";
import { forgetMcpServerClients } from "../../lib/provider-facts-cache";
import { AUTHZ } from "../orpc-authorization";
import {
	clientAccess,
	clientAudit,
	clientIdOf,
	descopeGateway,
	extractApprovedScopeNames,
	loadClientBeforeChange,
	recordClientChange,
	slugifyTag,
} from "./descope-aih-client-helpers";
import { requireAihEnv } from "./descope-aih-env";
import {
	assertAihManagementAccess,
	authedOs,
	sameStringSet,
	sortedUnique,
} from "./descope-aih-shared";

export const createMcpClientProcedure = authedOs.createMcpClient
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		assertAihManagementAccess(context);
		const aihEnv = requireAihEnv(context.env);
		const client = await descopeGateway("AIH client create", () =>
			createDescopeMcpServerClient(aihEnv, {
				name: input.name,
				mcpServerId: input.mcpServerId,
				scopes: input.scopes,
				tags: input.tags,
				approvedCallbackUrls: input.approvedCallbackUrls,
				logo: input.logo,
				forceAddAllAuthorizationInfo: input.forceAddAllAuthorizationInfo,
			}),
		);
		// Create returns credentials only. Record the supplied scopes and tags;
		// null means the provider chose the value.
		await recordClientChange(
			context,
			"created",
			input.mcpServerId,
			{ id: client.id, clientId: client.clientId, name: input.name },
			null,
			clientAccess(input),
		);
		return client;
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
		const previous = await descopeGateway("AIH client read", () =>
			loadClientBeforeChange(aihEnv, input),
		);
		forgetMcpServerClients(input.mcpServerId, input.id);
		const client = await descopeGateway("AIH client update", () =>
			updateDescopeMcpServerClient(aihEnv, {
				id: input.id,
				mcpServerId: input.mcpServerId,
				name: input.name,
				scopes: input.scopes,
				tags: input.tags,
				approvedCallbackUrls: input.approvedCallbackUrls,
				logo: input.logo,
			}),
		);
		await recordClientChange(
			context,
			"updated",
			input.mcpServerId,
			{
				id: input.id,
				clientId:
					clientIdOf(client) ?? previous?.clientId ?? previous?.client_id,
				name: client.name ?? input.name,
			},
			previous ? clientAccess(previous) : null,
			clientAccess(client, input),
		);
		return { client: clientAudit(client) };
	});

export const deleteMcpClientProcedure = authedOs.deleteMcpClient
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		assertAihManagementAccess(context);
		const aihEnv = requireAihEnv(context.env);
		const previous = await descopeGateway("AIH client read", () =>
			loadClientBeforeChange(aihEnv, input),
		);
		forgetMcpServerClients(input.mcpServerId, input.id);
		await descopeGateway("AIH client delete", () =>
			deleteDescopeMcpServerClient(aihEnv, {
				id: input.id,
				mcpServerId: input.mcpServerId,
			}),
		);
		await recordClientChange(
			context,
			"deleted",
			input.mcpServerId,
			previous ?? { id: input.id },
			previous ? clientAccess(previous) : null,
			null,
		);
		return { success: true as const };
	});

export const repairDevtoolDcrClientsProcedure = authedOs.repairDevtoolDcrClients
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		assertAihManagementAccess(context);
		const aihEnv = requireAihEnv(context.env);
		const dryRun = input.dryRun ?? true;
		const repair = "AIH devtool client repair";
		const server = await descopeGateway(repair, () =>
			loadDescopeMcpServer(aihEnv, input.mcpServerId),
		);
		const clients = await descopeGateway(repair, () =>
			searchDescopeMcpServerClients(aihEnv, {
				mcpServerId: input.mcpServerId,
			}),
		);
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
				clientIdOf(client)?.startsWith("https://")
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
				await descopeGateway(repair, () =>
					deleteDescopeMcpServerClient(aihEnv, {
						id: client.id,
						mcpServerId: input.mcpServerId,
					}),
				);
				await recordClientChange(
					context,
					"pruned",
					input.mcpServerId,
					client,
					action.before,
					null,
				);
				pruned++;
			} else if (shouldPrune) {
				pruned++;
			} else if (needsUpdate && !dryRun) {
				const repaired = await descopeGateway(repair, () =>
					updateDescopeMcpServerClient(aihEnv, {
						id: client.id,
						mcpServerId: input.mcpServerId,
						name: client.name ?? "Devtool",
						scopes: desiredScopes,
						tags: desiredTags,
						approvedCallbackUrls: Array.isArray(client.approvedCallbackUrls)
							? (client.approvedCallbackUrls as string[])
							: undefined,
						logo: typeof client.logo === "string" ? client.logo : undefined,
					}),
				);
				await recordClientChange(
					context,
					"repaired",
					input.mcpServerId,
					client,
					action.before,
					clientAccess(repaired, action.after),
				);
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
			const exchange = "AIH client credentials exchange";
			const server = await descopeGateway(exchange, () =>
				loadDescopeMcpServer(aihEnv, input.mcpServerId),
			);
			const resource = server.audienceWhitelist?.[0];
			if (!resource) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message: "AIH MCP server is missing its Resource audience",
				});
			}
			return descopeGateway(exchange, () =>
				exchangeAihClientCredentials(
					{ DESCOPE_PROJECT_ID: aihEnv.DESCOPE_PROJECT_ID },
					resource,
					input.clientId,
					input.clientSecret,
				),
			);
		});
