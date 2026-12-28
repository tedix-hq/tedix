import type { ConnectionCapability } from "@tedix/api-contract/schemas/connections";
import { missingCapabilities } from "@tedix/api-contract/utils/connection-capabilities";
import { usageTable } from "./usage";

/** The row fields the list needs; the rest stays in the gateway sandbox. */
export interface OverviewRow {
	provider: { appId: string; name: string; connectionType?: string };
	accountState: string;
	accountEmail?: string | null;
	instanceLabel?: string;
	connectionInstanceId?: string;
	connection: { status: string } | null;
	capabilities?: ConnectionCapability[];
	references?: {
		appId: string;
		upstreamHealth?: { lastSuccessAt?: string | null };
	}[];
	referencesComplete: boolean;
}

interface ConnectionListEntry {
	app: string;
	appId: string;
	account: string;
	connectionInstanceId: string | null;
	status: string;
	usedByApps: number;
	usedByAppsComplete: boolean;
	lastUsedAt: string | null;
}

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
		return missingCapabilities(row.capabilities).length
			? "Connected · Limited access"
			: "Connected";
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

export function renderConnections(
	entries: readonly ConnectionListEntry[],
): string {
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
	return usageTable(headers, rows);
}
