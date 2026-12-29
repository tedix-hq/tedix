import { LIMITED_ACCESS } from "@/components/account-list-model";
import type {
	EligibilityBadge,
	EligibilityResult,
} from "@tedix/api-contract/schemas/app-gating";
import type { App, AppListItem } from "@tedix/api-contract/schemas/app";
import type {
	UncheckedConnection,
	UserConnection,
} from "@tedix/api-contract/schemas/connections";
import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { mcpEndpointHost } from "./app-widget-preview";

export type ChipTone = "neutral" | "active" | "blocked" | "done" | "warn";

export type AppServiceCheck = {
	status: "checking" | "passed" | "failed" | "error";
	checkedAt?: string;
	toolCount: number | null;
	detail: string;
};

export function completedServiceCheck(result: {
	allPassed: boolean;
	passCount: number;
	failCount: number;
	toolCount: number | null;
}): AppServiceCheck {
	return {
		status: result.allPassed ? "passed" : "failed",
		checkedAt: new Date().toISOString(),
		toolCount: result.toolCount,
		detail: result.allPassed
			? `${result.passCount} protocol checks passed.`
			: `${result.failCount} of ${result.passCount + result.failCount} protocol checks failed.`,
	};
}

export function visibilityLabel(visibility: AppListItem["visibility"]): string {
	return visibility ?? "unknown";
}

export const BADGE_LABELS: Record<EligibilityBadge, string> = {
	ready: "requirements met",
	setup_needed: "setup needed",
	plan_upgrade: "plan upgrade",
};

export function badgeTone(badge: EligibilityBadge): ChipTone {
	return badge === "ready" ? "done" : "warn";
}

export function appMcpHost(app: AppListItem): string {
	return mcpEndpointHost(app);
}

export function visibleInstalledApps(
	apps: readonly AppListItem[],
	gatewayId?: string,
): AppListItem[] {
	const openApiSources = new Set(apps.map((app) => app.openApiToolSourceAppId));
	return apps.filter(
		(app) => app.id !== gatewayId && !openApiSources.has(app.id),
	);
}

export function filterInstalledApps(
	apps: readonly AppListItem[],
	query: string,
): AppListItem[] {
	const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
	if (terms.length === 0) return [...apps];
	return apps.filter((app) => {
		const text = [
			app.name,
			app.slug,
			app.domain,
			app.description,
			appMcpHost(app),
		]
			.filter(Boolean)
			.join(" ")
			.toLocaleLowerCase();
		return terms.every((term) => text.includes(term));
	});
}

/**
 * Tool counts from the batch eligibility read (one call for every installed
 * app) — availableTools plus gated unavailableTools is the honest total. An
 * empty inventory is unknown, never a verified zero.
 */
export function toolCountLabel(result: EligibilityResult): string {
	const available = result.availableTools.length;
	const gated = result.unavailableTools.length;
	const total = available + gated;
	if (total === 0) return "tools not listed yet";
	const listed = `${total} ${total === 1 ? "tool" : "tools"} listed`;
	return gated > 0 ? `${listed} · ${gated} gated` : listed;
}

export function connectionTone(status: UserConnection["status"]): ChipTone {
	switch (status) {
		case "connected":
			return "done";
		case "expired":
		case "reconnect_needed":
			return "warn";
		case "revoked":
			return "blocked";
	}
}

/** A failed check says nothing about the account, so never call it "not connected". */
export function uncheckedConnectionsMessage(
	unchecked: readonly UncheckedConnection[],
): string {
	const names = [...new Set(unchecked.map((item) => item.providerName))];
	return `Could not check ${names.join(", ")}. ${names.length === 1 ? "It" : "They"} may still be connected. Reload to try again.`;
}

export function grantedScopesLabel(connection: UserConnection): string {
	const count = connection.scopes.length;
	return `${count} granted ${count === 1 ? "scope" : "scopes"}`;
}

export const CONNECTIONS_UNAVAILABLE_MESSAGE =
	"Can’t show app permissions right now. Existing permissions still apply.";

export type AppStatus = { label: string; tone: ChipTone };

/**
 * Recorded as not connected, found missing or expired by the last check, or no
 * longer accepted by the provider.
 */
function needsAccountSetup(row: ConnectionInventoryRow): boolean {
	return (
		row.recordedState !== undefined ||
		row.refusedAt !== undefined ||
		row.hasStoredGrant === false
	);
}

type AppUsingAccounts = { id: string; slug?: string } & Partial<
	Pick<App, "metadata">
>;

/**
 * The kinds of account the app uses through this reference, its own or that of
 * an app it includes. Undefined when the reference belongs to another app,
 * empty when the kind is not known.
 */
export function accountScopesUsed(
	reference: ConnectionInventoryRow["references"][number],
	app: AppUsingAccounts,
): NonNullable<typeof reference.accountScopes> | undefined {
	if (reference.appId === app.id || reference.appSlug === app.slug)
		return reference.accountScopes ?? [];
	const slug = reference.appSlug.trim().toLowerCase();
	const included = app.metadata?.mcpConfig?.aggregateApps?.find(
		(entry) => entry.slug.trim().toLowerCase() === slug,
	);
	if (!included) return undefined;
	// What the including app chose replaces the included app's own setting.
	return included.connectionScope
		? [included.connectionScope]
		: (reference.accountScopes ?? []);
}

/**
 * The accounts behind each sign-in an app needs, one list per provider,
 * reference and kind of account. Any account in a list is enough for it.
 */
export function accountsPerNeed(
	rows: readonly ConnectionInventoryRow[],
	app: AppUsingAccounts,
): ConnectionInventoryRow[][] {
	const needs = new Map<string, ConnectionInventoryRow[]>();
	for (const row of rows)
		for (const reference of row.references) {
			const scopes = accountScopesUsed(reference, app);
			if (!scopes) continue;
			const either = !scopes.length || row.provider.supportedScopes.length < 2;
			for (const scope of either ? (["hybrid"] as const) : scopes) {
				if (scope !== "hybrid" && scope !== row.scope) continue;
				const key = JSON.stringify([
					row.provider.appId,
					reference.appId,
					scope,
				]);
				const accounts = needs.get(key) ?? [];
				if (!accounts.includes(row)) needs.set(key, [...accounts, row]);
			}
		}
	return [...needs.values()];
}

/**
 * The accounts an app depends on. A shared account says nothing about an app
 * that uses each person's own one, or the other way round, and an app that
 * accepts either needs only one of them.
 */
export function accountsAppUses(
	rows: readonly ConnectionInventoryRow[],
	app: AppUsingAccounts,
): ConnectionInventoryRow[] {
	const byProvider = Map.groupBy(rows, (row) => row.provider.appId);
	return [...byProvider.values()].flatMap((accounts) => {
		const scopes = new Set(
			accounts.flatMap((row) =>
				row.references.flatMap(
					(reference) => accountScopesUsed(reference, app) ?? [],
				),
			),
		);
		// With one kind of account to offer, that is the one to connect.
		if (!scopes.size || accounts[0]!.provider.supportedScopes.length < 2)
			return accounts;
		const usable = accounts.filter((row) => !needsAccountSetup(row));
		const either = scopes.has("hybrid")
			? usable.length
				? usable
				: accounts
			: [];
		return accounts.filter(
			(row) => scopes.has(row.scope) || either.includes(row),
		);
	});
}

/**
 * An app's account as Tedix last recorded it. An account that nothing is
 * recorded about is neither connected nor in need of setup.
 */
export function appConnectionStatus(
	rows: readonly ConnectionInventoryRow[],
	complete: boolean,
	loading = false,
): AppStatus {
	if (rows.some(needsAccountSetup))
		return { label: "Needs setup", tone: "warn" };
	if (rows.some((row) => row.hasStoredGrant))
		return limitedAccount(rows)
			? { label: LIMITED_ACCESS, tone: "warn" }
			: { label: "Connected", tone: "done" };
	return {
		label: rows.length
			? "Not checked"
			: complete
				? "No account setup listed"
				: loading
					? "Loading accounts…"
					: "Status unavailable",
		tone: "neutral",
	};
}

export function appGatewayStatus(
	state?: "gateway" | "enabled" | "disabled" | "unavailable",
): AppStatus {
	switch (state) {
		case "gateway":
			return { label: "Unified gateway", tone: "active" };
		case "enabled":
			return { label: "Included", tone: "done" };
		case "disabled":
			return { label: "Not included", tone: "neutral" };
		case "unavailable":
			return { label: "No gateway", tone: "neutral" };
		default:
			return { label: "Unavailable", tone: "neutral" };
	}
}

export function appServiceStatus(check?: AppServiceCheck): AppStatus {
	switch (check?.status) {
		case "checking":
			return { label: "Checking", tone: "active" };
		case "passed":
			return { label: "Passed", tone: "done" };
		case "failed":
			return { label: "Issue found", tone: "warn" };
		case "error":
			return { label: "Check unavailable", tone: "neutral" };
		default:
			return { label: "Not checked", tone: "neutral" };
	}
}

/** The account to connect for an app: the person's own one before a shared one. */
export function accountToConnect(rows: readonly ConnectionInventoryRow[]) {
	const missing = rows.filter(needsAccountSetup);
	return missing.find((row) => row.scope === "user") ?? missing[0];
}

/** The account to reconnect when every connected one lacks a permission. */
function limitedAccount(rows: readonly ConnectionInventoryRow[]) {
	const connected = rows.filter((row) => row.hasStoredGrant);
	return connected.every((row) => row.limitedAccess) ? connected[0] : undefined;
}

/** Opens the review step of that account's sign-in. */
export function appConnectHref(row: ConnectionInventoryRow) {
	const search = new URLSearchParams({ connect: row.provider.appId });
	if (row.connectionInstanceId)
		search.set("connectionInstanceId", row.connectionInstanceId);
	return `/${row.scope === "user" ? "account" : "admin"}/connections?${search}`;
}

/** An app someone turned off is not waiting for setup, whatever its accounts say. */
export function appNeedsSetup(
	app: Pick<AppListItem, "visibility">,
	rows: readonly ConnectionInventoryRow[],
): boolean {
	return app.visibility !== "disabled" && accountToConnect(rows) != null;
}

export function appRecovery(
	app: Pick<AppListItem, "id" | "visibility">,
	rows: readonly ConnectionInventoryRow[],
) {
	if (app.visibility === "disabled")
		return {
			label: "App settings",
			href: `/apps/${app.id}/settings`,
			message:
				"This app is turned off. An administrator can set Visibility to Private and save changes.",
		};
	const row = accountToConnect(rows);
	const limited = row ? undefined : limitedAccount(rows);
	if (limited)
		return {
			href: appConnectHref(limited),
			label: "Reconnect",
			message: LIMITED_ACCESS,
		};
	if (!row) return null;
	const href = appConnectHref(row);
	const isApiKey = row.provider.connectionType === "api_key";
	if (row.refusedAt)
		return {
			href,
			label: isApiKey ? "Replace API key" : "Reconnect",
			message: `The provider no longer accepts the connected ${isApiKey ? "API key" : "account"}.`,
		};
	if (isApiKey)
		return {
			href,
			label: "Add API key",
			message:
				row.recordedState === "expired"
					? "The last check found an expired API key."
					: "No API key is connected.",
		};
	if (row.recordedState === "expired")
		return {
			href,
			label: "Reconnect",
			message: "The last check found an expired sign-in.",
		};
	return {
		href,
		label: "Connect",
		message: "Connect an account to finish setup.",
	};
}

export const APP_FILTERS = [
	{ value: "all", label: "All" },
	{ value: "setup", label: "Needs setup" },
	{ value: "connected", label: "Connected" },
] as const;
export type AppFilter = (typeof APP_FILTERS)[number]["value"];

export const APPS_VISIBLE_PAGE_SIZE = 15;
export const CONNECTIONS_LIMIT = 20;
