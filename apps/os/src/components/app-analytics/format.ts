import { formatCount } from "@/lib/format";
import { formatDateTime, relativeTime } from "@/lib/time";
/**
 * Pure formatting helpers shared by the app analytics sections.
 */

import type { AppActivityFreshnessSchema } from "@tedix/api-contract/schemas/app-analytics-schemas";
import type { IdentityCoverage } from "@tedix/api-contract/schemas/execution-drilldown-schemas";
import type { z } from "zod";

type AppActivityFreshness = z.infer<typeof AppActivityFreshnessSchema>;

export function prettyJson(body: string): string {
	if (!body) return "—";
	try {
		return JSON.stringify(JSON.parse(body), null, 2);
	} catch {
		return body;
	}
}

export function formatTimestamp(ts: string, now: number = Date.now()): string {
	const d = new Date(ts);
	if (Number.isNaN(d.getTime())) return ts;
	return relativeTime(d.toISOString(), new Date(now));
}

export function formatAuditAction(action: string): string {
	if (action === "mcp.code.execute") return "code execution";
	if (action === "mcp.tool.execute") return "tool call";
	if (action === "mcp.tool.error") return "tool error";
	return action.replaceAll(".", " ");
}

export function formatActivityDay(ts: string): string {
	return formatDateTime(ts, { dateStyle: "medium" });
}

export function formatEventVolumeDate(date: Date | number): string {
	return formatDateTime(date, {
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	});
}

/** AE returns "YYYY-MM-DD HH:MM:SS" (space separator, no Z) — normalize to UTC. */
export function formatBucketLabel(bucket: string): string {
	const normalized = bucket
		.replace(" ", "T")
		.replace(/(\d{2}:\d{2}:\d{2})$/, "$1Z");
	const d = new Date(normalized);
	if (Number.isNaN(d.getTime())) return bucket;
	return formatEventVolumeDate(d);
}

const CALLER_TYPE_LABELS: Record<string, string> = {
	anonymous: "Anonymous",
	apiKey: "API key",
	m2m: "M2M",
	oauth: "OAuth",
	service: "Service",
	tedi: "Tedi",
	user: "User",
};

export const UUID_LIKE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function getCallerTypeDisplay(callerTypes: string[]): {
	visible: Array<{ value: string; label: string }>;
} {
	const visible = new Map<string, string>();

	for (const callerType of callerTypes) {
		const label = CALLER_TYPE_LABELS[callerType];
		if (label) {
			visible.set(callerType, label);
		}
	}

	return {
		visible: Array.from(visible, ([value, label]) => ({ value, label })),
	};
}

export function formatCurrentWindow(
	window: AppActivityFreshness["currentWindow"],
): string {
	if (window.totalEvents === 0) return "no events yet";
	const parts = [
		`${formatCount(window.codeExecutions)} code`,
		`${formatCount(window.toolExecutions)} tools`,
	];
	if (window.toolErrors > 0) {
		parts.push(`${formatCount(window.toolErrors)} errors`);
	}
	return parts.join(" · ");
}

// =============================================================================

export function coverageLabel(coverage: IdentityCoverage): string | null {
	if (coverage.warnings.length === 0) return null;
	const warningDetails = coverageWarningDetails(coverage);
	return warningDetails.map((warning) => warning.label).join(", ");
}

function coverageWarningDetails(coverage: IdentityCoverage) {
	if (coverage.warningDetails.length > 0) return coverage.warningDetails;
	const fallbackLabels: Record<string, string> = {
		actor_unresolved: "actor unresolved",
		subject_missing: "no human subject",
		subject_unresolved: "subject unresolved",
		agent_unresolved: "agent unresolved",
		app_unresolved: "app unresolved",
		tool_unresolved: "tool unresolved",
	};
	return coverage.warnings.map((warning) => ({
		code: warning,
		label: fallbackLabels[warning] ?? warning,
		severity: "warning" as const,
		message: warning,
		recommendedAction: null,
	}));
}

export function coverageTitle(coverage: IdentityCoverage): string {
	return coverageWarningDetails(coverage)
		.map((warning) =>
			[
				warning.label,
				warning.message,
				warning.recommendedAction
					? `Action: ${warning.recommendedAction}`
					: null,
			]
				.filter(Boolean)
				.join("\n"),
		)
		.join("\n\n");
}

export function formatActivityTime(iso: string): string {
	const d = new Date(iso);
	return Number.isNaN(d.getTime())
		? iso
		: formatDateTime(d, {
				month: "short",
				day: "numeric",
				hour: "2-digit",
				minute: "2-digit",
			});
}
