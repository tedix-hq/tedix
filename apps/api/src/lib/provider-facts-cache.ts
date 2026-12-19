import type { searchDescopeMcpServerClients } from "@tedix/auth/aih-client";
import {
	deleteDescopeMcpServer,
	loadDescopeMcpServer,
	updateDescopeMcpServer,
} from "@tedix/auth/aih-mcp-server";

/**
 * Short-lived, isolate-local memory of what the identity provider said.
 *
 * Only complete, successful answers are stored: a failed read, a denial or a
 * pending read is never kept, so each request that misses asks the provider
 * itself. Entries expire after {@link PROVIDER_FACTS_TTL_MS}; a change made
 * only at the provider takes effect within that time, and Tedix revoke paths
 * forget the affected entries at once.
 */
const PROVIDER_FACTS_TTL_MS = 30_000;
const PROVIDER_FACTS_MAX_ENTRIES = 500;
/**
 * How old an entry may be when it stands in for a provider that did not
 * answer at all (see {@link ProviderFactsCache.lastVerified}). For a few
 * minutes at a time the provider stalled every read, and every grant check
 * that missed the 30-second cache was refused.
 */
export const LAST_VERIFIED_PROVIDER_FACTS_MAX_AGE_MS = 10 * 60_000;

export class ProviderFactsCache<T> {
	readonly #entries = new Map<string, { value: T; storedAt: number }>();

	get(key: string, now = Date.now()): T | null {
		const entry = this.#entries.get(key);
		if (!entry) return null;
		if (now - entry.storedAt < PROVIDER_FACTS_TTL_MS) return entry.value;
		if (now - entry.storedAt > LAST_VERIFIED_PROVIDER_FACTS_MAX_AGE_MS)
			this.#entries.delete(key);
		return null;
	}

	/**
	 * The last complete answer, up to
	 * {@link LAST_VERIFIED_PROVIDER_FACTS_MAX_AGE_MS} old, for a caller whose
	 * own provider read failed. Forgotten entries are gone here too.
	 */
	lastVerified(
		key: string,
		now = Date.now(),
	): { value: T; ageMs: number } | null {
		const entry = this.#entries.get(key);
		if (!entry) return null;
		const ageMs = now - entry.storedAt;
		if (ageMs > LAST_VERIFIED_PROVIDER_FACTS_MAX_AGE_MS) {
			this.#entries.delete(key);
			return null;
		}
		return { value: entry.value, ageMs };
	}

	set(key: string, value: T, now = Date.now()): void {
		this.#entries.delete(key);
		this.#entries.set(key, { value, storedAt: now });
		while (this.#entries.size > PROVIDER_FACTS_MAX_ENTRIES) {
			const oldest = this.#entries.keys().next().value;
			if (oldest === undefined) break;
			this.#entries.delete(oldest);
		}
	}

	/** Forget every entry whose key matches, or all entries. */
	forget(matches?: (key: string) => boolean): void {
		if (!matches) {
			this.#entries.clear();
			return;
		}
		for (const key of [...this.#entries.keys()]) {
			if (matches(key)) this.#entries.delete(key);
		}
	}
}

type McpServerRegistration = Awaited<ReturnType<typeof loadDescopeMcpServer>>;

const registrations = new ProviderFactsCache<McpServerRegistration>();
let registrationGeneration = 0;

/**
 * The provider's registration of one MCP server (audience, approved scopes).
 * `fresh` always asks the provider, for callers that must not act on a
 * remembered answer (platform administration).
 */
export async function loadMcpServerRegistration(
	env: Parameters<typeof loadDescopeMcpServer>[0],
	mcpServerId: string,
	options: { fresh?: boolean } = {},
): Promise<McpServerRegistration> {
	if (!options.fresh) {
		const known = registrations.get(mcpServerId);
		if (known) return known;
	}
	const generation = registrationGeneration;
	const server = await loadDescopeMcpServer(env, mcpServerId);
	if (generation === registrationGeneration && server?.id === mcpServerId)
		registrations.set(mcpServerId, server);
	return server;
}

/** Forget remembered MCP server registrations (one server, or all). */
export function forgetMcpServerRegistrations(mcpServerId?: string): void {
	// Invalidate pending loads too, before they can restore old scopes.
	registrationGeneration++;
	registrations.forget(
		mcpServerId === undefined ? undefined : (key) => key === mcpServerId,
	);
}

/**
 * Write a registration at the provider and forget what this isolate
 * remembered of it, so the next credential issue reads the new approved
 * scopes instead of a ceiling up to {@link PROVIDER_FACTS_TTL_MS} old.
 * Forgotten even when the provider call fails: a partial write is unknown.
 */
export async function updateMcpServerRegistration(
	env: Parameters<typeof updateDescopeMcpServer>[0],
	server: Parameters<typeof updateDescopeMcpServer>[1],
): Promise<Awaited<ReturnType<typeof updateDescopeMcpServer>>> {
	try {
		return await updateDescopeMcpServer(env, server);
	} finally {
		forgetMcpServerRegistrations(server.id);
	}
}

/** Delete a registration at the provider and forget it here. */
export async function deleteMcpServerRegistration(
	env: Parameters<typeof deleteDescopeMcpServer>[0],
	mcpServerId: string,
): Promise<void> {
	try {
		await deleteDescopeMcpServer(env, mcpServerId);
	} finally {
		forgetMcpServerRegistrations(mcpServerId);
	}
}

type McpServerClient = Awaited<
	ReturnType<typeof searchDescopeMcpServerClients>
>[number];

const serverClients = new ProviderFactsCache<McpServerClient>();
let serverClientGeneration = 0;

function serverClientKey(mcpServerId: string, clientRecordId: string) {
	return JSON.stringify([mcpServerId, clientRecordId]);
}

/** Remembered verified registrations of these clients on one MCP server. */
export function rememberedMcpServerClients(
	mcpServerId: string,
	clientRecordIds: readonly string[],
): McpServerClient[] {
	return clientRecordIds.flatMap((id) => {
		const client = serverClients.get(serverClientKey(mcpServerId, id));
		return client ? [client] : [];
	});
}

/**
 * Mark taken before a provider search; pass it to
 * {@link rememberMcpServerClients} so a search that a forget overtook is not
 * kept.
 */
export function mcpServerClientsMark(): number {
	return serverClientGeneration;
}

/**
 * Keep the verified registrations among `clients` whose ids are listed. A
 * client in any other state is not kept, so it is looked up again next time.
 * Nothing is kept when any client was forgotten since `mark`: the search may
 * predate a revoke.
 */
export function rememberMcpServerClients(
	mcpServerId: string,
	clients: readonly McpServerClient[],
	clientRecordIds: readonly string[],
	mark: number,
): void {
	if (mark !== serverClientGeneration) return;
	for (const client of clients) {
		if (
			client.status === "verified" &&
			client.mcpServerId === mcpServerId &&
			clientRecordIds.includes(client.id)
		)
			serverClients.set(serverClientKey(mcpServerId, client.id), client);
	}
}

/** Forget remembered client registrations (one client, one server, or all). */
export function forgetMcpServerClients(
	mcpServerId?: string,
	clientRecordId?: string,
): void {
	// Invalidate pending searches too, before they can restore a revoked client.
	serverClientGeneration++;
	serverClients.forget(
		mcpServerId === undefined
			? undefined
			: (key) => {
					const [server, id] = JSON.parse(key) as string[];
					return (
						server === mcpServerId &&
						(clientRecordId === undefined || id === clientRecordId)
					);
				},
	);
}
