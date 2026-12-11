import { errorText } from "./format";
import {
	readGatewayProjection,
	type GatewayProjectionClient,
} from "./gateway-projection";

export interface ConnectionsContext {
	client: GatewayProjectionClient;
	json: boolean;
	positionals: string[];
}

export function connectionsUsage(): string {
	return [
		"tedix connections — your connected apps and accounts",
		"",
		"  tedix connections list [--json]",
		"        Show each app, account, status, how many apps use it and when it was last used.",
		"        Lists what Tedix OS shows at /account/connections for the signed-in person.",
	].join("\n");
}

/** The row fields the list needs; the rest stays in the gateway sandbox. */
interface OverviewRow {
	provider: { appId: string; name: string; connectionType?: string };
	accountState: string;
	accountEmail?: string | null;
	instanceLabel?: string;
	connectionInstanceId?: string;
	connection: { status: string } | null;
	capabilities?: { verified?: boolean; state?: string }[];
	references?: {
		appId: string;
		upstreamHealth?: { lastSuccessAt?: string | null };
	}[];
	referencesComplete: boolean;
}

export interface ConnectionListEntry {
	app: string;
	appId: string;
	account: string;
	connectionInstanceId: string | null;
	status: string;
	usedByApps: number;
	usedByAppsComplete: boolean;
	lastUsedAt: string | null;
}

const PAGE = 100;

/** Same wording as the Tedix OS accounts list; null means not connected. */
function statusLabel(row: OverviewRow): string | null {
	const apiKey = row.provider.connectionType === "api_key";
	if (row.accountState === "unknown" || row.accountState === "restricted")
		return "Status not checked";
	if (row.accountState === "expired" || row.connection?.status === "expired")
		return apiKey ? "Key stopped working" : "Sign-in expired";
	if (row.connection?.status === "reconnect_needed") return "Sign-in required";
	if (row.connection?.status === "revoked") return "Access revoked";
	if (row.accountState === "present" && row.connection) {
		const limited = (row.capabilities ?? []).some(
			(capability) =>
				capability.verified &&
				(capability.state === "not_configured" ||
					capability.state === "needs_reauth"),
		);
		return limited ? "Connected · Limited access" : "Connected";
	}
	if (row.connectionInstanceId) return "Sign-in not finished";
	return null;
}

function friendlyName(name: string): string {
	if (/^Microsoft Graph Calendar(?: OAuth)?$/i.test(name))
		return "Outlook Calendar";
	if (/^Microsoft Graph Mail(?: OAuth)?$/i.test(name)) return "Outlook Mail";
	if (/^Google Gmail(?: OAuth)?$/i.test(name)) return "Gmail";
	return name.replace(/ OAuth$/i, "");
}

/** Accounts the person has; apps they could still connect are left out, as in OS. */
export function summarizeConnections(
	rows: readonly OverviewRow[],
): ConnectionListEntry[] {
	const entries: ConnectionListEntry[] = [];
	for (const row of rows) {
		const status = statusLabel(row);
		if (status === null) continue;
		const references = row.references ?? [];
		const times = references
			.map((reference) => reference.upstreamHealth?.lastSuccessAt)
			.filter((time): time is string => typeof time === "string")
			.sort();
		entries.push({
			app: friendlyName(row.provider.name),
			appId: row.provider.appId,
			account:
				row.accountEmail?.trim() ||
				row.instanceLabel?.trim() ||
				"Default account",
			connectionInstanceId: row.connectionInstanceId ?? null,
			status,
			usedByApps: new Set(references.map((reference) => reference.appId)).size,
			usedByAppsComplete: row.referencesComplete,
			lastUsedAt: times.at(-1) ?? null,
		});
	}
	const rank = (status: string) =>
		status === "Connected" ? 1 : status === "Status not checked" ? 2 : 0;
	return entries.sort(
		(a, b) =>
			rank(a.status) - rank(b.status) ||
			a.app.localeCompare(b.app) ||
			a.account.localeCompare(b.account),
	);
}

function renderConnections(entries: readonly ConnectionListEntry[]): string {
	if (!entries.length) return "No connected apps.";
	const headers = ["App", "Account", "Status", "Used by", "Last used"];
	const rows = entries.map((entry) => [
		entry.app,
		entry.account,
		entry.status,
		entry.usedByAppsComplete
			? `${entry.usedByApps} ${entry.usedByApps === 1 ? "app" : "apps"}`
			: entry.usedByApps
				? `${entry.usedByApps}+ apps`
				: "unknown",
		entry.lastUsedAt ?? "—",
	]);
	const widths = headers.map((header, i) =>
		Math.max(header.length, ...rows.map((row) => row[i]?.length ?? 0)),
	);
	return [headers, ...rows]
		.map((row) =>
			row
				.map((cell, i) => cell.padEnd(widths[i] ?? 0))
				.join("  ")
				.trimEnd(),
		)
		.join("\n");
}

const ROW_FIELDS = [
	"provider",
	"accountState",
	"accountEmail",
	"instanceLabel",
	"connectionInstanceId",
	"connection",
	"capabilities",
	"references",
	"referencesComplete",
] as const;

async function readPersonalRows(
	client: GatewayProjectionClient,
): Promise<OverviewRow[]> {
	const rows: OverviewRow[] = [];
	for (let offset = 0; ; offset += PAGE) {
		const page = (await readGatewayProjection(
			client,
			"connections.get_connections_overview",
			{ scope: "personal", q: "", status: "all", limit: PAGE, offset },
			ROW_FIELDS,
			"rows",
		)) as { rows?: OverviewRow[]; hasMore?: boolean } | null;
		if (!Array.isArray(page?.rows)) {
			throw new Error(
				"The gateway returned an unexpected connections overview",
			);
		}
		rows.push(...page.rows);
		if (!page.hasMore || !page.rows.length) return rows;
	}
}

export async function runConnectionsCommand(
	ctx: ConnectionsContext,
): Promise<number> {
	const [verb = "list", extra] = ctx.positionals;
	if (verb !== "list" || extra !== undefined) {
		console.error("Usage: tedix connections list [--json]");
		return 2;
	}
	try {
		const entries = summarizeConnections(await readPersonalRows(ctx.client));
		console.log(
			ctx.json
				? JSON.stringify({ connections: entries }, null, 2)
				: renderConnections(entries),
		);
		return 0;
	} catch (error) {
		console.error(errorText(error));
		return 1;
	}
}
