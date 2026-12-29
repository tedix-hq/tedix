import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import type { ConnectionProvider } from "@tedix/api-contract/schemas/connections";
import { missingCapabilities } from "@tedix/api-contract/utils/connection-capabilities";
import { missingGoogleConsentLines } from "@/shared/google-consent-wording";

export type Reference = ConnectionInventoryRow["references"][number];
export type AccountOwner = "organization" | "personal";

/** Signed in and working, without a permission Tedix asked for. */
export const LIMITED_ACCESS = "Connected · Limited access";

export type ServiceHealth = {
	status: "checking" | "healthy" | "unhealthy" | "error";
	detail: string;
	appSlug: string;
	toolCount: number | null;
	checkedAt?: string;
};

export type AccountStatus =
	| { kind: "connected"; label: string }
	| { kind: "unchecked"; label: string; reason: string }
	| {
			kind: "attention";
			label: string;
			action: "connect" | "reconnect";
	  }
	| { kind: "available"; label: string; action: "connect" };

/** Presentation names only: providers remain separate authorization boundaries. */
export function friendlyProviderName(
	provider: Pick<ConnectionProvider, "appId" | "name">,
): string {
	if (/^Microsoft Graph Calendar(?: OAuth)?$/i.test(provider.name))
		return "Outlook Calendar";
	if (/^Microsoft Graph Mail(?: OAuth)?$/i.test(provider.name))
		return "Outlook Mail";
	if (/^Google Gmail(?: OAuth)?$/i.test(provider.name)) return "Gmail";
	return provider.name.replace(/ OAuth$/i, "");
}

/** A readable fallback when the API sent no app name: never the raw slug. */
export function humanizeAppSlug(slug: string): string {
	const words = slug
		.replace(/-[0-9a-f]{8,}$/i, "")
		.replace(/-tedix$/i, "")
		.split(/[-_]+/)
		.filter(Boolean);
	const text = words.join(" ");
	return text ? text[0]!.toUpperCase() + text.slice(1) : slug;
}

/** Distinct apps by id, with human names. */
export function appNames(references: readonly Reference[]): string[] {
	const byId = new Map<string, string>();
	for (const reference of references)
		if (!byId.has(reference.appId))
			byId.set(
				reference.appId,
				reference.appName?.trim() || humanizeAppSlug(reference.appSlug),
			);
	return [...new Set(byId.values())].sort((a, b) => a.localeCompare(b));
}

export function missingPermissions(row: ConnectionInventoryRow) {
	return missingCapabilities(row.capabilities);
}

function isGoogleProvider(provider: ConnectionProvider): boolean {
	return /google|gmail/i.test(`${provider.appId} ${provider.name}`);
}

/** Google's own consent-screen lines for what is missing; empty elsewhere. */
export function consentLines(
	row: ConnectionInventoryRow,
	missing: readonly ConnectionInventoryRow["capabilities"][number][],
): string[] {
	if (!isGoogleProvider(row.provider)) return [];
	return missingGoogleConsentLines(
		missing.flatMap((capability) => capability.requiredScopes),
		row.connection?.scopes ?? [],
	);
}

/** A failed status check proves neither a fault nor an absent account. */
export function accountStatus(
	row: ConnectionInventoryRow,
	checking = false,
): AccountStatus {
	const attention = (
		label: string,
		action: "connect" | "reconnect" = "reconnect",
	): AccountStatus => ({
		kind: "attention",
		label,
		action,
	});
	const unchecked = (reason: string): AccountStatus => ({
		kind: "unchecked",
		label: "Status not checked",
		reason,
	});
	const isApiKey = row.provider.connectionType === "api_key";
	// The provider's own answer to a call; a check only reads what is stored.
	if (row.refusedAt)
		return attention(
			isApiKey ? "Provider refused the key" : "Provider refused the sign-in",
		);
	if (row.accountState === "unknown")
		return checking
			? {
					kind: "unchecked",
					label: "Checking…",
					reason: "Checking this account now",
				}
			: unchecked("Couldn't check this account");
	if (row.accountState === "restricted")
		return unchecked("Provider didn't allow a status check");
	if (row.accountState === "expired" || row.connection?.status === "expired")
		return attention(isApiKey ? "Key stopped working" : "Sign-in expired");
	if (row.connection?.status === "reconnect_needed")
		return attention("Sign-in required");
	if (row.connection?.status === "revoked") return attention("Access revoked");
	if (row.accountState === "present" && row.connection) {
		if (isApiKey && !row.accountEmail)
			return {
				kind: "unchecked",
				label: "Key saved",
				reason:
					"The API key is saved. The provider hasn't confirmed that it works.",
			};
		if (missingPermissions(row).length) return attention(LIMITED_ACCESS);
		return { kind: "connected", label: "Connected" };
	}
	// A named slot whose sign-in was never finished is an account the person
	// started; it belongs with the accounts, not with the catalog.
	if (row.connectionInstanceId)
		return attention("Sign-in not finished", "connect");
	return { kind: "available", label: "Not connected", action: "connect" };
}

export type AccountGroup = {
	provider: ConnectionProvider;
	accounts: ConnectionInventoryRow[];
	status: AccountStatus;
};

/** The provider account address when known, else the slot name. */
export function accountLabel(row: ConnectionInventoryRow): string {
	return (
		row.accountEmail?.trim() || row.instanceLabel?.trim() || "Default account"
	);
}

/** The slot name, when the address is shown and the name says something else. */
export function accountName(row: ConnectionInventoryRow): string | null {
	const name = row.instanceLabel?.trim();
	const email = row.accountEmail?.trim();
	return name && email && name.toLowerCase() !== email.toLowerCase()
		? name
		: null;
}

/** Group by provider: attention, connected, unchecked; unconnected apps last. */
export function groupAccounts(
	rows: readonly ConnectionInventoryRow[],
): AccountGroup[] {
	const byProvider = new Map<string, ConnectionInventoryRow[]>();
	for (const row of rows) {
		const list = byProvider.get(row.provider.appId) ?? [];
		list.push(row);
		byProvider.set(row.provider.appId, list);
	}
	const rank = {
		attention: 0,
		connected: 1,
		unchecked: 2,
		available: 3,
	} as const;
	return [...byProvider.values()]
		.map((list) => {
			const used = list.filter(
				(row) => accountStatus(row).kind !== "available",
			);
			const accounts = used.length ? used : list.slice(0, 1);
			const statuses = accounts.map((row) => accountStatus(row));
			const status = statuses.reduce((first, next) =>
				rank[next.kind] < rank[first.kind] ? next : first,
			);
			const count = statuses.filter((item) => item.kind === status.kind).length;
			const label =
				accounts.length > 1 && status.kind === "attention"
					? `${count} ${count === 1 ? "needs" : "need"} attention`
					: status.kind === "connected" && count < accounts.length
						? `${count} connected`
						: status.label;
			return {
				provider: list[0]!.provider,
				accounts,
				status: { ...status, label },
			};
		})
		.sort(
			(a, b) =>
				rank[a.status.kind] - rank[b.status.kind] ||
				friendlyProviderName(a.provider).localeCompare(
					friendlyProviderName(b.provider),
				),
		);
}
