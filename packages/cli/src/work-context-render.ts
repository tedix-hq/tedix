import {
	WorkAttemptCheckoutRepositorySchema,
	WorkAttemptCliRouteSchema,
} from "@tedix/api-contract/schemas/work-cli-projections";
import { ListWorkItemRelationsResultSchema } from "@tedix/api-contract/schemas/work-item-graph";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { cyan, dim } from "./format-colors";
import { type ColorMode, stripControlChars } from "./terminal";
import {
	dispositionPaint,
	principalLabel,
	shortId,
	timestampCell,
	truncate,
} from "./work-format";

export function renderContextBrief(
	value: Record<string, unknown>,
	color: ColorMode,
): void {
	const item = isRecord(value.workItem) ? value.workItem : {};
	const comments = Array.isArray(value.comments)
		? value.comments.filter(isRecord)
		: [];
	const projections = Array.isArray(value.projections)
		? value.projections.filter(isRecord)
		: [];

	console.log(
		`${cyan(String(item.title ?? "(untitled)"), color)}  ${dim(shortId(item.id), color)}`,
	);
	console.log(
		`  ${String(item.workKind ?? "—")} · ${dispositionPaint(String(item.disposition ?? "—"), color)} · ${String(
			item.priority ?? "—",
		)} · owner ${shortId(item.accountableOwnerId)} · steward ${shortId(item.stewardId)}`,
	);
	if (item.reviewPolicy) console.log(`  Review policy: ${item.reviewPolicy}`);
	if (item.reviewerId) {
		console.log(
			`  reviewer ${String(item.reviewerType ?? "?")}:${shortId(item.reviewerId)}`,
		);
	}
	if (typeof item.description === "string" && item.description.trim()) {
		console.log(`\n${item.description.trim()}`);
	}

	if (projections.length > 0) {
		console.log(dim("\nLinked / projections:", color));
		for (const p of projections) {
			const ref = p.externalUrl || p.externalId || "";
			console.log(`  · ${String(p.provider ?? "?")}: ${String(ref)}`);
		}
	}

	const relationPage = ListWorkItemRelationsResultSchema.safeParse(
		value.relationPage,
	);
	if (relationPage.success && relationPage.data.relations.length > 0) {
		const { relations, truncated } = relationPage.data;
		console.log(dim("\nOutgoing relations:", color));
		for (const { relationType, toWorkItemId } of relations) {
			console.log(`  · ${relationType} ${toWorkItemId}`);
		}
		if (truncated)
			console.log(
				dim(`  Showing the newest ${relations.length} relations.`, color),
			);
	}

	const last = lastAttemptBrief(value.lastAttempt);
	if (last) {
		console.log(
			`\n${dim("Last attempt:", color)} ${last.outcome}${last.summary ? ` — ${last.summary}` : ""}`,
		);
		if (last.route) {
			const { executor, modelProvider, model } = last.route;
			console.log(
				`  Attempt route: ${metricLabel(executor)} · ${metricLabel(modelProvider)}/${metricLabel(model)}`,
			);
		}
		if (last.checkoutRepository)
			console.log(`  Lane checkout: ${last.checkoutRepository}`);
		if (last.runnerMetrics)
			console.log(
				`  Runner metrics: ${formatRunnerMetrics(last.runnerMetrics)}`,
			);
	}

	const readiness = readinessBrief(value.readiness);
	if (readiness) {
		console.log(
			`\n${dim("Readiness:", color)} ${readiness.state}${readiness.detail ? ` — ${readiness.detail}` : ""}`,
		);
	}

	const recent = comments.slice(-5);
	if (recent.length > 0) {
		const commentCount =
			typeof value.commentCount === "number"
				? value.commentCount
				: comments.length;
		console.log(
			dim(`\nRecent comments (${recent.length} of ${commentCount}):`, color),
		);
		for (const c of recent) {
			const body = stripControlChars(String(c.body ?? "")).replace(/\s+/g, " ");
			console.log(
				`  ${dim(`${shortId(c.id)} ${principalLabel(c.authorType, c.authorId)}`, color)} ${truncate(body, 100)} ${dim(timestampCell(c.createdAt), color)}`,
			);
		}
		console.log(
			dim(
				`  Full comments: tedix work comments ${String(item.id ?? "<id>")}`,
				color,
			),
		);
	}
}

const compactTokenCount = new Intl.NumberFormat("en-US", {
	notation: "compact",
	maximumFractionDigits: 1,
});

function metricNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: undefined;
}

function metricLabel(value: unknown): string {
	return typeof value === "string"
		? stripControlChars(value).trim().replace(/\s+/g, " ")
		: "";
}

function formatWallTime(ms: number | undefined): string {
	if (ms === undefined) return "time unknown";
	const seconds = Math.floor(ms / 1_000);
	const minutes = Math.floor(seconds / 60);
	const hours = Math.floor(minutes / 60);
	if (hours > 0) return `${hours} h ${minutes % 60} m`;
	if (minutes > 0) return `${minutes} m ${seconds % 60} s`;
	return seconds === 0 && ms > 0 ? "<1 s" : `${seconds} s`;
}

function formatRunnerMetrics(metrics: Record<string, unknown>): string {
	const harness = metricLabel(metrics.harness) || metricLabel(metrics.tool);
	const model = metricLabel(metrics.modelId);
	const runner = [harness.charAt(0).toUpperCase() + harness.slice(1), model]
		.filter(Boolean)
		.join(" ");
	const tokens = (value: unknown) => {
		const count = metricNumber(value);
		return count === undefined
			? "unknown"
			: compactTokenCount.format(count).toLowerCase();
	};
	const cost = metricNumber(metrics.estimatedCostUsd);
	return [
		runner,
		`${tokens(metrics.tokensIn)} in / ${tokens(metrics.tokensOut)} out`,
		cost === undefined ? "cost unknown" : `$${cost.toFixed(2)}`,
		formatWallTime(metricNumber(metrics.wallTimeMs)),
	]
		.filter(Boolean)
		.join(" · ");
}

/**
 * How the newest Attempt ended and the reason it stored, so a failed run says
 * why on the task. The runner writes its reason first in the summary.
 */
function lastAttemptBrief(attempt: unknown): {
	outcome: string;
	summary: string | null;
	route?: ReturnType<typeof WorkAttemptCliRouteSchema.parse>;
	runnerMetrics?: Record<string, unknown>;
	checkoutRepository?: string;
} | null {
	if (!isRecord(attempt)) return null;
	const route = WorkAttemptCliRouteSchema.safeParse(attempt.route).data;
	return {
		outcome: String(attempt.outcome ?? attempt.runtimeState ?? "—"),
		...(route ? { route } : {}),
		checkoutRepository: WorkAttemptCheckoutRepositorySchema.safeParse(
			attempt.checkoutRepository,
		).data,
		...(isRecord(attempt.runnerMetrics)
			? { runnerMetrics: attempt.runnerMetrics }
			: {}),
		summary:
			typeof attempt.summary === "string" && attempt.summary.trim()
				? truncate(attempt.summary.trim().replace(/\s+/g, " "), 400)
				: null,
	};
}

/**
 * The readiness state and its blocking detail, so a wait such as an
 * unanswered run question is visible on the task instead of only in
 * `work readiness`.
 */
function readinessBrief(readiness: unknown): {
	state: string;
	detail: string | null;
} | null {
	if (!isRecord(readiness) || typeof readiness.state !== "string") return null;
	const reasons = Array.isArray(readiness.reasons)
		? readiness.reasons.filter(isRecord)
		: [];
	const detail =
		reasons
			.map((reason) => reason.detail)
			.filter(
				(entry): entry is string =>
					typeof entry === "string" && entry.trim() !== "",
			)
			.join("; ") || null;
	return { state: readiness.state, detail };
}

/**
 * Compact machine brief for `work context --json` — the SAME selection the
 * concise terminal renderer shows, as data. The raw board payload carries the
 * full description, metadata, provenance, and every comment — materially more
 * than the renderer shows for identical information. Agents wanting the raw row can call
 * `work.get_work_items_by_id` through native transport directly.
 */
export function contextBriefJson(value: Record<string, unknown>): unknown {
	const item = isRecord(value.workItem) ? value.workItem : {};
	const comments = Array.isArray(value.comments)
		? value.comments.filter(isRecord)
		: [];
	const projections = Array.isArray(value.projections)
		? value.projections.filter(isRecord)
		: [];
	const project = isRecord(value.project) ? value.project : null;
	const relationPage = ListWorkItemRelationsResultSchema.safeParse(
		value.relationPage,
	);
	return {
		id: item.id ?? null,
		orgId: item.orgId ?? null,
		version: item.version ?? null,
		parentWorkItemId: item.parentWorkItemId ?? null,
		executorType: item.executorType ?? null,
		executorId: item.executorId ?? null,
		startAt: item.startAt ?? null,
		deadline: item.deadline ?? null,
		workKind: item.workKind ?? null,
		disposition: item.disposition ?? null,
		riskLevel: item.riskLevel ?? null,
		reviewPolicy: item.reviewPolicy ?? null,
		handedInAt: item.handedInAt ?? null,
		reviewDueAt: item.reviewDueAt ?? null,
		reviewWorkItemId: item.reviewWorkItemId ?? null,
		priority: item.priority ?? null,
		title: item.title ?? null,
		projectId: item.projectId ?? null,
		projectName: project?.name ?? null,
		projectBrief:
			typeof project?.description === "string"
				? project.description.trim()
				: null,
		accountableOwnerId: item.accountableOwnerId ?? null,
		stewardId: item.stewardId ?? null,
		reviewerId: item.reviewerId ?? null,
		reviewerType: item.reviewerType ?? null,
		description:
			typeof item.description === "string" ? item.description.trim() : null,
		acceptanceContract: item.acceptanceContract ?? null,
		links: projections.map((p) => ({
			provider: p.provider ?? null,
			ref: p.externalUrl ?? p.externalId ?? null,
		})),
		...(relationPage.success && {
			relations: relationPage.data.relations,
			relationsTruncated: relationPage.data.truncated,
		}),
		lastAttempt: lastAttemptBrief(value.lastAttempt),
		readiness: readinessBrief(value.readiness),
		commentCount:
			typeof value.commentCount === "number"
				? value.commentCount
				: comments.length,
		recentComments: comments.slice(-5).map((c) => ({
			id: c.id ?? null,
			authorType: c.authorType ?? null,
			authorId: c.authorId ?? null,
			body: truncate(String(c.body ?? ""), 400),
			createdAt: c.createdAt ?? null,
		})),
	};
}
