import { ORPCError } from "@orpc/server";
import {
	type McpServerClientRecord,
	searchDescopeMcpServerClients,
} from "@tedix/auth/aih-client";
import type { AihEnv } from "@tedix/auth/aih-config";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { sortedUnique } from "./descope-aih-shared";

export function clientIdOf(client: McpServerClientRecord): string | null {
	return client.clientId ?? client.client_id ?? null;
}

export function clientAudit(client: McpServerClientRecord) {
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

export function clientAccess(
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

export function recordClientChange(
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

export async function loadClientBeforeChange(
	env: AihEnv,
	{ mcpServerId, id }: { mcpServerId: string; id: string },
) {
	const clients = await searchDescopeMcpServerClients(env, { mcpServerId });
	return clients.find((client) => client.id === id);
}

export function extractApprovedScopeNames(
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
export async function descopeGateway<T>(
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

export function slugifyTag(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}
