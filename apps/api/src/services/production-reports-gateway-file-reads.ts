import { searchDescopeMcpServerClients } from "@tedix/auth/aih-client";
import type { ProductionReportRow } from "@tedix/api-contract/schemas/production-reports";
import { listGatewayFileReadRows } from "@tedix/db/queries/gateway-file-reads-report";
import { getClientId } from "../lib/tedi-aih-client-lookup";
import {
	ProductionReportCursorError,
	type ProductionReportRun,
	type ProductionReportRunInput,
} from "./production-reports-types";
import { requireAihManagementEnv } from "./tedi-mcp-access-aih";

const BATCH = 5;
const FILE_READ = "mcp:apps.read";

async function digest(value: unknown): Promise<string> {
	const bytes = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(JSON.stringify(value)),
	);
	return [...new Uint8Array(bytes).slice(0, 6)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

function gatewayScopes(metadata: unknown) {
	const config = (metadata as { mcpConfig?: Record<string, unknown> } | null)
		?.mcpConfig;
	const toolScopes =
		config?.toolScopes &&
		typeof config.toolScopes === "object" &&
		!Array.isArray(config.toolScopes)
			? (config.toolScopes as Record<string, unknown>)
			: {};
	const holds = (list: unknown, scope: string) =>
		Array.isArray(list) && list.includes(scope);
	const values = Object.values(toolScopes);
	const { file_reads: fileReads, ...rest } = toolScopes;
	return {
		serverId:
			typeof config?.descopeResourceId === "string"
				? config.descopeResourceId
				: null,
		appsWrite: values.some((list) => holds(list, "mcp:apps.write")),
		appsRead: values.some((list) => holds(list, FILE_READ)),
		fileReads: holds(fileReads, FILE_READ),
		rest: Object.entries(rest).sort(([a], [b]) => a.localeCompare(b)),
	};
}

export async function runGatewayFileReads(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const env = requireAihManagementEnv(input.context.env);
	const start = input.cursor === undefined ? 0 : Number(input.cursor);
	if (!Number.isInteger(start) || start < 0)
		throw new ProductionReportCursorError("Unknown gateway_file_reads cursor.");
	const gateways = await listGatewayFileReadRows(input.context.db);
	// The one gateway a first, single-gateway change takes.
	const first = gateways.find((gateway) => {
		const scopes = gatewayScopes(gateway.metadata);
		return (
			scopes.appsWrite &&
			!scopes.fileReads &&
			!scopes.appsRead &&
			gateway.hasTedi
		);
	});

	const rows: ProductionReportRow[] = [];
	let failed = false;
	let next = start;
	while (next < gateways.length && Date.now() < input.deadline) {
		const batch = gateways.slice(next, next + BATCH);
		next += batch.length;
		rows.push(
			...(await Promise.all(
				batch.map(async (gateway): Promise<ProductionReportRow> => {
					const scopes = gatewayScopes(gateway.metadata);
					const row: ProductionReportRow = {
						gateway: gateway.slug,
						org: gateway.organizationId,
						appsWrite: scopes.appsWrite,
						fileReads: scopes.fileReads,
						appsRead: scopes.appsRead,
						otherToolScopes: await digest(scopes.rest),
						first: gateway === first,
					};
					if (!scopes.serverId) return { ...row, clients: null };
					try {
						const clients = (
							await searchDescopeMcpServerClients(env, {
								mcpServerId: scopes.serverId,
							})
						)
							.filter((client) => client.name?.startsWith("tedi:"))
							.map((client) => ({
								name: client.name ?? "",
								id: getClientId(client) ?? "",
								scopes: [...(client.scopes ?? [])].sort(),
							}))
							.sort((a, b) => a.id.localeCompare(b.id));
						const readers = clients.filter((client) =>
							client.scopes.includes(FILE_READ),
						);
						return {
							...row,
							clients: clients.length,
							readers: readers.length,
							reader: readers[0]?.name ?? null,
							clientIds: await digest(clients.map((client) => client.id)),
							otherClientScopes: await digest(
								clients.map((client) => [
									client.id,
									client.scopes.filter((scope) => scope !== FILE_READ),
								]),
							),
						};
					} catch {
						failed = true;
						return { ...row, clients: null };
					}
				}),
			)),
		);
	}
	const more = next < gateways.length;
	return {
		rows,
		complete: !more && !failed,
		nextCursor: more ? String(next) : null,
		store: "postgres",
	};
}
