/// <reference path="../../worker-configuration.d.ts" />
import type { McpServerClientRecord } from "@tedix/auth/aih-client";
import { isLocalExternalAgentCredential } from "@tedix/auth/external-agent-credential";
/**
 * External-agent MCP client reaper.
 *
 * Sessions on the leased provider path (the token-exchange canary's
 * fallback, and sessions from before the exchange) register a Descope MCP
 * client per session. Exchanged sessions use internal tokens; this job drains
 * the provider client rows and expires local token rows without deleting a
 * provider client.
 *
 * This job deletes the Descope client of every credential row that expired or
 * was revoked without its deletion finishing. The candidate query excludes M2M
 * binding ids, and unexpired active credentials stay untouched.
 *
 * It then sweeps per-session clients outside that queue: a client tagged
 * `external-agent-session:<id>` whose row was already marked cleaned, or was
 * never recorded. Session auth requires an active, unexpired credential row
 * naming the client, so such a client is deleted when no such row names it
 * and its session holds no issuance lease (a client created moments ago whose
 * row is not written yet). Session status is not used: sessions are rarely
 * ended, so most stay active long after their last credential. Tedi clients, M2M
 * binding clients and clients without a session tag (Claude Code, ChatGPT, the
 * Tedix CLI) are never touched.
 *
 * Descope fails a whole batch delete when one id no longer exists (400
 * E113118), so each run first lists each server's clients once. Candidates
 * missing from that list are recorded as cleaned without a Descope call; only
 * the rest are batch-deleted. An empty list is trusted only when the
 * project's MCP server list (loaded once a run) no longer has that server;
 * then every candidate of the server is recorded as cleaned. A batch that still fails is retried one client
 * at a time. Rows left unresolved, or deferred by the call budget, are marked
 * so they move to the back of the queue and the rest keeps draining. A
 * cleanup timestamp is recorded only after deletion succeeds or Descope shows
 * the client is gone.
 *
 * Descope allows about 100 management calls per 60 s across the project, and
 * credential issuance shares that budget, so each run spends at most
 * {@link MAX_CALLS_PER_TICK} calls, one per {@link CALL_INTERVAL_MS}. The
 * sweep reuses client lists fetched for the queue and spends what is left.
 */

const MAX_REAP_PER_TICK = 2_000;
const DELETE_CHUNK = 100;
const MAX_CALLS_PER_TICK = 60;
const CALL_INTERVAL_MS = 1_000;
/** One attempt: the Tedix Unified list is ~17.5 MB and takes ~3 s. */
const LIST_TIMEOUT_MS = 15_000;
const WRITE_CHUNK = 50;
const WRITE_INTERVAL_MS = 50;

/** Status and a bounded slice of the provider's answer; never request data. */
function describeDescopeError(error: unknown): {
	status: number | null;
	detail: string;
} {
	const message = error instanceof Error ? error.message : String(error);
	const status = /\[(\d{3})\b/.exec(message)?.[1];
	return {
		status: status ? Number(status) : null,
		detail: message.slice(0, 500),
	};
}

const UUID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The session a per-session external-agent client was issued to, or null. */
function sessionOfClient(tags: readonly string[]): {
	organizationId: string;
	principalId: string;
	sessionId: string;
} | null {
	if (
		!tags.includes("external-agent") ||
		tags.some((tag) => tag.startsWith("tedi:"))
	)
		return null;
	const only = (prefix: string) => {
		const values = tags
			.filter((tag) => tag.startsWith(prefix))
			.map((tag) => tag.slice(prefix.length));
		return values.length === 1 && values[0] ? values[0] : null;
	};
	const organizationId = only("external-agent-org:");
	const principalId = only("external-agent-principal:");
	const sessionId = only("external-agent-session:");
	return organizationId && principalId && sessionId && UUID.test(sessionId)
		? { organizationId, principalId, sessionId }
		: null;
}

function isDescopeNotFound(error: unknown): boolean {
	const { status, detail } = describeDescopeError(error);
	return status === 404 || /E113118|not[\s_-]?found/i.test(detail);
}

export async function runExternalAgentMcpClientReaperTick(
	env: CloudflareEnv,
	runId: string,
	options: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<Record<string, number>> {
	// Local without Descope management creds: nothing to reap remotely.
	if (!env.DESCOPE_PROJECT_ID || !env.DESCOPE_MANAGEMENT_KEY) return {};

	const { coreDb } = await import("@tedix/db/core-store/scope");
	const { requireAihEnv } = await import("../rpc/routers/descope-aih-env");
	const {
		deleteDescopeMcpServerClient,
		deleteDescopeMcpServerClients,
		searchDescopeMcpServerClients,
	} = await import("@tedix/auth/aih-client");
	const { loadAllDescopeMcpServers } =
		await import("@tedix/auth/aih-mcp-server");
	const {
		listHeldExternalAgentSessionClients,
		listReapableExternalAgentMcpCredentials,
		markExternalAgentMcpCredentialCleanupAttempted,
		markExternalAgentMcpCredentialsReaped,
	} =
		await import("@tedix/db/queries/external-agent-identity/mcp-credential-reaping");

	const db = coreDb(env);
	const aihEnv = requireAihEnv(env);
	const nowIso = new Date().toISOString();
	const sleep =
		options.sleep ??
		((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const log = (fields: Record<string, unknown>) =>
		JSON.stringify({
			job: "external-agent-mcp-client-reaper",
			runId,
			...fields,
		});

	const reapable = await listReapableExternalAgentMcpCredentials(db, {
		expiredBefore: nowIso,
		limit: MAX_REAP_PER_TICK,
	});

	// Descope's batch delete is per-server, so group the ids by server.
	const idsByServer = new Map<string, string[]>();
	const expiredFederatedIds: string[] = [];
	for (const row of reapable) {
		// Federated credentials own no remote client; only expire the local ledger.
		if (isLocalExternalAgentCredential(row.clientRecordId)) {
			expiredFederatedIds.push(row.clientRecordId);
			continue;
		}
		const ids = idsByServer.get(row.mcpServerId) ?? [];
		ids.push(row.clientRecordId);
		idsByServer.set(row.mcpServerId, ids);
	}

	let calls = 0;
	// Each server gets an equal share of what is left of the call budget, so
	// one server's backlog cannot starve the others.
	let budget = MAX_CALLS_PER_TICK;
	const call = async <T>(operation: () => Promise<T>): Promise<T> => {
		if (calls > 0) await sleep(CALL_INTERVAL_MS);
		calls++;
		return operation();
	};
	const listClients = (mcpServerId: string) =>
		searchDescopeMcpServerClients(
			aihEnv,
			{ mcpServerId },
			{ deadline: Date.now() + LIST_TIMEOUT_MS, timeoutMs: LIST_TIMEOUT_MS },
		);
	const deletedClientRecordIds: string[] = [];
	const missingClientRecordIds: string[] = [];
	const unresolvedClientRecordIds: string[] = [];
	let listed = 0;
	let listFailures = 0;
	let serverGoneMarkedDone = 0;
	// Loaded at most once a run.
	let liveServerIds: Promise<Set<string> | null> | undefined;
	const loadLiveServerIds = () =>
		(liveServerIds ??= call(() => loadAllDescopeMcpServers(aihEnv)).then(
			(servers) => {
				const ids = new Set((servers ?? []).map((server) => server.id));
				// An empty answer is not trusted to mean every server is gone.
				return ids.size ? ids : null;
			},
			(error) => {
				console.error(
					log({ event: "server_list_failed", ...describeDescopeError(error) }),
				);
				return null;
			},
		));
	const serverStillExists = async (
		mcpServerId: string,
	): Promise<boolean | null> => {
		const ids = await loadLiveServerIds();
		return ids ? ids.has(mcpServerId) : null;
	};
	// Client lists fetched for the queue, reused by the sweep.
	const clientsByServer = new Map<string, McpServerClientRecord[]>();
	let batchFailures = 0;
	let alreadyGone = 0;
	let deleteFailures = 0;
	let deferred = 0;
	/** Delete ids on one server within the budget, falling back to singles. */
	const deleteOnServer = async (
		mcpServerId: string,
		ids: string[],
		deleted: string[],
		unresolved: string[],
	) => {
		for (let i = 0; i < ids.length; i += DELETE_CHUNK) {
			const chunk = ids.slice(i, i + DELETE_CHUNK);
			if (calls >= budget) {
				deferred += chunk.length;
				unresolved.push(...chunk);
				continue;
			}
			try {
				await call(() =>
					deleteDescopeMcpServerClients(aihEnv, { ids: chunk, mcpServerId }),
				);
				deleted.push(...chunk);
				continue;
			} catch (error) {
				batchFailures++;
				console.error(
					log({
						event: "batch_delete_failed",
						mcpServerId,
						ids: chunk.length,
						...describeDescopeError(error),
					}),
				);
			}
			// One bad id must not hold back the others: delete one by one.
			for (const id of chunk) {
				if (calls >= budget) {
					deferred++;
					unresolved.push(id);
					continue;
				}
				try {
					await call(() =>
						deleteDescopeMcpServerClient(aihEnv, { id, mcpServerId }),
					);
					deleted.push(id);
				} catch (error) {
					if (isDescopeNotFound(error)) {
						alreadyGone++;
						deleted.push(id);
						continue;
					}
					deleteFailures++;
					unresolved.push(id);
					console.error(
						log({
							event: "client_delete_failed",
							mcpServerId,
							clientRecordId: id,
							...describeDescopeError(error),
						}),
					);
				}
			}
		}
	};
	let serversLeft = idsByServer.size;
	for (const [mcpServerId, ids] of idsByServer) {
		budget = Math.min(
			MAX_CALLS_PER_TICK,
			calls +
				Math.max(1, Math.floor((MAX_CALLS_PER_TICK - calls) / serversLeft--)),
		);
		let pending = ids;
		if (calls < budget) {
			try {
				const clients = await call(() => listClients(mcpServerId));
				const existing = new Set(clients.map((client) => client.id));
				if (existing.size === 0) {
					// No clients at all: either the server is gone, and so are all
					// its clients, or the answer is not trusted.
					if ((await serverStillExists(mcpServerId)) === false) {
						serverGoneMarkedDone += ids.length;
						missingClientRecordIds.push(...ids);
						continue;
					}
					throw new Error("MCP server client list came back empty");
				}
				listed += existing.size;
				clientsByServer.set(mcpServerId, clients);
				pending = ids.filter((id) => existing.has(id));
				missingClientRecordIds.push(...ids.filter((id) => !existing.has(id)));
			} catch (error) {
				// Without the list, delete as before and resolve misses one by one.
				listFailures++;
				console.error(
					log({
						event: "client_list_failed",
						mcpServerId,
						...describeDescopeError(error),
					}),
				);
			}
		}
		await deleteOnServer(
			mcpServerId,
			pending,
			deletedClientRecordIds,
			unresolvedClientRecordIds,
		);
	}

	// Sweep per-session clients no reapable row names.
	budget = MAX_CALLS_PER_TICK;
	const queued = new Set(reapable.map((row) => row.clientRecordId));
	const orphans: Array<
		{ clientRecordId: string; mcpServerId: string } & NonNullable<
			ReturnType<typeof sessionOfClient>
		>
	> = [];
	let sweepListFailures = 0;
	const sweepServerIds =
		liveServerIds || calls < budget ? await loadLiveServerIds() : null;
	for (const mcpServerId of sweepServerIds ?? []) {
		let clients = clientsByServer.get(mcpServerId);
		if (!clients) {
			if (calls >= budget) break;
			try {
				clients = await call(() => listClients(mcpServerId));
			} catch (error) {
				sweepListFailures++;
				console.error(
					log({
						event: "sweep_client_list_failed",
						mcpServerId,
						...describeDescopeError(error),
					}),
				);
				continue;
			}
		}
		for (const client of clients) {
			const session = sessionOfClient(client.tags ?? []);
			if (session && !queued.has(client.id))
				orphans.push({ clientRecordId: client.id, mcpServerId, ...session });
		}
	}
	let orphansHeld = 0;
	const orphanDeletedIds: string[] = [];
	const orphanUnresolvedIds: string[] = [];
	if (orphans.length) {
		const held = await listHeldExternalAgentSessionClients(db, {
			clients: orphans.map(({ mcpServerId: _server, ...client }) => client),
			now: nowIso,
		});
		const orphanIdsByServer = new Map<string, string[]>();
		for (const orphan of orphans) {
			if (held.has(orphan.clientRecordId)) {
				orphansHeld++;
				continue;
			}
			const ids = orphanIdsByServer.get(orphan.mcpServerId) ?? [];
			ids.push(orphan.clientRecordId);
			orphanIdsByServer.set(orphan.mcpServerId, ids);
		}
		for (const [mcpServerId, ids] of orphanIdsByServer)
			await deleteOnServer(
				mcpServerId,
				ids,
				orphanDeletedIds,
				orphanUnresolvedIds,
			);
	}

	// At most MAX_REAP_PER_TICK rows, written 50 at a time with a short pause.
	let writes = 0;
	const paced = async (
		ids: string[],
		write: (chunk: string[]) => Promise<unknown>,
	) => {
		for (let i = 0; i < ids.length; i += WRITE_CHUNK) {
			if (writes++ > 0) await sleep(WRITE_INTERVAL_MS);
			await write(ids.slice(i, i + WRITE_CHUNK));
		}
	};
	let revoked = 0;
	await paced(
		[
			...deletedClientRecordIds,
			...missingClientRecordIds,
			...expiredFederatedIds,
			...orphanDeletedIds,
		],
		async (chunk) => {
			revoked += await markExternalAgentMcpCredentialsReaped(db, {
				clientRecordIds: chunk,
				revokedAt: nowIso,
			});
		},
	);
	await paced(unresolvedClientRecordIds, (chunk) =>
		markExternalAgentMcpCredentialCleanupAttempted(db, {
			clientRecordIds: chunk,
			attemptedAt: nowIso,
		}),
	);

	const counts = {
		candidates: reapable.length,
		listed,
		listFailures,
		serverGoneMarkedDone,
		missingMarkedDone: missingClientRecordIds.length,
		deleted: deletedClientRecordIds.length,
		alreadyGone,
		deleteFailures,
		batchFailures,
		deferred,
		markedAttempted: unresolvedClientRecordIds.length,
		sweepListFailures,
		orphanSessionClients: orphans.length,
		orphansHeld,
		orphansDeleted: orphanDeletedIds.length,
		orphansUnresolved: orphanUnresolvedIds.length,
		managementCalls: calls,
		revoked,
	};
	console.log(log({ asOf: nowIso, ...counts }));
	return counts;
}
