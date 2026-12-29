import { implement } from "@orpc/server";
import type { LessonTriggers } from "@tedix/api-contract/schemas/agent-session-lessons";
import { rulesContract } from "@tedix/api-contract/contracts/rules";
import { announceCommittedSupervisorChange } from "@tedix/db/core-store/work-change";
import { getMembersByAnyUserId } from "@tedix/db/queries/member-reads";
import { listRules } from "@tedix/db/queries/memory-graph/rules";
import {
	factReviewState,
	type FactMutationUpdates,
} from "@tedix/db/queries/memory-graph/fact-review";
import { OrganizationMemoryAdapter } from "@tedix/db/queries/memory-graph/memory-adapter";
import type { MemoryFact } from "@tedix/db/schema/memory-facts";
import { withOrg } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { withAuthorization } from "../orpc-authorization";
import {
	keepReplacedProposal,
	loadRule,
	resolveRuleCaller,
	ruleApproval,
	ruleAuthorUserId,
	ruleMetadataRecord,
	ruleProvenance,
	toRule,
} from "./rule-loaders";
import { settledRuleTexts } from "../../services/lesson-rules";

const os = implement(rulesContract).$context<BaseContext>().use(withAuth);

const create = os.create
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Personal writes require the owner; an agent's team changes wait for approval; approving or retiring a team rule requires an owner or admin in Tedix OS",
			},
			"mcp:memory.write",
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const who = await resolveRuleCaller(context);
		if (input.scope === "personal" && !who.userId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Personal rules require an authenticated person",
			);
		const id = crypto.randomUUID();
		const reviewStatus =
			input.scope === "personal" || who.admin ? "confirmed" : "pending";
		const adapter = new OrganizationMemoryAdapter(context.db, {
			organizationId: context.organizationId,
		});
		const { fact } = await adapter.create(
			{
				id,
				organizationId: context.organizationId,
				content: input.text,
				factType: "preference",
				topicKey: `learning-feed:written:${id}`,
				visibility: input.scope === "personal" ? "private" : "org",
				tediId: null,
				memoryScope: "org",
				status: "active",
				reviewStatus,
				usePolicy: rulePolicy(reviewStatus),
				source: "written-rule",
				metadata: {
					managedRule: {
						origin: "written",
						...(input.reason ? { reason: input.reason } : {}),
						...(input.source ? { source: input.source } : {}),
					},
					learningFeed: {
						authored: true,
						...(input.scope === "personal" ? { ownerUserId: who.userId! } : {}),
						scope: { repo: "general", harness: "general", topic: "general" },
						hoisted: true,
					},
					memoryLifecycle: {
						lastReview: { actorId: who.actor.actorId, authored: true },
						...(input.scope === "organization" && who.admin
							? { approval: personApproval(who, new Date().toISOString()) }
							: {}),
					},
				},
			},
			ruleProvenance(context, who.actor),
		);
		if (input.scope === "organization" && reviewStatus === "pending")
			announceCommittedSupervisorChange(context.organizationId, "approvals");
		return toRule(fact);
	});
const list = os.list
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"An active member reads team rules and only their own personal rules",
			},
			"mcp:memory.read",
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const who = await resolveRuleCaller(context);
		const rows = await listRules(
			context.db,
			{ organizationId: context.organizationId },
			who.userId,
			input,
		);
		return {
			rules: rows.slice(0, input.limit).map(toRule),
			nextOffset: rows.length > input.limit ? input.offset + input.limit : null,
		};
	});
const listPendingApprovals = os.listPendingApprovals
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only a current owner or admin in Tedix OS sees the team rule approval queue",
			},
			"mcp:memory.read",
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const who = await resolveRuleCaller(context);
		if (!who.admin)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"An owner or admin reviews pending team rules in Tedix OS",
			);
		const organizationId = context.organizationId;
		const rows = await listRules(context.db, { organizationId }, null, {
			...input,
			scope: "organization",
			state: "pending",
			excludeProposedChanges: true,
		});
		const page = rows.slice(0, input.limit).map((fact) => ({
			rule: toRule(fact),
			authorId: ruleAuthorUserId(fact),
		}));
		const people = await getMembersByAnyUserId(
			context.db,
			organizationId,
			page.flatMap(({ authorId }) => (authorId ? [authorId] : [])),
		);
		return {
			rules: page.map(({ rule, authorId }) => ({
				id: rule.id,
				text: rule.text,
				revision: rule.revision,
				authorName: authorId
					? people.get(authorId)?.name?.trim() || null
					: null,
			})),
			nextOffset: rows.length > input.limit ? input.offset + input.limit : null,
		};
	});
const get = os.get
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"An active member reads team rules and only their own personal rules",
			},
			"mcp:memory.read",
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const who = await resolveRuleCaller(context);
		return toRule(
			await loadRule(
				context,
				context.organizationId!,
				who.userId,
				input.ruleId,
			),
		);
	});

type RuleCaller = Awaited<ReturnType<typeof resolveRuleCaller>>;

/** `who.admin` is true only for a person in Tedix OS. */
function personApproval(who: RuleCaller, at: string) {
	return { actorId: who.actor.actorId, at, surface: "tedix_os" };
}

async function saveRule(
	context: BaseContext,
	who: RuleCaller,
	fact: MemoryFact,
	updates: FactMutationUpdates,
	writtenAt = new Date().toISOString(),
) {
	const adapter = new OrganizationMemoryAdapter(context.db, {
		organizationId: context.organizationId!,
	});
	const kept = keepReplacedProposal(fact, updates, writtenAt);
	await adapter.write(
		{
			key: fact.id,
			value: kept.content ?? fact.content,
			provenance: ruleProvenance(context, who.actor),
			review: factReviewState(kept.reviewStatus ?? fact.reviewStatus),
			writtenAt,
		},
		{ fact, updates: kept },
	);
	const saved = toRule(
		await loadRule(context, context.organizationId!, who.userId, fact.id),
	);
	if (
		saved.scope === "organization" &&
		(fact.reviewStatus === "pending" || saved.state === "pending")
	)
		announceCommittedSupervisorChange(context.organizationId!, "approvals");
	return saved;
}

/** New triggers for a team rule in use wait beside any text that already waits. */
export function proposeRuleTriggers(
	context: BaseContext,
	who: RuleCaller,
	fact: MemoryFact,
	triggers: LessonTriggers,
) {
	const managed = ruleMetadataRecord(fact.metadata?.managedRule);
	return saveRule(context, who, fact, {
		updatedAt: fact.updatedAt,
		metadata: {
			...fact.metadata,
			managedRule: {
				...managed,
				origin: managed.origin === "written" ? "written" : "mined",
				proposal: { ...ruleMetadataRecord(managed.proposal), triggers },
			},
		},
	});
}

/** Only an approved rule may be used; one that waits is left out of memory. */
const rulePolicy = (reviewStatus: string) =>
	reviewStatus === "confirmed"
		? ("can_use_as_instruction" as const)
		: ("do_not_inject_automatically" as const);

async function change(
	context: BaseContext,
	input: {
		ruleId: string;
		expectedRevision: number;
		reason?: string;
		text?: string;
		source?: string;
	},
	operation: "update" | "retire" | "restore" | "approve",
) {
	const who = await resolveRuleCaller(context);
	const fact = await loadRule(
		context,
		context.organizationId!,
		who.userId,
		input.ruleId,
	);
	const rule = toRule(fact);
	if (rule.revision !== input.expectedRevision)
		throw createError(
			ErrorCodes.CONFLICT,
			"Rule changed; read it again before editing",
		);
	const team = rule.scope === "organization";
	if (
		(operation === "approve" && !(team && who.admin)) ||
		(operation === "retire" && team && !who.admin)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			`An owner or admin ${operation}s a team rule in Tedix OS`,
		);
	if ((operation === "restore") !== (rule.state === "retired"))
		throw createError(
			ErrorCodes.CONFLICT,
			"Restore a retired rule before changing it",
		);
	if (
		operation === "approve" &&
		rule.state !== "pending" &&
		!rule.proposal &&
		!rule.held
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"Only a pending rule, a held rule or a proposed change can be approved",
		);
	const feed = ruleMetadataRecord(fact.metadata?.learningFeed);
	const { proposal: _proposal, ...managed } = ruleMetadataRecord(
		fact.metadata?.managedRule,
	);
	// An owner or admin retired it, or decided on it before it was archived.
	// One that waited until the clean-up archived it was never decided on, though
	// an agent that wrote or reworded it left a review record.
	const decided =
		feed.retired === true ||
		(fact.reviewStatus !== "pending" &&
			ruleMetadataRecord(fact.metadata?.memoryLifecycle).lastReview !==
				undefined);
	const origin = managed.origin === "written" ? "written" : "mined";
	const now = new Date().toISOString();
	const save = (updates: FactMutationUpdates) =>
		saveRule(context, who, fact, updates, now);
	const { approval: _approval, ...previousLifecycle } = ruleMetadataRecord(
		fact.metadata?.memoryLifecycle,
	);
	// Retiring keeps who approved the rule; new text needs a new approval.
	const approval = !team
		? null
		: operation === "retire"
			? ruleApproval(fact)
			: who.admin
				? personApproval(who, now)
				: null;
	const lifecycle = {
		...previousLifecycle,
		...(approval ? { approval } : {}),
		lastReview: {
			actorId: who.actor.actorId,
			operation,
			at: now,
			archived: operation === "retire",
		},
	};
	const triggers = rule.proposal?.triggers;
	const current = input.text === fact.content;
	if (
		operation === "update" &&
		team &&
		rule.state === "active" &&
		(!who.admin || (current && rule.proposal))
	)
		// Record the proposal revision without changing the delivered rule's rank.
		return save({
			updatedAt: fact.updatedAt,
			metadata: {
				...fact.metadata,
				managedRule: {
					...managed,
					origin,
					...(current
						? {}
						: {
								proposal: {
									...(triggers ? { triggers } : {}),
									text: input.text!,
									...(input.reason ? { reason: input.reason } : {}),
									...(input.source ? { source: input.source } : {}),
								},
							}),
				},
				// Keeping the text in use is an owner's or admin's decision on it.
				...(who.admin ? { memoryLifecycle: lifecycle } : {}),
			},
		});
	const accepted = operation === "approve" ? rule.proposal : null;
	if (
		accepted?.triggers &&
		accepted.text === fact.content &&
		rule.state === "active"
	)
		// Only when the rule is shown changes; its text and evidence stay.
		return save({
			metadata: {
				...fact.metadata,
				managedRule: { ...managed, origin },
				learningFeed: { ...feed, triggers: accepted.triggers },
				memoryLifecycle: lifecycle,
			},
		});
	// Approving a held rule confirms its own text, which needs no evidence after.
	const text =
		accepted?.text ??
		input.text ??
		(operation === "approve" && rule.held ? fact.content : undefined);
	const reason = input.reason ?? accepted?.reason;
	const source = input.source ?? accepted?.source;
	const updates: FactMutationUpdates = {
		metadata: {
			...fact.metadata,
			managedRule: {
				...managed,
				origin,
				...(reason ? { reason } : {}),
				...(source ? { source } : {}),
				// A person's own new text does not decide the waiting triggers.
				...(operation === "update" && triggers
					? { proposal: { triggers } }
					: {}),
			},
			learningFeed: {
				...feed,
				...(accepted?.triggers ? { triggers: accepted.triggers } : {}),
				autoConfirmed: false,
				...(operation === "retire"
					? { retired: true }
					: operation === "restore" && decided
						? {
								retired: false,
								// Mining keeps to what was retired, whatever the text
								// becomes before an owner or admin approves it again.
								retiredTexts: settledRuleTexts(fact),
							}
						: {}),
			},
			memoryLifecycle: lifecycle,
		},
	};
	if (operation === "retire") updates.archivedAt = now;
	else {
		updates.archivedAt = null;
		updates.reviewStatus =
			operation === "approve" || !team || who.admin ? "confirmed" : "pending";
		updates.status = "active";
		updates.usePolicy = rulePolicy(updates.reviewStatus);
		if (text !== undefined) {
			updates.content = text;
			// Agents read the summary first; it describes the previous text.
			if (text !== fact.content) updates.summary = null;
			// Explicit text is authoritative; the old miner's keyed rendering
			// describes the previous text and must not replace the new revision.
			const newFeed = ruleMetadataRecord(updates.metadata?.learningFeed);
			const { rules: _rules, ...authoredFeed } = newFeed;
			updates.metadata = {
				...updates.metadata,
				learningFeed: { ...authoredFeed, authored: true },
			};
		}
		// Evidence of the mined text must not hold text that is now confirmed:
		// memory search leaves held rules out. An unapproved edit stays held.
		const settled = ruleMetadataRecord(updates.metadata?.learningFeed);
		if (settled.authored === true && updates.reviewStatus === "confirmed") {
			const { evidence: _evidence, ...confirmedFeed } = settled;
			updates.metadata = { ...updates.metadata, learningFeed: confirmedFeed };
		}
	}
	return save(updates);
}
const update = os.update
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Personal writes require the owner; an agent's team changes wait for approval; approving or retiring a team rule requires an owner or admin in Tedix OS",
			},
			"mcp:memory.write",
		),
	)
	.use(withOrg)
	.handler(({ input, context }) => change(context, input, "update"));
const retire = os.retire
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Personal writes require the owner; an agent's team changes wait for approval; approving or retiring a team rule requires an owner or admin in Tedix OS",
			},
			"mcp:memory.write",
		),
	)
	.use(withOrg)
	.handler(({ input, context }) => change(context, input, "retire"));
const restore = os.restore
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Personal writes require the owner; an agent's team changes wait for approval; approving or retiring a team rule requires an owner or admin in Tedix OS",
			},
			"mcp:memory.write",
		),
	)
	.use(withOrg)
	.handler(({ input, context }) => change(context, input, "restore"));
const approve = os.approve
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Personal writes require the owner; an agent's team changes wait for approval; approving or retiring a team rule requires an owner or admin in Tedix OS",
			},
			"mcp:memory.write",
		),
	)
	.use(withOrg)
	.handler(({ input, context }) => change(context, input, "approve"));
export const rulesContractRouter = {
	create,
	list,
	listPendingApprovals,
	get,
	update,
	retire,
	restore,
	approve,
};
