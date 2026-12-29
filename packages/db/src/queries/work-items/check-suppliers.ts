import { jsonRead } from "../../core-store/pg-sql";
import { workAttempts, workItems } from "../../schema-pg/tables/work";
import { externalAgentPrincipals } from "../../schema-pg/tables/external-agents";
import { organizationMembers } from "../../schema-pg/tables/access";
import { users } from "../../schema-pg/tables/organizations";
import { tedis } from "../../schema-pg/tables/tedis";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import {
	and,
	desc,
	eq,
	gt,
	inArray,
	isNull,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import { MACHINE_CALL_REF_PREFIX } from "@tedix/api-contract/schemas/machine-constants";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { workCompletionNeedsCheckNote } from "@tedix/api-contract/schemas/work-item-detail";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { toJsonRecord } from "../../utils/json";
import type { DbQueryClient } from "../../query-client";
import { type WorkItem } from "../../schema/work-items";
import { ownerLeadAgentId } from "./approval-actors";
import { closedRequestNote } from "./closed-work-requests";
import { checkPrerequisiteDecisionClass } from "./run-block";
import { textOf } from "./review-verification";
import { ACTIVE_ATTEMPT_STATES } from "./factory-state";

/** Who can supply what a Check lacks, as the Check itself named it. */
export type CheckSupplier = {
	/** `person` only when no agent may do it: sign-in, consent, money, a decision. */
	kind: "person" | "agent" | "runner";
	name: string;
};

type RequestTarget = { type: "user" | "tedi" | "external_agent"; id: string };

export function checkSupplierOf(value: unknown): CheckSupplier | undefined {
	if (!isRecord(value)) return;
	const { kind } = value;
	const name = textOf(value.name, 200);
	return name && (kind === "person" || kind === "agent" || kind === "runner")
		? { kind, name }
		: undefined;
}

/** Only wake a tedi entrusted with this Work. A supplier description is
 * not permission to send project evidence to another owner's agent. */
export async function checkHelpTarget(
	db: DbQueryClient,
	item: Pick<
		WorkItem,
		| "orgId"
		| "accountableOwnerType"
		| "accountableOwnerId"
		| "stewardType"
		| "stewardId"
	>,
	name?: string,
) {
	const owner = item.accountableOwnerId;
	if (
		!owner ||
		(item.accountableOwnerType !== "user" &&
			item.accountableOwnerType !== "tedi")
	)
		return null;
	const steward = item.stewardType === "tedi" ? item.stewardId : null;
	const candidates = await db
		.select({
			id: tedis.id,
			name: tedis.name,
			slug: tedis.slug,
			status: tedis.status,
			retiredAt: tedis.retiredAt,
		})
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, item.orgId),
				item.accountableOwnerType === "tedi"
					? eq(tedis.id, owner)
					: steward
						? sql`(${tedis.id} = ${steward} OR ${tedis.ownerUserId} = ${owner})`
						: eq(tedis.ownerUserId, owner),
			),
		);
	const key = name?.trim().toLowerCase();
	const active = (t: (typeof candidates)[number]) =>
		t.status === "active" && !t.retiredAt;
	const eligible = candidates.filter(active);
	const named = candidates.filter(
		(t) => t.slug.toLowerCase() === key || t.name.toLowerCase() === key,
	);
	const chosen = named.length
		? named.length === 1
			? named.find(active)
			: null
		: (eligible.find((t) => t.id === steward) ??
			(eligible.length === 1 ? eligible[0] : null));
	return chosen ? { type: "tedi" as const, id: chosen.id } : null;
}

/**
 * Who is running handed-in Work right now. Evidence after hand-in is accepted
 * only from such an Attempt, or from a person who is the accountable owner;
 * a settled run can no longer add it.
 */
async function activeExecutor(
	db: DbQueryClient,
	work: Pick<WorkItem, "orgId" | "id">,
	at: string,
): Promise<{ type: "tedi" | "external_agent"; id: string } | null> {
	const [row] = await db
		.select({
			type: workAttempts.executorType,
			id: workAttempts.executorId,
		})
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, work.orgId),
				eq(workAttempts.workItemId, work.id),
				inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
				or(isNull(workAttempts.expiresAt), gt(workAttempts.expiresAt, at)),
			),
		)
		.orderBy(desc(workAttempts.attemptNumber))
		.limit(1);
	return (row?.type === "tedi" || row?.type === "external_agent") &&
		(await canBeAsked(db, work.orgId, { type: row.type, id: row.id }))
		? { type: row.type, id: row.id }
		: null;
}

/** The agent whose Attempt handed in the Work knows its turns and receipts. */
async function deliveringAgent(
	db: DbQueryClient,
	work: Pick<WorkItem, "orgId" | "id">,
) {
	const [row] = await db
		.select({ type: workAttempts.executorType, id: workAttempts.executorId })
		.from(workAttempts)
		.innerJoin(
			workItems,
			and(
				eq(workItems.orgId, workAttempts.orgId),
				eq(workItems.id, workAttempts.workItemId),
				eq(workItems.handedInAttemptId, workAttempts.id),
			),
		)
		.where(
			and(
				eq(workAttempts.orgId, work.orgId),
				eq(workAttempts.workItemId, work.id),
			),
		)
		.limit(1);
	return (row?.type === "tedi" || row?.type === "external_agent") &&
		(await canBeAsked(db, work.orgId, { type: row.type, id: row.id }))
		? { type: row.type, id: row.id }
		: null;
}

/**
 * The agent asked for what a Check lacks: a run still on the Work, the agent
 * that delivered it, a trusted tedi, then the owner's lead agent, which can
 * hand it to an executor with the ability. Null when there is no such agent;
 * a person is never asked for it.
 */
export async function checkEvidenceAgent(
	db: DbQueryClient,
	params: {
		check: Parameters<typeof checkHelpTarget>[1];
		/** The checked Work; null when a runner, not its author, must supply it. */
		workId: string | null;
		name?: string;
		at: string;
	},
): Promise<{
	target: { type: "tedi" | "external_agent"; id: string } | null;
	/** Its running Attempt can still add the evidence itself. */
	running: boolean;
}> {
	const { check, workId, name, at } = params;
	const work = workId ? { orgId: check.orgId, id: workId } : null;
	const running = work ? await activeExecutor(db, work, at) : null;
	if (running) return { target: running, running: true };
	const target =
		(work ? await deliveringAgent(db, work) : null) ??
		(await checkHelpTarget(db, check, name));
	if (target) return { target, running: false };
	const lead =
		check.accountableOwnerType === "user" && check.accountableOwnerId
			? await ownerLeadAgentId(db, check.orgId, check.accountableOwnerId)
			: null;
	return {
		target: lead ? { type: "external_agent", id: lead } : null,
		running: false,
	};
}

/**
 * Whether a request may name this recipient. The database refuses any other,
 * and that refusal would fail the whole Check settlement.
 */
async function canBeAsked(
	db: DbQueryClient,
	orgId: string,
	target: RequestTarget,
) {
	const rows =
		target.type === "user"
			? await db
					.select({ id: organizationMembers.userId })
					.from(organizationMembers)
					.where(
						and(
							eq(organizationMembers.organizationId, orgId),
							eq(organizationMembers.userId, target.id),
							eq(organizationMembers.status, "active"),
						),
					)
			: target.type === "tedi"
				? await db
						.select({ id: tedis.id })
						.from(tedis)
						.where(
							and(
								eq(tedis.organizationId, orgId),
								eq(tedis.id, target.id),
								eq(tedis.status, "active"),
								isNull(tedis.retiredAt),
							),
						)
				: await db
						.select({ id: externalAgentPrincipals.id })
						.from(externalAgentPrincipals)
						.where(
							and(
								eq(externalAgentPrincipals.organizationId, orgId),
								eq(externalAgentPrincipals.id, target.id),
								eq(externalAgentPrincipals.status, "active"),
							),
						);
	return rows.length > 0;
}

/**
 * The Work link, the evidence type and how this recipient can add it. It asks
 * for a reference only, so no chat or log text is copied into the Work.
 */
export function evidenceRequestNote(params: {
	workItemId: string;
	missing: string;
	/** The recipient's running Attempt can add it; others can only reply. */
	attaches: boolean;
}) {
	const { workItemId, missing, attaches } = params;
	const form = missing.includes(MACHINE_CALL_REF_PREFIX)
		? ` as ${MACHINE_CALL_REF_PREFIX}<call id>`
		: "";
	const how = attaches
		? `Add it under your active Attempt: \`tedix work submit-evidence ${workItemId} --claim-key verification --evidence-kind test_report --evidence <reference>\`, then reply to this request so the Check runs again.`
		: "Reply to this request with the reference.";
	return `Work: /work/items/${workItemId}\nEvidence type: claim "verification", kind "test_report", with a reference${form}. Give an ID or link; do not copy chat messages into the Work.\n${how}`;
}

/** The name people know a request's recipient by. */
export async function requestTargetName(
	db: DbQueryClient,
	orgId: string,
	target: RequestTarget,
) {
	const [row] =
		target.type === "user"
			? await db
					.select({ name: users.name })
					.from(users)
					.where(eq(users.id, target.id))
			: target.type === "tedi"
				? await db
						.select({ name: tedis.name })
						.from(tedis)
						.where(
							and(eq(tedis.organizationId, orgId), eq(tedis.id, target.id)),
						)
				: await db
						.select({ name: externalAgentPrincipals.displayName })
						.from(externalAgentPrincipals)
						.where(
							and(
								eq(externalAgentPrincipals.organizationId, orgId),
								eq(externalAgentPrincipals.id, target.id),
							),
						);
	return (
		row?.name?.trim() ||
		(target.type === "user" ? "the Work's owner" : "the verification delegate")
	);
}

/** Two verdicts name the same missing thing when their words match. */
export const missingKey = (missing: string) =>
	missing
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim()
		.slice(0, 500);

/**
 * What this Check already asked. An open request for the same thing from the
 * same recipient is used again; any other open one is `outdated`, so a Check
 * never has two questions open. `answeredAt` is set when the recipient already
 * answered for this same thing and the Check still could not confirm it.
 */
export async function priorCheckRequests(
	db: DbQueryClient,
	check: Pick<WorkItem, "orgId" | "id">,
	target: RequestTarget | null,
	missing: string,
) {
	const requests = workInteractions;
	const rows = await db
		.select({
			id: requests.id,
			orgId: requests.orgId,
			workItemId: requests.workItemId,
			subject: requests.subject,
			version: requests.version,
			status: requests.status,
			targetType: requests.targetType,
			targetId: requests.targetId,
			resolvedAt: requests.resolvedAt,
			missing: sql<string | null>`${jsonRead(requests.metadata, [
				"missing",
			])}`.as("request_missing"),
		})
		.from(requests)
		.where(
			and(
				eq(requests.orgId, check.orgId),
				eq(requests.workItemId, check.id),
				eq(requests.creatorType, "system"),
				inArray(requests.status, ["open", "resolved"]),
				sql`${jsonRead(requests.metadata, ["source"])} = 'work-run-block'`,
			),
		)
		.orderBy(desc(requests.createdAt), desc(requests.id))
		.limit(20);
	const same = (row: (typeof rows)[number]) =>
		!!target &&
		row.targetType === target.type &&
		row.targetId === target.id &&
		row.missing === missingKey(missing);
	const open = rows.filter((row) => row.status === "open");
	const reuse = open.find(same);
	return {
		openId: reuse?.id ?? null,
		outdated: open.filter((row) => row !== reuse),
		answeredAt:
			rows.find((row) => row.status === "resolved" && same(row))?.resolvedAt ??
			null,
	};
}

export type PriorCheckRequest = Awaited<
	ReturnType<typeof priorCheckRequests>
>["outdated"][number];

/** Names who can supply the missing thing, and who was asked when that differs. */
export function supplierDetail(params: {
	supplier: string;
	asked: string | null;
	missing: string;
}) {
	const { supplier, asked, missing } = params;
	return `Waiting for ${supplier}${
		!asked
			? " (nobody is set up to be asked)"
			: supplier === asked
				? ""
				: ` (asked ${asked})`
	}: ${missing.slice(0, 900)}`;
}

/** Close a question the Check no longer asks. Nobody's answer is recorded. */
export function withdrawCheckRequest(
	db: DbQueryClient,
	row: PriorCheckRequest,
	at: string,
	after: SQL,
) {
	const requests = workInteractions;
	const fence = crypto.randomUUID();
	return [
		db
			.update(requests)
			.set({
				status: "cancelled",
				cancelledAt: at,
				resolutionFence: fence,
				version: sql`${requests.version} + 1`,
			})
			.where(
				and(
					eq(requests.orgId, row.orgId),
					eq(requests.id, row.id),
					eq(requests.version, row.version),
					eq(requests.status, "open"),
					after,
				),
			),
		closedRequestNote(db, {
			row,
			reason: "The Check ran again and its question changed.",
			metadata: { cause: "check_question_changed", answered: false },
			now: at,
			closed: eq(requests.resolutionFence, fence),
		}),
	];
}

/** The owner's one card: provide it, accept without that proof, or send it back. */
export function ownerCheckDecision(params: {
	check: Pick<WorkItem, "id">;
	parent: WorkItem;
	missing: string;
	supplier: string;
}): { subject: string; metadata: Record<string, JsonValue> } {
	const { check, parent, missing } = params;
	const effect = (action: "accept" | "send_back") => ({
		kind: "settle_waiting_check" as const,
		workItemId: check.id,
		action,
	});
	const subject = `The Check of “${parent.title.slice(0, 300)}” needs you`;
	const decision = DecisionEnvelopeSchema.parse({
		version: 1,
		kind: "decision",
		classId: checkPrerequisiteDecisionClass,
		proposal: subject,
		whyNow: `The Check could not confirm the result. Missing: ${missing}`.slice(
			0,
			2000,
		),
		recommendation: `Provide it if you can; the Check then runs again. It can come from: ${params.supplier}.`,
		reversibility: "two_way",
		tasteOrStrategy: true,
		blastRadius: "Only this Work and its Check.",
		confidence: null,
		costOfWaiting: "The Work stays open and its Check does not run.",
		reasoning:
			"The Check said that only a person can supply this. Agents and runners were not able to.",
		options: [
			{
				id: "provided",
				label: "I provided it",
				intent: "approve",
				consequence: "The Check runs again and looks for it.",
				cost: "One more Check run.",
			},
			// Critical and destructive Work never completes without its Check.
			...(workCompletionNeedsCheckNote(parent)
				? [
						{
							id: "accept",
							label: "Accept without this proof",
							intent: "approve",
							consequence: "Completes the Work and closes its Check.",
							cost: "Nobody has confirmed this part of the result.",
							effect: effect("accept"),
						},
					]
				: []),
			{
				id: "send-back",
				label: "Send it back",
				intent: "reject",
				consequence:
					"Reopens the Work for another run and closes this Check. The next result gets a new Check.",
				cost: "Another run of the Work.",
				effect: effect("send_back"),
			},
			{
				id: "later",
				label: "Later",
				intent: "later",
				consequence: "Keeps this card; the Check waits.",
				cost: "The Work stays open.",
			},
		],
	});
	return {
		subject,
		metadata: toJsonRecord({ checkPrerequisite: true, decisionDeck: decision }),
	};
}
