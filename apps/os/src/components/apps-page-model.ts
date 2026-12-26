import type {
	EligibilityBadge,
	EligibilityResult,
} from "@tedix/api-contract/schemas/app-gating";
import type { AppListItem } from "@tedix/api-contract/schemas/app";
import type {
	UncheckedConnection,
	UserConnection,
} from "@tedix/api-contract/schemas/connections";
import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { resolveOsPlatformDomain } from "@/shared/os-tenant";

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
	const hostname =
		typeof window === "undefined" ? "" : window.location.hostname;
	return (
		app.customMcpDomain ??
		`${app.slug}.mcp.${resolveOsPlatformDomain(hostname)}`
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
	if (total === 0) return "tool count unavailable";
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

export function connectionFailureMessage(localEvaluation: boolean): string {
	return localEvaluation
		? "Production OAuth connections and grants are intentionally absent from this isolated local environment."
		: "Connection grants are unavailable right now. Apps still follow their grants; this view simply cannot display them.";
}

export type AppStatus = { label: string; tone: ChipTone };

export function needsAccountSetup(row: ConnectionInventoryRow): boolean {
	return (
		["missing", "expired"].includes(row.accountState) ||
		row.connection?.status === "expired" ||
		row.connection?.status === "reconnect_needed" ||
		row.connection?.status === "revoked"
	);
}

export function appConnectionStatus(
	rows: readonly ConnectionInventoryRow[],
	complete: boolean,
	loading = false,
): AppStatus {
	if (rows.some(needsAccountSetup))
		return { label: "Needs setup", tone: "warn" };
	if (
		rows.some(
			(row) =>
				row.accountState === "present" &&
				row.connection?.status === "connected",
		)
	)
		return { label: "Connected", tone: "done" };
	return {
		label: rows.length
			? "Account not confirmed"
			: complete
				? "No account linked"
				: loading
					? "Checking accounts…"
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

/** Opens the review step of that account's sign-in. */
export function appConnectHref(row: ConnectionInventoryRow) {
	const search = new URLSearchParams({ connect: row.provider.appId });
	if (row.connectionInstanceId)
		search.set("connectionInstanceId", row.connectionInstanceId);
	return `/${row.scope === "user" ? "account" : "admin"}/connections?${search}`;
}

export const APP_FILTERS = [
	{ value: "all", label: "All" },
	{ value: "setup", label: "Needs setup" },
	{ value: "connected", label: "Connected" },
] as const;
export type AppFilter = (typeof APP_FILTERS)[number]["value"];

export const APPS_VISIBLE_PAGE_SIZE = 15;
export const CONNECTIONS_LIMIT = 20;
