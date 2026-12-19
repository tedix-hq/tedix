import {
	callCode,
	callCodeOnServer,
	hasCodeTool,
	jsonArg,
	type RuntimeCodeModeHost,
} from "./runtime-code-mode.js";
import { connectServer, type RuntimeSyncHost } from "./runtime-sync.js";

export interface RuntimeCredentialBoundHost {
	readonly sync: RuntimeSyncHost;
	readonly code: RuntimeCodeModeHost;
	ensureSynced(options?: { force?: boolean }): Promise<void>;
}

const REVIEW_CONNECT_TIMEOUT_MS = 25_000;

function reviewServerRank(serverId: string): number {
	return serverId.toLowerCase() === "tedix-unified"
		? 0
		: serverId.toLowerCase().endsWith("-unified")
			? 1
			: 2;
}

function isReviewServerId(serverId: string): boolean {
	const normalized = serverId.toLowerCase();
	return normalized === "tedix" || normalized.endsWith("-unified");
}

export function extractCredentialBoundCallables(value: unknown): string[] {
	const rows = Array.isArray(value)
		? value
		: value && typeof value === "object"
			? (() => {
					const record = value as Record<string, unknown>;
					for (const key of ["result", "results", "data"]) {
						const nested = record[key];
						if (nested !== undefined && nested !== value) {
							const extracted = extractCredentialBoundCallables(nested);
							if (extracted.length > 0) return extracted;
						}
					}
					return Object.keys(record)
						.filter((key) => /^(0|[1-9]\d*)$/.test(key))
						.sort((a, b) => Number(a) - Number(b))
						.map((key) => record[key]);
				})()
			: [];
	return rows.flatMap((row) => {
		if (typeof row === "string") return [row];
		if (!row || typeof row !== "object" || Array.isArray(row)) return [];
		const record = row as Record<string, unknown>;
		if (record.authorized === false) return [];
		const callable = record.callable;
		return typeof callable === "string" ? [callable] : [];
	});
}

export function credentialBoundDiscoveryCode(query: string): string {
	return `async () => (await discover.search(${jsonArg(query)}, { limit: 25, includeParameters: false })).filter((hit) => hit.authorized !== false && typeof hit.callable === "string").map((hit) => hit.callable).slice(0, 25)`;
}

export function credentialBoundReviewDiscoveryCode(): string {
	return 'async () => { const hits = await discover.search("review work evidence complete work item", { limit: 25, includeParameters: false }); return hits.filter((hit) => hit.authorized !== false && typeof hit.callable === "string").map((hit) => hit.callable).filter((callable) => callable.endsWith(".review_work_evidence") || callable.endsWith(".review_work_item_evidence") || callable.endsWith(".complete_work_item")).slice(0, 25); }';
}

export async function discoverCredentialBoundCallables(
	host: RuntimeCredentialBoundHost,
	query: string,
): Promise<string[]> {
	await host.ensureSynced({ force: true });
	const outcome = await callCode(
		host.code,
		credentialBoundDiscoveryCode(query),
	);
	return extractCredentialBoundCallables(outcome.result);
}

/**
 * Establish and inspect only the canonical Work gateway used by independent
 * evidence review. A review preflight must not be coupled to every unrelated
 * app assigned to the reviewer, nor perform several forced full syncs.
 */
export async function discoverCredentialBoundReviewCallables(
	host: RuntimeCredentialBoundHost,
): Promise<string[]> {
	const servers = await host.sync.options.platform.listServers();
	const reviewServers = servers
		.filter((server) => isReviewServerId(server.serverId))
		.sort(
			(left, right) =>
				reviewServerRank(left.serverId) - reviewServerRank(right.serverId),
		);
	let bestCallables: string[] = [];
	let lastError: unknown;
	for (const server of reviewServers) {
		try {
			host.sync.credentials.delete(server.url);
			await connectServer(host.sync, server, REVIEW_CONNECT_TIMEOUT_MS);
			const outcome = await callCodeOnServer(
				host.code,
				server.serverId,
				credentialBoundReviewDiscoveryCode(),
			);
			const callables = extractCredentialBoundCallables(outcome.result);
			if (callables.length > bestCallables.length) bestCallables = callables;
			if (
				callables.some(
					(callable) =>
						callable.endsWith(".review_work_evidence") ||
						callable.endsWith(".review_work_item_evidence"),
				) &&
				callables.some((callable) => callable.endsWith(".complete_work_item"))
			) {
				return callables;
			}
		} catch (error) {
			lastError = error;
			logReviewConnectFailed(host, "discover", server.serverId, error);
		}
	}
	if (bestCallables.length === 0) {
		if (lastError) throw lastError;
		return [];
	}
	return bestCallables;
}

export async function ensureCredentialBoundReviewServer(
	host: RuntimeCredentialBoundHost,
): Promise<string> {
	const connected = host.sync.manager
		.listConnections()
		.filter(
			(connection) =>
				isReviewServerId(connection.serverId) &&
				hasCodeTool(host.code.manager, connection.serverId),
		)
		.sort(
			(left, right) =>
				reviewServerRank(left.serverId) - reviewServerRank(right.serverId),
		);
	if (connected[0]) return connected[0].serverId;

	const servers = (await host.sync.options.platform.listServers())
		.filter((server) => isReviewServerId(server.serverId))
		.sort(
			(left, right) =>
				reviewServerRank(left.serverId) - reviewServerRank(right.serverId),
		);
	let lastError: unknown;
	for (const server of servers) {
		try {
			await connectServer(host.sync, server, REVIEW_CONNECT_TIMEOUT_MS);
			if (hasCodeTool(host.code.manager, server.serverId))
				return server.serverId;
		} catch (error) {
			lastError = error;
			logReviewConnectFailed(host, "ensure", server.serverId, error);
		}
	}
	if (lastError) throw lastError;
	throw new Error("No assigned credential-bound Work review gateway");
}

function logReviewConnectFailed(
	host: RuntimeCredentialBoundHost,
	phase: "discover" | "ensure",
	serverId: string,
	error: unknown,
): void {
	host.sync.logger.warn({
		event: "mcp_client.review_connect_failed",
		phase,
		serverId,
		errorName: error instanceof Error ? error.name : "UnknownError",
	});
}
