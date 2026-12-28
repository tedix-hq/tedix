import { trimmedString } from "@tedix/worker-kit/text";
import { createCodeModeUiView } from "./codemode-ui-layout-inference";
import {
	recordArrayFrom,
	selectTableColumns,
	statusTone,
} from "./codemode-ui-records";
import type { ServerContext } from "./server-context";
import { asRecord } from "@tedix/api-contract/utils/is-record";

interface UiHealthSweepInput {
	appName?: string;
	appSlug?: string;
	checks: Record<string, unknown>[];
	summary?: string;
	title?: string;
}

type HealthSweepStatus =
	| "blocked"
	| "error"
	| "missing"
	| "ok"
	| "unknown"
	| "warning";

interface NormalizedHealthSweepCheck extends Record<string, unknown> {
	label: string;
	namespace: string;
	status: HealthSweepStatus;
	tone: string;
}

export function normalizeUiHealthSweepInput(
	input: unknown,
): UiHealthSweepInput {
	const record = asRecord(input);
	if (!record)
		throw new Error("ui.create_health_sweep expects an object input.");
	if (Array.isArray(record.checks) && record.checks.length > 500) {
		throw new Error("ui.create_health_sweep accepts at most 500 check rows.");
	}
	const checks = recordArrayFrom(record.checks);
	if (!checks || checks.length === 0) {
		throw new Error("ui.create_health_sweep requires at least one check row.");
	}
	return {
		appName: trimmedString(record.appName),
		appSlug: trimmedString(record.appSlug),
		checks,
		summary: trimmedString(record.summary),
		title: trimmedString(record.title),
	};
}

export function createCodeModeHealthSweep(
	serverCtx: ServerContext,
	input: UiHealthSweepInput,
): Record<string, unknown> {
	const checks = input.checks.map(normalizeHealthSweepCheck);
	const counts = checks.reduce<Record<HealthSweepStatus, number>>(
		(acc, check) => {
			acc[check.status] = (acc[check.status] ?? 0) + 1;
			return acc;
		},
		{ blocked: 0, error: 0, missing: 0, ok: 0, unknown: 0, warning: 0 },
	);
	const attention = checks.length - counts.ok;
	const summary =
		input.summary ??
		`${checks.length} checks: ${counts.ok} OK, ${attention} need attention.`;
	const stats = [
		{ label: "Total", value: checks.length, format: "number" },
		{ label: "OK", value: counts.ok, format: "number", tone: "success" },
		{
			label: "Attention",
			value: attention,
			format: "number",
			tone: attention > 0 ? "warning" : "success",
		},
		{
			label: "Errors",
			value: counts.error + counts.blocked + counts.missing,
			format: "number",
			tone:
				counts.error + counts.blocked + counts.missing > 0
					? "danger"
					: "default",
		},
	];

	return createCodeModeUiView(serverCtx, {
		appName: input.appName ?? "Tedix Unified",
		appSlug: input.appSlug ?? "tedix-unified",
		data: {
			checks,
			stats,
			_view: { tableStats: stats },
		},
		layoutId: "mcp-health-sweep",
		layoutSpec: buildHealthSweepLayoutSpec(
			input.title ?? "MCP health sweep",
			summary,
			checks,
		),
		summary,
		title: input.title ?? "MCP health sweep",
	});
}

function normalizeHealthSweepCheck(
	check: Record<string, unknown>,
): NormalizedHealthSweepCheck {
	const namespace =
		trimmedString(check.namespace) ??
		trimmedString(check.provider) ??
		trimmedString(check.app) ??
		"unknown";
	const tool = trimmedString(check.tool) ?? trimmedString(check.name);
	const status = normalizeHealthStatus(check.status);
	const latencyMs =
		typeof check.latencyMs === "number" && Number.isFinite(check.latencyMs)
			? Math.max(0, Math.trunc(check.latencyMs))
			: undefined;
	return {
		namespace,
		...(tool ? { tool } : {}),
		label:
			trimmedString(check.label) ?? (tool ? `${namespace}.${tool}` : namespace),
		status,
		...(trimmedString(check.summary)
			? { summary: trimmedString(check.summary) }
			: {}),
		...(trimmedString(check.error)
			? { error: trimmedString(check.error) }
			: {}),
		...(latencyMs !== undefined ? { latencyMs } : {}),
		tone: statusTone(status),
	};
}

function normalizeHealthStatus(value: unknown): HealthSweepStatus {
	const raw =
		typeof value === "string" && value.trim()
			? value.trim().toLowerCase()
			: "unknown";
	if (/^(ok|pass|passed|success|healthy|available|working)$/.test(raw))
		return "ok";
	if (/^(warn|warning|degraded|partial|slow|limited)$/.test(raw))
		return "warning";
	if (/^(blocked|auth|unauthenticated|unauthorized|forbidden)$/.test(raw))
		return "blocked";
	if (/^(missing|not_found|not-found|unavailable|absent)$/.test(raw))
		return "missing";
	if (/^(error|failed|failure|broken|invalid|timeout)$/.test(raw))
		return "error";
	return "unknown";
}

function buildHealthSweepLayoutSpec(
	title: string,
	summary: string,
	checks: Record<string, unknown>[],
): Record<string, unknown> {
	return {
		root: "shell",
		elements: {
			shell: {
				type: "Stack",
				props: { gap: 3 },
				children: ["title", "summary", "stats", "checks"],
			},
			title: {
				type: "Text",
				props: { text: title, variant: "default" },
				children: [],
			},
			summary: {
				type: "Text",
				props: { text: summary, variant: "muted" },
				children: [],
			},
			stats: {
				type: "StatGrid",
				props: {
					stats: { $state: "/stats" },
					columns: { mobile: 2, tablet: 4, desktop: 4 },
					variant: "minimal",
					density: "compact",
				},
				children: [],
			},
			checks: {
				type: "DataTable",
				props: {
					columns: selectTableColumns(checks),
					data: { $state: "/checks" },
					pageSize: 12,
					striped: true,
					compact: true,
				},
				children: [],
			},
		},
	};
}
