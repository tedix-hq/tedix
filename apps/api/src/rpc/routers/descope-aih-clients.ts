import { ORPCError } from "@orpc/server";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { AihEnv } from "@tedix/auth/aih-config";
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
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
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

type ClientAccess = { scopes: string[] | null; tags: string[] | null };

function clientAccess(
	client: Pick<McpServerClientRecord, "scopes" | "tags">,
	fallback?: Pick<McpServerClientRecord, "scopes" | "tags">,
): ClientAccess {
	const scopes = client.scopes ?? fallback?.scopes;
	const tags = client.tags ?? fallback?.tags;
	return {
		scopes: scopes ? sortedUnique(scopes) : null,
		tags: tags ? sortedUnique(tags) : null,
	};
}

function recordClientChange(
	context: BaseContext,
	action: "created" | "updated" | "deleted" | "repaired" | "pruned",
	mcpServerId: string,
	client: McpServerClientRecord,
	before: ClientAccess | null,
	after: ClientAccess | null,
) {
	const actor = auditActor(context);
	return emitAuditEvent(context.db, {
		// Platform management also accepts callers with no tenant context.
		organizationId: context.organizationId ?? "system",
		actorId: actor.actorId,
		actorType: actor.actorType,
		action: `aih_mcp_client.${action}`,
		resourceType: "aih_mcp_client",
		resourceId: client.id,
		metadata: {
			...actor.actorMetadata,
			mcpServerId,
			clientId: clientIdOf(client),
			clientName: client.name ?? null,
			before,
			after,
		},
	});
}

async function loadClientBeforeChange(
	env: AihEnv,
	{ mcpServerId, id }: { mcpServerId: string; id: string },
) {
	const clients = await searchDescopeMcpServerClients(env, { mcpServerId });
	return clients.find((client) => client.id === id);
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

/**
 * Run a Descope helper call and report its plain-Error failure as
 * BAD_GATEWAY with the Descope message. ORPCErrors pass through unchanged.
 */
async function descopeGateway<T>(
	action: string,
	run: () => Promise<T>,
): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (error instanceof ORPCError) throw error;
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			error instanceof Error
				? `${action} failed: ${error.message}`
				: `${action} failed`,
		);
	}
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
