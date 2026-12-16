import type { McpPaymentPolicyMode } from "@tedix/api-contract/schemas/mcp-payments";
import { formatNumber } from "@/lib/format";
import { formatDateTime as formatOsDateTime } from "@/lib/time";

export const policyModeLabels: Record<McpPaymentPolicyMode, string> = {
	enforce: "Blocks payments over the limit",
	warn: "Warns only",
};

const budgetScopeLabels: Record<string, string> = {
	organization: "Organization budget",
	tedi: "Tedi budget",
	user: "Person budget",
	app: "App budget",
	tool: "Tool budget",
};

export function budgetCheckDescription(scope: string, mode: string) {
	const scopeLabel = budgetScopeLabels[scope] ?? "Budget";
	const modeLabel =
		mode === "enforce" || mode === "warn" ? policyModeLabels[mode] : null;
	return modeLabel ? `${scopeLabel} · ${modeLabel}` : scopeLabel;
}

export function asText(value: unknown): string {
	return typeof value === "string" ? value : "";
}

export function formatMoney(amount: number | string, currency: string | null) {
	const numeric = typeof amount === "number" ? amount : Number(amount);
	const unit = currency ?? "USDC";
	if (!Number.isFinite(numeric)) return "—";
	return `${formatNumber(numeric, {
		minimumFractionDigits: numeric < 1 ? 2 : 0,
		maximumFractionDigits: 6,
	})} ${unit}`;
}

export function formatDateTime(value: string) {
	return formatOsDateTime(new Date(value.replace(" ", "T")), {
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

export function formatDuration(seconds: number) {
	if (seconds % 86_400 === 0) return `${seconds / 86_400}d`;
	if (seconds % 3600 === 0) return `${seconds / 3600}h`;
	return `${Math.round(seconds / 60)}m`;
}

export function shortId(value: string) {
	return `${value.slice(0, 8)}...`;
}
