import {
	ListWorkActivityResultSchema,
	type ListWorkActivityInput,
	type WorkActivityEvent,
} from "@tedix/api-contract/schemas/work-activity";
import {
	WorkItemReviewPolicySchema,
	WorkItemVerificationResultSchema,
} from "@tedix/api-contract/schemas/work-item-verification";
import { WorkItemRiskLevelSchema } from "@tedix/api-contract/schemas/work-item-fields";
import { WorkListReadinessCountsSchema } from "@tedix/api-contract/schemas/work-readiness";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { dim, green } from "./format-colors";
import { stripControlChars } from "./terminal";
import type { WorkContext } from "./work";
import { workTaskContract } from "./work-checkpoint";
import { parseWorkDate } from "./work-date";
import {
	type BoardError,
	type BoardResult,
	isUuid,
	mutationCallable,
	parseFlagChoice,
	withSession,
	workExecutorArg,
	workExecutorReferenceArg,
} from "./work-identity";
import { listLedgerPage } from "./work-ledger-queries";
import {
	listWorkItems,
	projectArg,
	resolveWorkItemId,
} from "./work-list-queries";
import { boardCall } from "./work-native";
import { contextBriefJson, renderContextBrief } from "./work-context-render";
import { dispositionPaint, truncate } from "./work-format";
import { itemsFromList } from "./work-list-rows";
import { fail, ok } from "./work-output";
import { renderWorkActivity } from "./work-render";

/** Read the comments, ownership, and metadata used by CLI Work commands. */
export async function getWorkItem(
	ctx: WorkContext,
	id: string,
): Promise<BoardResult> {
	return boardCall(ctx, "work.get_work_items_by_id", { id, detail: "full" });
}

export async function renderWorkItemReadError(
	ctx: WorkContext,
	id: unknown,
	error: BoardError,
	humanLine: string,
): Promise<number> {
	if (
		typeof id === "string" &&
		isUuid(id) &&
		(error.code === "NOT_FOUND" ||
			/^(?:MCP tool error: )?NOT_FOUND:/.test(error.message))
	) {
		const epic = await boardCall(ctx, "work.get_work_case", { caseId: id });
		if (!epic.error)
			return ok(ctx, epic.value, () =>
				console.log(JSON.stringify(epic.value, null, 2)),
			);
	}
	return fail(ctx, error, humanLine);
}

/** The owning read enforces organization access; a child stays in its parent's project. */
export async function workParentArgs(
	ctx: WorkContext,
): Promise<Record<string, unknown>> {
	const project = projectArg(ctx.work.project);
	if (ctx.work.parent === undefined) return project;
	const id = ctx.work.parent.trim();
	if (!isUuid(id)) throw new Error("--parent requires the canonical Work UUID");
	const call = await getWorkItem(ctx, id);
	if (call.error)
		throw new Error(`Could not read --parent ${id}: ${call.error.message}`);
	const item =
		isRecord(call.value) && isRecord(call.value.workItem)
			? call.value.workItem
			: call.value;
	if (
		!isRecord(item) ||
		item.id !== id ||
		!(
			item.projectId === null ||
			(typeof item.projectId === "string" && isUuid(item.projectId))
		)
	)
		throw new Error("--parent returned an invalid Work record");
	if (project.projectId && project.projectId !== item.projectId)
		throw new Error("--parent must belong to --project");
	return {
		...(item.projectId ? { projectId: item.projectId } : {}),
		parentWorkItemId: id,
	};
}

export function workOwnerArgs(value: string | undefined) {
	const owner = value?.trim();
	if (!owner) return undefined;
	const match = /^(user|tedi|team|system):(\S+)$/.exec(owner);
	if (!match)
		throw new Error(
			`--owner must be <user|tedi|team|system>:<id>, got "${owner}"`,
		);
	return { accountableOwnerType: match[1], accountableOwnerId: match[2] };
}

/** Purpose-exception classes `create` accepts (objective work uses --objective). */
export const CREATE_EXCEPTION_CLASSES = new Set([
	"maintenance",
	"incident",
	"hygiene",
]);
const CREATE_WORK_KINDS = new Set([
	"coding",
	"research",
	"document",
	"design",
	"browser",
	"operations",
	"communication",
	"finance",
	"legal",
	"stewardship",
	"incident",
	"other",
]);
const CREATE_PRIORITIES = new Set(["urgent", "high", "normal", "low"]);

/** Local checks shared by `work create` and `work delegate`, run before any board call. */
export function assertCreateSelectors({
	objective,
	workClass,
	kind,
}: {
	objective?: string;
	workClass?: string;
	kind?: string;
}): void {
	if (objective && workClass) {
		throw new Error(
			"pass either --objective (objective work) or --class (operational exception), not both",
		);
	}
	if (objective && !isUuid(objective)) {
		throw new Error("--objective requires an objective UUID");
	}
	if (workClass && !CREATE_EXCEPTION_CLASSES.has(workClass)) {
		throw new Error(
			`--class must be one of maintenance|incident|hygiene, got "${workClass}"`,
		);
	}
	if (kind && !CREATE_WORK_KINDS.has(kind)) {
		throw new Error(
			`--kind must be one of ${[...CREATE_WORK_KINDS].join("|")}, got "${kind}"`,
		);
	}
}

/**
 * `--expires` accepts a relative duration (`45m`, `72h`, `7d`, `2w`) or an
 * absolute ISO datetime, normalized to the ISO instant the purpose gate stores.
 */
export function expiresToIso(
	raw: string,
	now = Date.now(),
	flag = "--expires",
): string {
	return relativeTimeToIso(raw, now, flag, 1);
}

export function relativeTimeToIso(
	raw: string,
	now: number,
	flag: string,
	direction: 1 | -1,
): string {
	const t = raw.trim();
	const duration = t.match(/^(\d+)\s*([mhdw])$/i);
	let parsed: number;
	if (duration) {
		const unitMs = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[
			duration[2]!.toLowerCase() as "m" | "h" | "d" | "w"
		];
		parsed = new Date(now + direction * Number(duration[1]) * unitMs).getTime();
	} else {
		parsed = parseWorkDate(t);
	}
	if (!Number.isFinite(parsed)) {
		throw new Error(
			`${flag} must be a duration (45m, 72h, 7d), a date (YYYY-MM-DD), or an ISO-8601 instant, got "${raw}"`,
		);
	}
	return new Date(parsed).toISOString();
}

const MAX_ACTIVITY_PAGES = 50;

export async function workActivity(
	ctx: WorkContext,
	positional: string,
): Promise<number> {
	if (positional)
		throw new Error("work activity takes no positional arguments");
	const since =
		ctx.work.since === undefined
			? undefined
			: Date.parse(
					relativeTimeToIso(ctx.work.since, Date.now(), "--since", -1),
				);
	const scope = projectArg(ctx.work.project);
	const events: WorkActivityEvent[] = [];
	let cursor: ListWorkActivityInput["cursor"];

	for (let pageNumber = 1; ; pageNumber++) {
		const call = await boardCall(ctx, "work.list_activity", {
			...scope,
			limit: 100,
			cursor,
		});
		if (call.error)
			return fail(
				ctx,
				call.error,
				`Could not list Work activity: ${call.error.message}`,
			);

		const page = ListWorkActivityResultSchema.parse(call.value);
		const matching =
			since === undefined
				? page.events
				: page.events.filter((event) => Date.parse(event.createdAt) >= since);
		events.push(...matching);

		// History pages are newest first, so older pages cannot reenter the window.
		const truncated = page.truncated && matching.length === page.events.length;
		if (
			since === undefined ||
			!truncated ||
			pageNumber === MAX_ACTIVITY_PAGES
		) {
			const hint =
				truncated && since !== undefined
					? `Only the first ${MAX_ACTIVITY_PAGES} pages were read. Use a narrower --since window.`
					: undefined;
			return ok(
				ctx,
				{
					events,
					truncated,
					nextCursor: truncated ? page.nextCursor : null,
					...(hint ? { hint } : {}),
				},
				() => {
					console.log(renderWorkActivity(events, ctx.color));
					if (hint) console.log(hint);
					else if (truncated)
						console.log("Use --since to list changes in a time window.");
				},
			);
		}

		const next = page.nextCursor;
		if (!next || (next.id === cursor?.id && next.at === cursor.at))
			throw new Error(
				"Could not continue Work activity history: the page cursor did not advance",
			);
		cursor = next;
	}
}

/**
 * `create` — guided Work Item creation that surfaces the board's purpose gate
 * ergonomically: purpose comes from a project, an explicit objective, or a
 * time-bounded operational exception. The board resolves inherited purpose.
 */
export async function workCreate(
	ctx: WorkContext,
	title: string,
): Promise<number> {
	const t = title.trim();
	if (!t) throw new Error('work create requires a "<title>"');
	const { as, desc, kind, priority, objective, workClass, expires, risk } =
		ctx.work;
	if (expires !== undefined && !workClass)
		throw new Error("--expires requires --class");
	const create = mutationCallable(as, "work.create_work_items");
	const riskLevel =
		risk === undefined
			? undefined
			: parseFlagChoice("--risk", WorkItemRiskLevelSchema, risk);
	const caseId = ctx.work.epic?.trim();
	if (caseId !== undefined && !isUuid(caseId))
		throw new Error("--epic requires the canonical epic UUID");
	const executor = workExecutorArg(ctx.work.executor);
	const parentArgs = await workParentArgs(ctx);
	if (caseId) {
		const epic = await boardCall(ctx, "work.get_work_case", {
			caseId,
			itemLimit: 1,
		});
		if (epic.error)
			return fail(
				ctx,
				epic.error,
				`Could not read epic ${caseId}: ${epic.error.message}`,
			);
		const record = isRecord(epic.value) ? epic.value.workCase : undefined;
		if (!isRecord(record) || record.id !== caseId)
			throw new Error(`--epic returned an invalid epic record for ${caseId}`);
		if (
			!ctx.work.parent &&
			!parentArgs.projectId &&
			typeof record.projectId === "string"
		)
			parentArgs.projectId = record.projectId;
	}

	// The purpose gate, enforced client-side first.
	if (!objective && !workClass && !parentArgs.projectId && !ctx.work.parent) {
		throw new Error(
			"work create requires a purpose: pass --objective <objectiveId> for objective work, " +
				"or --class maintenance|incident|hygiene --expires <duration|iso> for a time-bounded " +
				"operational exception (e.g. --class hygiene --expires 72h). The board rejects purposeless items.",
		);
	}
	assertCreateSelectors({ objective, workClass, kind });
	let purposeExceptionExpiresAt: string | undefined;
	if (workClass) {
		if (!expires?.trim()) {
			throw new Error(
				`--class ${workClass} requires --expires <duration|iso> (e.g. 72h, 7d) — operational exceptions are time-bounded`,
			);
		}
		purposeExceptionExpiresAt = expiresToIso(expires);
	}
	if (priority && !CREATE_PRIORITIES.has(priority)) {
		throw new Error(
			`--priority must be one of low|normal|high|urgent, got "${priority}"`,
		);
	}

	const owner = workOwnerArgs(ctx.work.owner);

	const args: Record<string, unknown> = {
		title: t,
		...workTaskContract(ctx.work.taskContract),
		...(executor
			? { executorReference: workExecutorReferenceArg(executor) }
			: {}),
		...(ctx.work.model?.trim() ? { executorModel: ctx.work.model.trim() } : {}),
		...(desc?.trim() ? { description: desc.trim() } : {}),
		...owner,
		...(kind ? { workKind: kind } : {}),
		...(riskLevel === undefined ? {} : { riskLevel }),
		...(ctx.work.reviewPolicy === undefined
			? {}
			: {
					reviewPolicy: parseFlagChoice(
						"--review-policy",
						WorkItemReviewPolicySchema,
						ctx.work.reviewPolicy,
					),
				}),
		...(ctx.work.approvalReviewer === undefined
			? {}
			: { approvalReviewerId: ctx.work.approvalReviewer }),
		...(priority ? { priority } : {}),
		...(objective ? { objectiveId: objective.trim() } : {}),
		...(workClass ? { workClass, purposeExceptionExpiresAt } : {}),
		...parentArgs,
	};
	const call = await boardCall(ctx, create, withSession(ctx, args));
	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not create work item: ${call.error.message}`,
		);
	}
	// The platform tool returns the row; a namespaced variant may wrap it.
	const item = isRecord(call.value)
		? isRecord(call.value.workItem)
			? call.value.workItem
			: call.value
		: {};
	const id = typeof item.id === "string" ? item.id : "";
	if (caseId) {
		if (!isUuid(id))
			throw new Error(
				`Create returned no Work Item UUID. Check Work before retrying attachment to epic ${caseId}.`,
			);
		const attachment = await boardCall(ctx, "work.attach_work_case_item", {
			caseId,
			workItemId: id,
		});
		if (attachment.error) {
			const message = `Created Work Item ${id}. Could not confirm attachment to epic ${caseId}: ${attachment.error.message}. Check the epic, then use \`tedix work epic-attach ${caseId} --input '${JSON.stringify({ workItemId: id })}'\` if needed.`;
			return fail(
				{ ...ctx, errorWorkItemId: id },
				{ ...attachment.error, message },
				message,
			);
		}
	}
	return ok(ctx, call.value, () => {
		if (!objective && workClass && item.objectiveId) {
			console.log(
				`Inherited objective ${item.objectiveId} from project ${parentArgs.projectId}; --class and --expires were ignored.`,
			);
		}
		console.log(
			`${green("Created", ctx.color)} ${id || "(id unavailable)"}  ${dispositionPaint(
				String(item.disposition ?? "proposed"),
				ctx.color,
			)}  ${truncate(t, 60)}`,
		);
		if (caseId) console.log(`  Attached to epic ${caseId}.`);
		if (id) {
			console.log(
				dim(
					`  accept it, then start: tedix work accept ${id} --done-when "<what done looks like>"`,
					ctx.color,
				),
			);
		}
	});
}

export async function workReadiness(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) {
		const scope = projectArg(ctx.work.project);
		const call = await listWorkItems(ctx, {
			...scope,
			disposition: "accepted",
			workKind: "coding",
			includeCapabilityBlockers: true,
			limit: 1,
		});
		if (call.error)
			return fail(
				ctx,
				call.error,
				`Could not read coding Work readiness: ${call.error.message}`,
			);
		const counts = WorkListReadinessCountsSchema.safeParse(
			isRecord(call.value) ? call.value.readinessCounts : undefined,
		);
		if (!counts.success || !counts.data.capabilityBlockers)
			throw new Error(
				"This server did not return capability blockers for coding Work.",
			);
		const { capabilityBlockers, truncated } = counts.data;
		return ok(ctx, { ...scope, capabilityBlockers, truncated }, () => {
			console.log("Capabilities blocking coding Work");
			if (truncated)
				console.log("Partial results: first 500 accepted coding items.");
			if (!capabilityBlockers.length)
				console.log("No recorded capability blockers.");
			for (const group of capabilityBlockers) {
				console.log(
					`  ${stripControlChars(group.capability)} · ${group.count} ${group.count === 1 ? "item" : "items"} · oldest recorded wait since ${group.oldestWaitSince ?? "unknown"}`,
				);
				console.log(
					`    ${stripControlChars(group.grantPath)} Work: ${group.workItemId}`,
				);
			}
		});
	}
	id = await resolveWorkItemId(ctx, id);
	const call = await boardCall(ctx, "work.get_work_item_readiness", { id });
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not read readiness for ${id}: ${call.error.message}`,
		);
	return ok(ctx, call.value, () =>
		console.log(JSON.stringify(call.value, null, 2)),
	);
}

export async function workVerification(
	ctx: WorkContext,
	id: string,
	extra: string,
): Promise<number> {
	if (!id || extra)
		throw new Error("Usage: tedix work verification <id> [--json]");
	const resolvedId = await resolveWorkItemId(ctx, id);
	const call = await boardCall(
		ctx,
		"work.get_work_item_verification_outcomes",
		{
			id: resolvedId,
		},
	);
	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not read verification for ${resolvedId}: ${call.error.message}`,
		);
	}
	const report = WorkItemVerificationResultSchema.parse(call.value);
	return ok(ctx, report, () => {
		const { delivery } = report;
		if (!delivery) {
			console.log(`No completed delivery found for ${report.workItemId}.`);
			return;
		}
		const verdict =
			delivery.checkVerdict === "cannot_judge"
				? "cannot judge"
				: (delivery.checkVerdict ?? "none recorded");
		console.log(
			`Work ${report.workItemId} completed ${stripControlChars(delivery.completedAt)}`,
		);
		console.log(
			`Verification: ${delivery.verificationMethod} · Check verdict: ${verdict}`,
		);
		console.log(
			`Later outcomes: reopened ${delivery.reopened ? "yes" : "no"} · fixes ${delivery.fixes} · incidents ${delivery.incidents} · Check observations ${delivery.observedChecks}`,
		);
		console.log(`Time waiting on people: ${delivery.personWaitSeconds}s`);
	});
}

export async function workContext(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id)
		throw new Error(
			"Provide a Work Item ID. Use `tedix work find <query>` to find one.",
		);
	id = await resolveWorkItemId(ctx, id);
	const call = await getWorkItem(ctx, id);
	if (call.error) {
		return renderWorkItemReadError(
			ctx,
			id,
			call.error,
			`Could not read context for ${id}: ${call.error.message}`,
		);
	}
	// Parse-recover BEFORE branching so --json gets the compact brief too.
	// A very large single item can arrive as a truncated JSON string; recover
	// the object when it parses, else say so rather than rendering nothing.
	let parsed = call.value;
	if (typeof parsed === "string") {
		try {
			parsed = JSON.parse(parsed);
		} catch {
			/* leave as string */
		}
	}
	if (isRecord(parsed)) {
		// The newest Attempt carries the reason a run failed; the brief still
		// renders when this read fails. Readiness names waits such as an
		// unanswered run question that the item row alone does not show.
		const [attempts, readiness] = await Promise.all([
			listLedgerPage(
				ctx,
				"work.list_work_item_attempts",
				{ id, limit: 1 },
				"data",
				"nextCursor",
			),
			boardCall(ctx, "work.get_work_item_readiness", { id }),
		]);
		parsed = {
			...parsed,
			lastAttempt: itemsFromList(attempts.value)[0],
			readiness: readiness.error ? null : readiness.value,
		};
	}
	const value = parsed;
	if (ctx.json) {
		console.log(
			JSON.stringify(isRecord(value) ? contextBriefJson(value) : value),
		);
		return 0;
	}
	return ok(ctx, call.value, () => {
		if (isRecord(value)) renderContextBrief(value, ctx.color);
		else console.log(dim("No context available.", ctx.color));
	});
}
