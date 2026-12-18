import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	delegationKey,
	forgetDelegations,
	recordDelegation,
} from "./delegation-ledger";
import { green } from "./format-colors";
import { workTaskContract } from "./work-checkpoint";
import { postComment } from "./work-collaboration";
import {
	assertUnambiguousSession,
	mutationCallable,
	resolveAgentSession,
	withSession,
} from "./work-identity";
import {
	buildAcceptanceContract,
	resolveSettlementCommits,
} from "./work-settlement";
import { listWorkItems } from "./work-board-pages";
import { resolveWorkItemId } from "./work-item-id";
import { boardCall } from "./work-native";
import { assertCreateSelectors, workParentArgs } from "./work-create-args";
import { expiresToIso } from "./work-date";
import { getWorkItem } from "./work-item-read";
import { truncate } from "./work-format";
import { itemsFromList } from "./work-list-rows";
import { fail, ok } from "./work-output";
import type { WorkContext } from "./work";

const DELEGATION_EXPIRES = "14d";

/**
 * `tedix work delegate "<title>" --done-when "…" --via subagent|session`:
 * the lead session registers work it handed off as one accepted Work Item
 * (reused for the same lead, destination and parent), with the brief as a comment,
 * and remembers the id locally so its prompt context names it until settled.
 * `--done <id> --note "…"` records the outcome and completes the item.
 */
export async function workDelegate(
	ctx: WorkContext,
	title: string,
): Promise<number> {
	mutationCallable(ctx.work.as?.trim(), "work.create_work_items");
	const lead = resolveAgentSession(ctx.work.session);
	assertUnambiguousSession(lead);
	if (!lead || lead.derived || !delegationKey(lead.session))
		throw new Error(
			"work delegate needs the lead session's id: run it inside Claude Code or Codex, or pass --session <id>",
		);
	if (ctx.work.done?.trim()) return settleDelegation(ctx, lead.session);
	const t = title.trim();
	const via = ctx.work.via?.trim();
	const doneWhen = ctx.work.doneWhen?.trim();
	if (!t || !doneWhen || (via !== "subagent" && via !== "session"))
		throw new Error(
			'work delegate requires "<title>" --done-when "<what done looks like>" --via subagent|session',
		);
	assertCreateSelectors(ctx.work);
	const to = ctx.work.to?.trim() || undefined;
	const delegation = {
		via,
		...(to ? { to } : {}),
		leadSession: lead.session,
	};
	const parentArgs = await workParentArgs(ctx);
	const search = await listWorkItems(ctx, {
		titleContains: t.slice(0, 200),
		limit: 20,
		...(parentArgs.projectId ? { projectId: parentArgs.projectId } : {}),
	});
	if (search.error)
		return fail(
			ctx,
			search.error,
			`Could not search work items: ${search.error.message}`,
		);
	let existing: Record<string, unknown> | undefined;
	// Resolve rows omit metadata and parent identity. Read at most the 20 candidates.
	for (const row of itemsFromList(search.value).slice(0, 20)) {
		if (
			typeof row.id !== "string" ||
			String(row.title ?? "").toLowerCase() !== t.toLowerCase() ||
			(row.disposition !== "proposed" && row.disposition !== "accepted")
		)
			continue;
		const call = await getWorkItem(ctx, row.id);
		if (call.error)
			return fail(
				ctx,
				call.error,
				`Could not verify delegation ${row.id}: ${call.error.message}`,
			);
		const item =
			isRecord(call.value) && isRecord(call.value.workItem)
				? call.value.workItem
				: call.value;
		if (!isRecord(item) || item.id !== row.id)
			throw new Error("Invalid delegation Work record");
		const meta =
			isRecord(item.metadata) && isRecord(item.metadata.delegation)
				? item.metadata.delegation
				: undefined;
		if (
			String(item.title ?? "").toLowerCase() === t.toLowerCase() &&
			(item.disposition === "proposed" || item.disposition === "accepted") &&
			item.projectId === (parentArgs.projectId ?? null) &&
			item.parentWorkItemId === (parentArgs.parentWorkItemId ?? null) &&
			meta?.leadSession === lead.session &&
			meta.via === via &&
			(meta.to ?? undefined) === to
		) {
			existing = item;
			break;
		}
	}
	let id = typeof existing?.id === "string" ? existing.id : "";
	let disposition = String(existing?.disposition ?? "proposed");
	if (!id) {
		const { objective, workClass } = ctx.work;
		const created = await boardCall(
			ctx,
			"work.create_work_items",
			withSession(ctx, {
				title: t,
				...workTaskContract(ctx.work.taskContract),
				description: `Delegated by lead session ${lead.session} via ${via}${to ? ` to ${to}` : ""}.\n\nDone when: ${doneWhen}`,
				...(ctx.work.kind ? { workKind: ctx.work.kind } : {}),
				// A project carries its own purpose; an unparented delegation is a
				// time-bounded maintenance exception unless told otherwise.
				...(objective
					? { objectiveId: objective.trim() }
					: workClass || (!parentArgs.projectId && !parentArgs.parentWorkItemId)
						? {
								workClass: workClass ?? "maintenance",
								purposeExceptionExpiresAt: expiresToIso(
									ctx.work.expires ?? DELEGATION_EXPIRES,
								),
							}
						: {}),
				...parentArgs,
				metadata: { delegation },
			}),
		);
		if (created.error)
			return fail(
				ctx,
				created.error,
				`Could not create the delegation: ${created.error.message}`,
			);
		const item = isRecord(created.value)
			? isRecord(created.value.workItem)
				? created.value.workItem
				: created.value
			: {};
		id = typeof item.id === "string" ? item.id : "";
		disposition = String(item.disposition ?? "proposed");
		if (!id)
			return fail(
				ctx,
				{ code: "MISSING_ID", message: "create returned no id" },
				"Could not create the delegation: the board returned no id.",
			);
	}
	if (disposition === "proposed") {
		const accepted = await boardCall(ctx, "work.accept_work_item", {
			id,
			acceptanceContract: {
				...buildAcceptanceContract(doneWhen),
				...workTaskContract(ctx.work.taskContract),
			},
		});
		if (accepted.error)
			return fail(
				ctx,
				accepted.error,
				`Created ${id} but could not accept it: ${accepted.error.message}`,
			);
	}
	const brief = await postComment(
		ctx,
		id,
		`Delegation brief (via ${via}${to ? ` → ${to}` : ""}; lead session ${lead.session}): ${t}\nDone when: ${doneWhen}\nSettle with: tedix work delegate --done ${id} --note "<outcome and evidence>"`,
		{ delegation },
	);
	if (brief.error)
		return fail(
			ctx,
			brief.error,
			`Could not comment the brief on ${id}: ${brief.error.message}`,
		);
	recordDelegation(process.env, lead.session, {
		id,
		title: t,
		via,
		...(to ? { to } : {}),
		workspace: ctx.workspace,
		createdAt: new Date().toISOString(),
	});
	const reused = Boolean(existing);
	return ok(ctx, { id, reused, via, ...(to ? { to } : {}) }, () =>
		console.log(
			`${green(reused ? "Reused" : "Delegated", ctx.color)} ${id}  via ${via}${to ? ` → ${to}` : ""}  ${truncate(t, 60)}`,
		),
	);
}

async function settleDelegation(
	ctx: WorkContext,
	leadSession: string,
): Promise<number> {
	const id = await resolveWorkItemId(ctx, ctx.work.done!.trim());
	const detail = await getWorkItem(ctx, id);
	if (detail.error)
		return fail(
			ctx,
			detail.error,
			`Could not verify delegation ${id}: ${detail.error.message}`,
		);
	const item =
		isRecord(detail.value) && isRecord(detail.value.workItem)
			? detail.value.workItem
			: detail.value;
	const meta =
		isRecord(item) &&
		isRecord(item.metadata) &&
		isRecord(item.metadata.delegation)
			? item.metadata.delegation
			: undefined;
	if (!isRecord(item) || item.id !== id || meta?.leadSession !== leadSession)
		throw new Error(
			"Only the originating lead session can settle this delegation",
		);
	if (item.disposition === "completed" || item.disposition === "cancelled") {
		forgetDelegations(process.env, leadSession, [id]);
		return ok(ctx, detail.value, () =>
			console.log(`Delegation ${id} is already ${item.disposition}.`),
		);
	}
	const note = ctx.work.note?.trim();
	if (!note)
		throw new Error(
			'work delegate --done <id> requires --note "<outcome and evidence>"',
		);
	const commits = resolveSettlementCommits(ctx.work.commit);
	const comment = await postComment(ctx, id, `Delegation settled: ${note}`, {
		delegation: { settled: true },
		...(commits ? { settlement: { mode: "commit", commitShas: commits } } : {}),
	});
	if (comment.error)
		return fail(
			ctx,
			comment.error,
			`Could not record the outcome on ${id}: ${comment.error.message}`,
		);
	const call = await boardCall(ctx, "work.complete_work_item", { id });
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Recorded the outcome on ${id} but could not complete it: ${call.error.message}`,
		);
	forgetDelegations(process.env, leadSession, [id]);
	return ok(ctx, call.value, () =>
		console.log(`${green("Settled delegation", ctx.color)} ${id}.`),
	);
}
