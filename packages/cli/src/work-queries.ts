import { ProjectHealthSchema } from "@tedix/api-contract/contracts/projects";
import { TaskContractTermsSchema } from "@tedix/api-contract/schemas/task-contract-terms";
import {
	ListWorkActivityResultSchema,
	type ListWorkActivityInput,
	type WorkActivityEvent,
	GetAgentScorecardResultSchema,
	WorkItemDispositionSchema,
	WorkItemKindSchema,
	WorkItemReviewPolicySchema,
	WorkItemRiskLevelSchema,
	WorkItemVerificationResultSchema,
	WorkItemClassSchema,
	WorkExecutorSchema,
	ListWorkCliProjectionResultSchema,
	WorkGraphHealthReportSchema,
	localWorkExecutorReference,
	workExecutorReference,
	type WorkExecutorReference,
} from "@tedix/api-contract/schemas/work-items";
import { WorkInteractionInboxCursorSchema } from "@tedix/api-contract/schemas/work-interactions";
import { readFileSync } from "node:fs";
import * as z from "zod";
import { resolveAgentContext } from "./agent-context";
import { dim, green } from "./format";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { WorkContext } from "./work";
import {
	type BoardError,
	type BoardResult,
	isUuid,
	tediNamespace,
	identityBoundCallable,
	mutationCallable,
	withSession,
} from "./work-identity";
import { nativeBootstrap, boardCall } from "./work-native";
import { stripControlChars } from "./terminal";
import {
	fail,
	ok,
	truncate,
	itemsFromList,
	dispositionPaint,
	renderWorkItemsTable,
	terminalWidth,
	renderReadinessCounts,
	renderContextBrief,
	contextBriefJson,
	filterEvidenceRows,
	renderWorkEvidenceTable,
	renderWorkAttemptsTable,
	renderWorkEventsTable,
	renderWorkActivity,
} from "./work-render";

// Keep default board output bounded; native projections enforce per-page limits.
const DEFAULT_LIST_LIMIT = 20;

/** Rows per native bounded board page. */
const LIST_PAGE_SIZE = 50;

/** Backstop so a huge `--limit` cannot fan out into unbounded round trips. */
const LIST_MAX_PAGES = 40;

/** Stitch bounded native board pages without publishing partial results. */
async function listBoard(
	ctx: WorkContext,
	callable: string,
	args: Record<string, unknown>,
): Promise<BoardResult> {
	const requested =
		typeof args.limit === "number" && Number.isFinite(args.limit)
			? Math.max(1, Math.trunc(args.limit))
			: LIST_PAGE_SIZE;
	const baseOffset =
		typeof args.offset === "number" && Number.isFinite(args.offset)
			? Math.max(0, Math.trunc(args.offset))
			: 0;

	const rows: unknown[] = [];
	let pagination: unknown;
	let readinessCounts: unknown;
	for (let page = 0; page < LIST_MAX_PAGES; page += 1) {
		const remaining = requested - rows.length;
		if (remaining <= 0) break;
		// Omit a zero offset: single-page calls stay byte-identical to an
		// unpaged call, so server-side filters (e.g. the idPrefix resolver) are
		// visibly not doing a client-side scan.
		const pageOffset = baseOffset + rows.length;
		const pageArgs = {
			...args,
			limit: Math.min(LIST_PAGE_SIZE, remaining),
			...(pageOffset > 0 ? { offset: pageOffset } : {}),
		};
		const result = await listBoardPage(ctx, callable, pageArgs);
		if (result.error) {
			// Partial pages are not a usable board view; surface the failure.
			return result;
		}
		const value = isRecord(result.value) ? result.value : undefined;
		const pageRows = Array.isArray(value?.data) ? value.data : [];
		rows.push(...pageRows);
		pagination = value?.pagination;
		// The server counts readiness once, on the first page of the list.
		readinessCounts ??= value?.readinessCounts;
		const hasMore = isRecord(pagination) ? pagination.hasMore === true : false;
		if (pageRows.length < pageArgs.limit || !hasMore) break;
	}

	const total = isRecord(pagination) ? pagination.total : undefined;
	return {
		value: {
			data: rows,
			pagination: {
				limit: requested,
				offset: baseOffset,
				...(typeof total === "number" ? { total } : {}),
				hasMore:
					typeof total === "number" ? baseOffset + rows.length < total : false,
			},
			...(readinessCounts === undefined ? {} : { readinessCounts }),
		},
	};
}

/** One gateway round trip for {@link listBoard}. */
async function listBoardPage(
	ctx: WorkContext,
	callable: string,
	args: Record<string, unknown>,
): Promise<BoardResult> {
	const namespace = ctx.work.as
		? tediNamespace(ctx.work.as)
		: callable.slice(0, callable.indexOf("."));
	const view =
		typeof args.idPrefix === "string" ||
		typeof args.titleContains === "string" ||
		typeof args.searchText === "string"
			? "resolve"
			: "board";
	const tool = `${namespace}.list_work_item_cli_rows`;
	const { includeReadinessReasons, ...filters } = args;
	const request = { ...filters, view };
	let call = await boardCall(ctx, tool, {
		...request,
		...(includeReadinessReasons && !args.offset
			? { includeReadinessReasons }
			: {}),
	});
	if (
		call.error &&
		/does not accept [^.]*\bincludeReadinessReasons\b/.test(call.error.message)
	)
		call = await boardCall(ctx, tool, request);
	if (call.error) return call;
	if (
		!isRecord(call.value) ||
		call.value.view !== view ||
		!Array.isArray(call.value.data) ||
		call.value.data.length > 50 ||
		!isRecord(call.value.pagination) ||
		typeof call.value.pagination.total !== "number" ||
		typeof call.value.pagination.hasMore !== "boolean"
	)
		return {
			value: undefined,
			error: { message: "Malformed native Work board projection" },
		};
	return call;
}

/** List board rows through the canonical work namespace. */
export async function listWorkItems(
	ctx: WorkContext,
	args: Record<string, unknown>,
): Promise<BoardResult> {
	return listBoard(ctx, "work.list_work_items", args);
}

/** Read a work item through the canonical work namespace. */
export async function getWorkItem(
	ctx: WorkContext,
	id: string,
): Promise<BoardResult> {
	return boardCall(ctx, "work.get_work_items_by_id", { id });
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

/** Work Items reference projects only by canonical UUID. */
export function projectArg(project?: string): Record<string, unknown> {
	const value = project?.trim();
	if (!value) return {};
	if (!isUuid(value)) {
		throw new Error("--project requires the canonical project UUID");
	}
	return { projectId: value };
}

export async function workHealth(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (id) throw new Error("Usage: tedix work health [--project <id>] [--json]");
	const call = await boardCall(
		ctx,
		"work.get_work_graph_health",
		projectArg(ctx.work.project),
	);
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not read Work graph health: ${call.error.message}`,
		);
	const parsed = WorkGraphHealthReportSchema.safeParse(call.value);
	if (!parsed.success) {
		const message = "The Work graph health report was malformed.";
		return fail(ctx, { message }, message);
	}
	const report = parsed.data;
	return ok(ctx, call.value, () => {
		const scope = report.projectId
			? `project ${report.projectId}`
			: "the organization";
		const lines = [
			`Work graph health for ${scope} (scanned ${report.scannedCount} Work Items)`,
		];
		for (const cluster of report.duplicates) {
			lines.push(
				`- Possible duplicates for "${cluster.normalizedTitle}": ${cluster.duplicateWorkItemIds.join(", ")} (matches ${cluster.canonicalWorkItemId})`,
			);
		}
		for (const item of report.idleAccepted) {
			lines.push(
				`- Accepted Work has been idle for ${item.idleDays} days: ${item.title} (${item.workItemId})`,
			);
		}
		for (const item of report.naming) {
			lines.push(`- Check Work ${item.workItemId}: ${item.detail}`);
		}
		for (const attempt of report.expiredAttempts) {
			const expiry = attempt.expiresAt
				? ` (lease ended ${attempt.expiresAt})`
				: "";
			lines.push(
				`- Work ${attempt.workItemId} has an expired attempt ${attempt.attemptId}${expiry}.`,
			);
		}
		if (lines.length === 1) lines.push("No findings in the scanned Work.");
		if (Object.values(report.truncated).some(Boolean))
			lines.push("The scan reached a limit. There may be more findings.");
		console.log(stripControlChars(lines.join("\n")));
	});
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

// ─── Id resolution (prefix → full id) ──────────────────────────────────────

/** Shortest id prefix we will attempt to resolve — below this it's too ambiguous. */
const MIN_ID_PREFIX = 6;
/** Soft cap on `find` results so a broad title match stays bounded. */
const FIND_MAX_RESULTS = 30;

/**
 * True when `token` is neither a full UUID nor obvious garbage, but a plausible
 * work-item id PREFIX we should resolve org-wide: ≥6 hex chars, optionally
 * hyphenated, shorter than a full UUID. A non-hex token (e.g. a slug or a typo
 * with letters outside a-f) is passed through untouched so current behavior and
 * the board's own error message are preserved.
 */
function isResolvablePrefix(token: string): boolean {
	const t = token.trim();
	if (t.length < MIN_ID_PREFIX || t.length > 35) return false;
	if (!/^[0-9a-f-]+$/i.test(t)) return false;
	return t.replace(/-/g, "").length >= MIN_ID_PREFIX;
}

/**
 * Resolve a work-item id TOKEN to exactly one full id.
 *   - A full UUID is used as-is (fast path — no network).
 *   - A short hex prefix (≥6 chars) is resolved with ONE server-side-filtered
 *     `work.list_work_items` call (`idPrefix`, limit 2 — two rows are enough to
 *     prove ambiguity):
 *       0 matches  → clear "no work item matches prefix X" error
 *       1 match    → that item's full id
 *       ≥2 matches → "ambiguous prefix X matches N items: <ids+titles>" (never
 *                    guesses which one was meant)
 *   - Any other token (slug/typo) is passed through unchanged so the board's own
 *     validation reports it.
 */
export async function resolveWorkItemId(
	ctx: WorkContext,
	token: string,
): Promise<string> {
	const raw = token.trim();
	if (!raw) return token;
	if (isUuid(raw)) return raw;
	if (!isResolvablePrefix(raw)) return token;

	const prefix = raw.toLowerCase();
	const call = await listWorkItems(ctx, {
		idPrefix: prefix,
		limit: 2,
	});
	if (call.error) {
		throw new Error(
			`could not resolve work item prefix ${raw}: ${call.error.message}`,
		);
	}
	const matches = itemsFromList(call.value);
	if (matches.length === 0) {
		throw new Error(`no work item matches prefix ${raw}`);
	}
	if (matches.length > 1) {
		const candidates = matches
			.map((m) => `${String(m.id)} (${String(m.title ?? "").trim()})`)
			.join(", ");
		throw new Error(
			`ambiguous prefix ${raw} matches ${matches.length} items: ${candidates}`,
		);
	}
	return String(matches[0]?.id);
}

/**
 * `find` — discover a full work-item id when you only remember a fragment.
 * Try IDs first, then match the query words in the title or description.
 * Print the full ID for use in lifecycle commands.
 */
export async function workFind(
	ctx: WorkContext,
	query: string,
): Promise<number> {
	const q = query.trim();
	if (!/[\p{L}\p{N}]/u.test(q)) {
		throw new Error(
			"work find requires a <query> (an ID prefix or search words)",
		);
	}
	const limit = ctx.work.limit ?? FIND_MAX_RESULTS;
	if (!Number.isInteger(limit) || limit < 1 || limit > 100)
		throw new Error("work find --limit requires an integer from 1 to 100");
	const disposition = ctx.work.disposition;
	if (disposition && !WorkItemDispositionSchema.safeParse(disposition).success)
		throw new Error(
			"work find --disposition requires a canonical Work disposition",
		);
	const filters = {
		limit,
		...projectArg(ctx.work.project),
		...(disposition ? { disposition } : {}),
		...listEnumArg(
			"--kind",
			WorkItemKindSchema.options,
			ctx.work.kind,
			"workKind",
		),
	};
	let call: BoardResult | undefined;
	if (isUuid(q) || isResolvablePrefix(q)) {
		call = await listWorkItems(ctx, {
			idPrefix: q.toLowerCase(),
			...filters,
		});
		// A hex fragment may also be a commit SHA in the Work text.
		if (!call.error && itemsFromList(call.value).length === 0) call = undefined;
	}
	if (!call) {
		call = await listWorkItems(ctx, {
			searchText: q,
			...filters,
		});
	}
	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not search work items: ${call.error.message}`,
		);
	}
	const matches = itemsFromList(call.value);
	return ok(ctx, { data: matches }, () => {
		if (matches.length === 0) {
			console.log(dim(`No work item matches "${q}".`, ctx.color));
			return;
		}
		// id (36) + two spaces + disposition (up to 11) + two spaces.
		const width = terminalWidth();
		const titleWidth =
			width === undefined ? Infinity : Math.max(16, width - 51);
		for (const m of matches) {
			const rawDisposition = String(m.disposition ?? "—");
			const disposition = dispositionPaint(rawDisposition, ctx.color);
			console.log(
				`${String(m.id)}  ${disposition}  ${truncate(String(m.title ?? ""), titleWidth)}`,
			);
		}
	});
}

// ─── Verbs ─────────────────────────────────────────────────────────────────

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

/** `--executor local:tedi`: the tedi lane on a local runner, not the cloud tedi. */
export const LOCAL_TEDI_EXECUTOR = "local:tedi";

/** Reference to send for an `--executor` value; `local:tedi` stays on the Mac. */
export function workExecutorReferenceArg(
	executor: string,
): WorkExecutorReference {
	return executor === LOCAL_TEDI_EXECUTOR
		? localWorkExecutorReference("tedi")
		: workExecutorReference(executor);
}

export function workExecutorArg(
	value: string | undefined,
	flag = "--executor",
) {
	if (value === undefined) return undefined;
	if (value.trim() === LOCAL_TEDI_EXECUTOR) return LOCAL_TEDI_EXECUTOR;
	const parsed = WorkExecutorSchema.safeParse(value.trim());
	if (!parsed.success)
		throw new Error(
			`${flag} must be one of the built-in executors or a local-<name> lane, got "${value}"`,
		);
	return parsed.data;
}

function workListExecutorFilter(executor: string | undefined) {
	if (executor === undefined) return {};
	return executor === LOCAL_TEDI_EXECUTOR
		? { executor: "tedi", executorType: "external_agent" }
		: { executor };
}

const PortfolioSchema = z.object({
	data: z.array(
		z.object({
			project: z.object({
				id: z.string(),
				name: z.string(),
				metadata: z.record(z.string(), z.unknown()).nullable(),
			}),
			byDisposition: z.record(z.string(), z.number().int().nonnegative()),
			health: ProjectHealthSchema.nullable(),
		}),
	),
});

async function readPortfolioReadyCount(ctx: WorkContext, projectId: string) {
	const filters = {
		projectId,
		disposition: "accepted",
		includeReadiness: true,
	};
	const first = await listBoardPage(ctx, "work.list_work_items", {
		...filters,
		limit: 1,
	});
	if (first.error) return { error: first.error };
	const parsed = ListWorkCliProjectionResultSchema.safeParse(first.value);
	const counts =
		parsed.success &&
		parsed.data.view === "board" &&
		parsed.data.readinessCounts;
	if (!counts)
		return { error: { message: "Tedix returned no readiness counts" } };
	let ready = counts.ready;
	if (counts.truncated) {
		// The first page counts up to 500 accepted items in list order.
		// Later pages include readiness per item without recounting the first 500.
		let offset = counts.ready + counts.notReady;
		for (;;) {
			const result = await listBoardPage(ctx, "work.list_work_items", {
				...filters,
				limit: LIST_PAGE_SIZE,
				offset,
			});
			if (result.error) return { error: result.error };
			const page = ListWorkCliProjectionResultSchema.safeParse(result.value);
			if (
				!page.success ||
				page.data.view !== "board" ||
				page.data.data.some((row) => row.readiness == null) ||
				(page.data.pagination.hasMore && page.data.data.length === 0)
			)
				return {
					error: { message: "Tedix returned an incomplete readiness page" },
				};
			ready += page.data.data.filter((row) => row.readiness?.ready).length;
			if (!page.data.pagination.hasMore) break;
			offset += page.data.data.length;
		}
	}
	return { ready };
}

export async function workPortfolio(
	ctx: WorkContext,
	arg: string,
): Promise<number> {
	if (arg || ctx.work.as || ctx.work.input)
		throw new Error("Use tedix work portfolio [--json]");
	const portfolio = await boardCall(ctx, "projects.get_project_portfolio", {});
	if (portfolio.error)
		return fail(
			ctx,
			portfolio.error,
			`Could not read the portfolio: ${portfolio.error.message}`,
		);
	const parsed = PortfolioSchema.safeParse(portfolio.value);
	if (!parsed.success) {
		const message = "Tedix returned an incomplete portfolio";
		return fail(ctx, { message }, message);
	}

	const rows = parsed.data.data.map(({ project, byDisposition, health }) => {
		const title = project.metadata?.portfolioTitle;
		const accepted = byDisposition.accepted ?? 0;
		return {
			accepted,
			summary: {
				projectId: project.id,
				name: (typeof title === "string" && title.trim()) || project.name,
				health,
				open: (byDisposition.proposed ?? 0) + accepted,
				ready: 0,
			},
		};
	});

	// Each first page counts accepted Work for the whole area. Bound the number
	// of concurrent reads and skip areas with no accepted Work.
	const withAccepted = rows.filter(({ accepted }) => accepted > 0);
	const batchSize = 6;
	for (let start = 0; start < withAccepted.length; start += batchSize) {
		const results = await Promise.all(
			withAccepted.slice(start, start + batchSize).map(async ({ summary }) => {
				const result = await readPortfolioReadyCount(ctx, summary.projectId);
				if (result.error) return result.error;
				summary.ready = result.ready;
			}),
		);
		const error = results.find((result) => result !== undefined);
		if (error)
			return fail(ctx, error, `Could not count ready Work: ${error.message}`);
	}

	const data = rows.map(({ summary }) => summary);
	return ok(ctx, { data }, () => {
		if (!data.length) {
			console.log("No areas in the portfolio.");
			return;
		}
		console.log("HEALTH         OPEN  READY  AREA");
		for (const { name, health, open, ready } of data) {
			const label = health
				? health[0]!.toUpperCase() + health.slice(1).replaceAll("_", " ")
				: "Not recorded";
			const area = stripControlChars(name).replace(/\s+/g, " ").trim();
			console.log(
				`${label.padEnd(13)} ${String(open).padStart(5)} ${String(ready).padStart(6)}  ${area}`,
			);
		}
	});
}

/** One `work list` enum filter; a typo must error, not silently widen the page. */
function listEnumArg(
	flag: string,
	values: readonly string[],
	value: string | undefined,
	arg: string,
): Record<string, unknown> {
	if (value === undefined) return {};
	const trimmed = value.trim();
	if (!values.includes(trimmed))
		throw new Error(
			`work list ${flag} must be one of ${values.join("|")}, got "${value}"`,
		);
	return { [arg]: trimmed };
}

/** Validate a `work list` instant filter and normalize it to ISO-8601 UTC. */
function listInstantArg(
	flag: string,
	value: string | undefined,
	arg: string,
): Record<string, string> {
	const trimmed = value?.trim();
	if (!trimmed) return {};
	const parsed = Date.parse(trimmed);
	if (Number.isNaN(parsed))
		throw new Error(
			`work list ${flag} requires a date or ISO-8601 instant, got "${value}"`,
		);
	return { [arg]: new Date(parsed).toISOString() };
}

export async function workList(ctx: WorkContext, _id: string): Promise<number> {
	const { as, project, disposition, mine, limit } = ctx.work;
	if (["epic", "case"].includes(ctx.work.kind?.trim() ?? ""))
		throw new Error("Epics are listed with: tedix work epics");
	const { readiness } = listEnumArg(
		"--readiness",
		["ready", "not-ready"],
		ctx.work.readiness,
		"readiness",
	) as { readiness?: string };
	const base: Record<string, unknown> = {
		limit: limit ?? DEFAULT_LIST_LIMIT,
		...(disposition ? { disposition } : {}),
		...projectArg(project),
		...listEnumArg(
			"--kind",
			WorkItemKindSchema.options,
			ctx.work.kind,
			"workKind",
		),
		...listEnumArg(
			"--class",
			WorkItemClassSchema.options,
			ctx.work.workClass,
			"workClass",
		),
		...(ctx.work.executor === undefined
			? {}
			: workListExecutorFilter(
					workExecutorArg(ctx.work.executor, "work list --executor"),
				)),
		...listInstantArg("--changed-since", ctx.work.changedSince, "changedSince"),
		...listInstantArg("--changed-until", ctx.work.changedUntil, "changedUntil"),
		...(readiness ? { readiness: readiness.replace("-", "_") } : {}),
		includeReadiness: true,
		...(disposition === "accepted" || readiness
			? { includeReadinessReasons: true }
			: {}),
	};
	const objective = ctx.work.objective?.trim();
	if (objective && !isUuid(objective)) {
		throw new Error(
			"work list --objective requires the canonical objective UUID",
		);
	}
	if (objective) base.objectiveId = objective;
	const epicId = ctx.work.epic?.trim();
	if (epicId !== undefined) {
		if (!isUuid(epicId))
			throw new Error("work list --epic requires the canonical epic UUID");
		base.epicId = epicId;
	}
	const offset = ctx.work.offset?.trim();
	if (offset) {
		const parsed = Number(offset);
		if (!Number.isSafeInteger(parsed) || parsed < 0) {
			throw new Error(
				"work list --offset requires a non-negative safe integer",
			);
		}
		base.offset = parsed;
	}

	let call: BoardResult;
	if (mine) {
		if (!as) {
			throw new Error(
				"work list --mine needs --as <tediSlug> (whose items to show)",
			);
		}
		call = await listBoard(
			ctx,
			identityBoundCallable(as, "work.list_work_items", "list_work_items"),
			{ ...base, mine: true },
		);
	} else {
		call = await listWorkItems(ctx, base);
	}
	// A server from before list readiness refuses the field; list without it.
	if (
		call.error &&
		base.readiness === undefined &&
		call.error.message.includes("does not accept includeReadiness")
	) {
		delete base.includeReadiness;
		delete base.includeReadinessReasons;
		call = mine
			? await listBoard(
					ctx,
					identityBoundCallable(as!, "work.list_work_items", "list_work_items"),
					{ ...base, mine: true },
				)
			: await listWorkItems(ctx, base);
	}

	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not list work items: ${call.error.message}`,
		);
	}
	const items = itemsFromList(call.value);
	const pagination =
		isRecord(call.value) && isRecord(call.value.pagination)
			? call.value.pagination
			: undefined;
	const total =
		typeof pagination?.total === "number" ? pagination.total : undefined;
	const nextOffset =
		(typeof pagination?.offset === "number" ? pagination.offset : 0) +
		items.length;
	const counts =
		isRecord(call.value) && isRecord(call.value.readinessCounts)
			? call.value.readinessCounts
			: undefined;
	return ok(ctx, call.value, () => {
		console.log(renderWorkItemsTable(items, ctx.color, terminalWidth()));
		if (pagination?.hasMore === true && total !== undefined) {
			console.log(
				dim(
					`Showing ${items.length} of ${total} (use --offset ${nextOffset} for the next page)`,
					ctx.color,
				),
			);
		}
		if (counts) console.log(renderReadinessCounts(counts));
	});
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

function relativeTimeToIso(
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
		parsed = Date.parse(t);
	}
	if (!Number.isFinite(parsed)) {
		throw new Error(
			`${flag} must be a duration (45m, 72h, 7d) or an ISO datetime, got "${raw}"`,
		);
	}
	return new Date(parsed).toISOString();
}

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

	for (;;) {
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
		const truncated = page.truncated && since === undefined;
		if (
			since === undefined ||
			!page.truncated ||
			matching.length < page.events.length
		) {
			return ok(
				ctx,
				{ events, truncated, nextCursor: truncated ? page.nextCursor : null },
				() => {
					console.log(renderWorkActivity(events, ctx.color));
					if (truncated)
						console.log("Use --since to list all changes in a time window.");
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
	const create = mutationCallable(as, "work.create_work_items");
	const riskLevel =
		risk === undefined ? undefined : WorkItemRiskLevelSchema.parse(risk);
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
	if (objective && workClass) {
		throw new Error(
			"pass either --objective (objective work) or --class (operational exception), not both",
		);
	}
	if (objective && !isUuid(objective)) {
		throw new Error("--objective requires an objective UUID");
	}
	let purposeExceptionExpiresAt: string | undefined;
	if (workClass) {
		if (!CREATE_EXCEPTION_CLASSES.has(workClass)) {
			throw new Error(
				`--class must be one of maintenance|incident|hygiene, got "${workClass}"`,
			);
		}
		if (!expires?.trim()) {
			throw new Error(
				`--class ${workClass} requires --expires <duration|iso> (e.g. 72h, 7d) — operational exceptions are time-bounded`,
			);
		}
		purposeExceptionExpiresAt = expiresToIso(expires);
	}
	if (kind && !CREATE_WORK_KINDS.has(kind)) {
		throw new Error(
			`--kind must be one of ${[...CREATE_WORK_KINDS].join("|")}, got "${kind}"`,
		);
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
					reviewPolicy: WorkItemReviewPolicySchema.parse(ctx.work.reviewPolicy),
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

export function parseObjectArgument(
	raw: string,
	flag: string,
): Record<string, unknown> {
	const source = raw.startsWith("@") ? readFileSync(raw.slice(1), "utf8") : raw;
	const parsed: unknown = JSON.parse(source);
	if (!isRecord(parsed))
		throw new Error(`${flag} must contain one JSON object`);
	return parsed;
}

export async function workReadiness(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work readiness requires a work item id");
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

// ─── Ledger reads (evidence / attempts / events) ─────────────────────────────

/** Bounded cursor ledgers use the exact native CLI projections. */
const LEDGER_DEFAULT_LIMIT = 25;
const LEDGER_MAX_LIMIT = 100;

function ledgerLimit(requested: number | undefined): number {
	if (typeof requested !== "number" || !Number.isFinite(requested)) {
		return LEDGER_DEFAULT_LIMIT;
	}
	return Math.min(LEDGER_MAX_LIMIT, Math.max(1, Math.trunc(requested)));
}

/** Read one compact native ledger and preserve its canonical continuation. */
async function listLedgerPage(
	ctx: WorkContext,
	callable: string,
	args: Record<string, unknown>,
	rowsKey: string,
	nextKey: string,
): Promise<BoardResult> {
	const tools: Record<string, string> = {
		"work.list_work_item_attempts": "work.list_work_attempt_cli_rows",
		"work.list_work_evidence": "work.list_work_evidence_cli_rows",
		"work.list_work_item_events": "work.list_work_event_cli_rows",
	};
	const call = await boardCall(ctx, tools[callable]!, args);
	if (call.error) return call;
	if (!isRecord(call.value) || !Array.isArray(call.value[rowsKey]))
		return {
			value: undefined,
			error: { message: "Malformed native Work ledger projection" },
		};
	return {
		value: { data: call.value[rowsKey], next: call.value[nextKey] ?? null },
	};
}

const EVIDENCE_DISPOSITIONS = [
	"pending",
	"accepted",
	"rejected",
	"superseded",
] as const;

/**
 * `evidence` — read a Work Item's evidence ledger.
 *
 * Kept after the review plane was retired: the ~22 in-flight items accepted
 * under the old contracts carry historical `work_evidence` rows, and those
 * rows must stay readable. Nothing decides them any more — there is no
 * `review-evidence` verb — so this is a ledger view, not half a review loop.
 */
export async function workEvidence(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work evidence requires a work item id");
	const disposition = ctx.work.disposition?.trim();
	if (disposition && !EVIDENCE_DISPOSITIONS.includes(disposition as never)) {
		throw new Error(
			`work evidence --disposition must be one of ${EVIDENCE_DISPOSITIONS.join("|")}`,
		);
	}
	const resolvedId = await resolveWorkItemId(ctx, id);
	const call = await listLedgerPage(
		ctx,
		"work.list_work_evidence",
		{ id: resolvedId, limit: ledgerLimit(ctx.work.limit) },
		"data",
		"nextCursor",
	);
	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not list evidence for ${resolvedId}: ${call.error.message}`,
		);
	}
	const rows = filterEvidenceRows(itemsFromList(call.value), {
		...(ctx.work.claimKey ? { claimKey: ctx.work.claimKey } : {}),
		...(disposition ? { disposition } : {}),
	});
	const nextCursor = isRecord(call.value) ? (call.value.next ?? null) : null;
	return ok(ctx, { data: rows, nextCursor }, () =>
		console.log(renderWorkEvidenceTable(rows, ctx.color)),
	);
}

/** `attempts` — list a Work Item's attempt ledger (same ledger read path). */
export async function workAttempts(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work attempts requires a work item id");
	const resolvedId = await resolveWorkItemId(ctx, id);
	const call = await listLedgerPage(
		ctx,
		"work.list_work_item_attempts",
		{ id: resolvedId, limit: ledgerLimit(ctx.work.limit) },
		"data",
		"nextCursor",
	);
	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not list attempts for ${resolvedId}: ${call.error.message}`,
		);
	}
	const rows = itemsFromList(call.value);
	const nextCursor = isRecord(call.value) ? (call.value.next ?? null) : null;
	return ok(ctx, { data: rows, nextCursor }, () =>
		console.log(renderWorkAttemptsTable(rows, ctx.color)),
	);
}

const workScorecardSchema = GetAgentScorecardResultSchema.pick({ daily: true });

export async function workScorecard(ctx: WorkContext): Promise<number> {
	const call = await boardCall(ctx, "work.get_agent_scorecard", {});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not read agent scorecard: ${call.error.message}`,
		);

	const result = workScorecardSchema.safeParse(call.value);
	if (!result.success || !result.data.daily) {
		const message = "The server did not return a 24-hour agent scorecard.";
		return fail(ctx, { message }, message);
	}
	const rows = result.data.daily;
	return ok(ctx, rows, () => {
		if (rows.length === 0) {
			console.log("No agent activity in the last 24 hours.");
			return;
		}
		const printable = rows.map((row) => ({
			...row,
			agent: stripControlChars(row.agent),
			model: row.model === null ? "—" : stripControlChars(row.model),
		}));
		const width = printable.reduce(
			(max, row) => Math.max(max, row.agent.length),
			5,
		);
		console.log(
			`${"AGENT".padEnd(width)}  ${"RUNS".padStart(6)}  FINISHED  FAILED  MODEL`,
		);
		for (const row of printable) {
			console.log(
				`${row.agent.padEnd(width)}  ${String(row.runs).padStart(6)}  ${String(row.finished).padStart(8)}  ${String(row.failed).padStart(6)}  ${row.model}`,
			);
		}
	});
}

/** `events` — list a Work Item's immutable event ledger. */
export async function workEvents(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work events requires a work item id");
	const resolvedId = await resolveWorkItemId(ctx, id);
	const cursor = ctx.work.cursor?.trim();
	let afterSequence: number | undefined;
	if (cursor) {
		const parsed = Number(cursor);
		if (!Number.isSafeInteger(parsed) || parsed < 0)
			throw new Error(
				`work events --cursor requires a non-negative sequence number, got "${ctx.work.cursor}"`,
			);
		afterSequence = parsed;
	}
	const call = await listLedgerPage(
		ctx,
		"work.list_work_item_events",
		{
			id: resolvedId,
			limit: ledgerLimit(ctx.work.limit),
			...(afterSequence !== undefined ? { afterSequence } : {}),
		},
		"events",
		"nextSequence",
	);
	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not list events for ${resolvedId}: ${call.error.message}`,
		);
	}
	const rows = itemsFromList(call.value);
	const nextSequence = isRecord(call.value) ? (call.value.next ?? null) : null;
	return ok(ctx, { data: rows, nextSequence }, () =>
		console.log(renderWorkEventsTable(rows, ctx.color)),
	);
}

/** Explicit safe-point read; retrieval never acknowledges a guardian request. */
export async function workCheckpoint(
	ctx: WorkContext,
	id: string,
	text: string,
): Promise<number> {
	if (id || text || ctx.work.as || ctx.work.input || ctx.work.project)
		throw new Error(
			"work checkpoint uses the current chat selection; no id, --as, --input or --project override",
		);
	const binding = (ctx.resolveContext ?? (() => resolveAgentContext()))();
	if (
		binding.status !== "bound" ||
		!binding.workItemId ||
		!binding.contextSessionId ||
		binding.contextSource !== "chat"
	)
		throw new Error(
			'work checkpoint needs Work selected for this chat, and none is. Find the item with `tedix work find "<title terms>"` (add --project <id> from `tedix setup agents context show`), then select it with `tedix setup agents context select <id>`.',
		);
	if (
		binding.workspace !== ctx.workspace ||
		!ctx.mcpUrl ||
		binding.mcpUrl !== ctx.mcpUrl
	)
		throw new Error(
			"work checkpoint cannot correlate the effective gateway and organization with this chat; use its connected profile",
		);
	const bootstrap = await nativeBootstrap(ctx);
	const runtime = bootstrap.nativeContext!;
	const itemCall = await boardCall(ctx, "work.get_work_item_checkpoint", {
		id: binding.workItemId,
	});
	if (itemCall.error) return fail(ctx, itemCall.error, itemCall.error.message);
	const item = isRecord(itemCall.value) ? itemCall.value : undefined;
	if (
		!item ||
		item.id !== binding.workItemId ||
		item.projectId !== binding.projectId ||
		item.orgId !== runtime.organizationId
	)
		throw new Error(
			"work checkpoint selected Work identity, project or organization mismatch",
		);
	const input = { workItemId: binding.workItemId, states: ["open"], limit: 5 };
	const inboxCall = await boardCall(
		ctx,
		"work.list_work_interaction_cli_rows",
		input,
	);
	if (inboxCall.error)
		return fail(ctx, inboxCall.error, inboxCall.error.message);
	const page = inboxCall.value;
	if (
		!isRecord(page) ||
		!Array.isArray(page.data) ||
		page.data.length > 5 ||
		typeof page.observedAt !== "string" ||
		typeof page.hasMore !== "boolean" ||
		!WorkInteractionInboxCursorSchema.nullable().safeParse(page.nextCursor)
			.success
	)
		throw new Error(
			"Malformed checkpoint inbox page; no current decisions were established",
		);
	const requests: Record<string, unknown>[] = [];
	for (const row of page.data) {
		if (!isRecord(row) || !isRecord(row.request))
			throw new Error("Malformed checkpoint interaction");
		const request = row.request;
		if (request.workItemId !== item.id || request.orgId !== item.orgId)
			throw new Error(
				"Checkpoint interaction belongs to another Work or organization",
			);
		if (row.canRespond !== true || row.effectiveState !== "open") continue;
		if (
			typeof request.id !== "string" ||
			!isUuid(request.id) ||
			!Number.isInteger(request.version) ||
			Number(request.version) < 1 ||
			typeof request.prompt !== "string" ||
			typeof request.subject !== "string"
		)
			throw new Error("Malformed actionable checkpoint interaction");
		requests.push({
			id: request.id,
			version: request.version,
			kind: request.kind,
			subject: request.subject.slice(0, 300),
			prompt: request.prompt.slice(0, 800),
			promptComplete:
				request.promptComplete === true && request.prompt.length <= 800,
			requestedFromType: request.requestedFromType,
			requestedFromId: request.requestedFromId,
			requestedAt: request.requestedAt,
		});
	}
	const value = {
		workItem: {
			id: item.id,
			projectId: item.projectId,
			organizationId: item.orgId,
			disposition: item.disposition,
		},
		chatId: binding.contextSessionId,
		observedAt: page.observedAt,
		requests,
		nextCursor: page.nextCursor,
		hasMore: page.hasMore,
		receipt: "retrieved",
		guidance:
			"Retrieval is not acknowledgment or action. Read truncated requests with work interaction-get <id>. Explicitly acknowledge with work interaction-respond <id> --input containing expectedRequestVersion, the responseKind its kind takes (question: answer, input: input_provided, handoff: handoff_accepted or handoff_declined, coordination: coordination_update), body and resolvesRequest=false; record acted/deferred separately with evidence. No execution authority changed.",
	};
	return ok(ctx, value, () => console.log(JSON.stringify(value, null, 2)));
}

export function workTaskContract(raw: string | undefined) {
	if (!raw) return {};
	const parsed = TaskContractTermsSchema.safeParse(
		parseObjectArgument(raw, "--task-contract"),
	);
	if (!parsed.success)
		throw new Error(
			"--task-contract requires complete task contract terms (version 2)",
		);
	return { taskContract: parsed.data };
}
