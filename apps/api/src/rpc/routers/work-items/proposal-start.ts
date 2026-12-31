import { baseErrorConstructors } from "@tedix/api-contract/errors";
/**
 * Start an accepted Work proposal according to its kind: delegate the new
 * Work to a tedi in a chat of the member, plan a factory for the member to switch on, or
 * draft a document. Every path reuses an existing procedure; a deterministic
 * Work Item comment latches the start, so a retried or concurrent accept
 * never starts anything twice.
 */
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { ProposalStart } from "@tedix/api-contract/schemas/work-proposals";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { call, ORPCError } from "@orpc/server";
import {
	addWorkItemCommentIfAbsent,
	getWorkItemCommentById,
} from "@tedix/db/queries/work-items/comments";
import { acceptWorkItem } from "@tedix/db/queries/work-items/work-item-accept";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import { CLIENT_ERROR_CODES, type BaseContext } from "../../orpc";
import { osLink, proposalTedi, seededUuid } from "./proposal-start-helpers";

export { proposalTedi };

export type ProposalStartReceipt = {
	kind: ProposalStart["kind"];
	status: "started" | "planned" | "drafted" | "failed";
	/** One line for the inbox and chat. */
	summary: string;
	/** Path in Tedix OS, e.g. /work/items/<id>. */
	link: string;
	workItemId: string;
	tediId?: string;
	tediName?: string;
	homeRunId?: string;
	/** The chat the run reports in, as /chat opens it. */
	conversationId?: string;
	runStatus?: string;
	outputId?: string;
	command?: string;
	error?: string;
};

type WorkActor = Parameters<typeof acceptWorkItem>[1]["actor"];

/** The procedures a start reuses; tests replace them. */
export type ProposalStartActions = {
	delegate(
		context: BaseContext,
		input: {
			organizationId: string;
			title: string;
			brief: string;
			content: string;
			tediId: string;
			idempotencyKey: string;
			workItemId: string;
		},
	): Promise<{
		runId: string;
		status: string;
		conversationId: string | null;
	}>;
	planFactory(
		context: BaseContext,
		input: { goal: string; name?: string; ownerTedi: string },
	): Promise<{ name: string; slug: string; cron: string; status: string }>;
	createDocument(
		context: BaseContext,
		input: {
			title: string;
			workspaceId?: string;
			blocks: Array<
				| { type: "heading"; level: number; text: string }
				| { type: "paragraph"; text: string }
			>;
		},
	): Promise<{ outputId: string }>;
};

const defaultActions: ProposalStartActions = {
	async delegate(context, input) {
		const userId = context.authType === "user" ? context.user?.sub : undefined;
		if (!userId)
			throw baseErrorConstructors.FORBIDDEN({
				message: "a signed-in member has to start it",
			});
		const [{ ensureDefaultOsWorkspace }, { startTediRunInChat }] =
			await Promise.all([
				import("../../../services/os-default-workspace"),
				import("../../../services/workspace-tedi-run"),
			]);
		const { organizationId } = input;
		// The member's own chats, where a new chat of theirs goes too.
		const workspace = await ensureDefaultOsWorkspace(context.db, {
			organizationId,
			ownerUserId: userId,
			createdByKind: "user",
			createdById: userId,
			defaultChats: true,
		});
		if (!workspace)
			throw baseErrorConstructors.CONFLICT({
				message: "your private chats could not be opened",
			});
		return startTediRunInChat(context, {
			organizationId,
			workspaceId: workspace.id,
			userId,
			tediId: input.tediId,
			workItemId: input.workItemId,
			title: input.title,
			text: input.brief,
			content: input.content,
			idempotencyKey: input.idempotencyKey,
			metadata: { source: "workProposal.accepted" },
		});
	},
	async planFactory(context, input) {
		const { createFactoryProcedure } = await import("../project-factories");
		const result = await call(
			createFactoryProcedure,
			{
				goal: input.goal,
				...(input.name ? { name: input.name } : {}),
				ownerTedi: input.ownerTedi,
				cadence: "daily",
				template: "report",
				maxProposals: 3,
				dryRun: true,
			},
			{ context },
		);
		return {
			name: result.name,
			slug: result.slug,
			cron: result.cron,
			status: result.status,
		};
	},
	async createDocument(context, input) {
		const { outputsCreate } = await import("../os-output-content-writes");
		const result = await call(
			outputsCreate,
			{
				kind: "document",
				title: input.title,
				...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
				content: { kind: "document", blocks: input.blocks },
				note: "Drafted when you accepted a Tedix proposal.",
			},
			{ context },
		);
		return { outputId: result.output.id };
	},
};

let activeActions = defaultActions;

/** The procedures a start reuses, including any a test installed. */
export function proposalStartActions(): ProposalStartActions {
	return activeActions;
}

export const proposalStartTestHooks = {
	use(actions: ProposalStartActions) {
		activeActions = actions;
	},
	reset() {
		activeActions = defaultActions;
	},
};

const quote = (text: string) => `"${text.replace(/["\\]/g, "\\$&")}"`;

/** What tells one start of a task apart from another. */
function startKey(input: {
	occurrence?: { day: string };
	reopenedVersion?: number;
}) {
	return `${input.occurrence ? `:${input.occurrence.day}` : ""}${
		input.reopenedVersion ? `:reopened-${input.reopenedVersion}` : ""
	}`;
}

async function run(
	context: BaseContext,
	input: {
		orgId: string;
		workItem: { id: string; title: string };
		start: ProposalStart;
		responder: WorkActor;
		acceptedVersion?: number;
		occurrence?: { day: string; rule: string };
		reopenedVersion?: number;
		refusal?: string;
	},
): Promise<ProposalStartReceipt> {
	const { orgId, workItem, start, occurrence } = input;
	if (input.refusal)
		throw baseErrorConstructors.CONFLICT({ message: input.refusal });
	const itemLink = `/work/items/${workItem.id}`;
	const base = { kind: start.kind, workItemId: workItem.id };
	if (start.kind === "delegate") {
		const acceptingUserId =
			input.acceptedVersion === undefined ? undefined : context.user?.sub;
		const tedi = await proposalTedi(
			context,
			orgId,
			start.tedi,
			acceptingUserId,
		);
		if (!tedi)
			throw baseErrorConstructors.CONFLICT({
				message:
					acceptingUserId && start.tedi
						? "the assigned tedi is no longer available to you"
						: "this organization has no tedi to hand the work to",
			});
		// A delegated attempt needs accepted Work; the member just accepted it.
		const current = await getWorkItemById(context.db, workItem.id, orgId);
		if (
			input.acceptedVersion !== undefined &&
			(current?.disposition !== "accepted" ||
				current.version !== input.acceptedVersion)
		)
			throw baseErrorConstructors.CONFLICT({
				message: "the task changed after acceptance",
			});
		// The member who said yes answers for the work when the proposal named
		// nobody; acceptance refuses work without an accountable owner.
		if (
			current?.disposition === "proposed" &&
			!current.accountableOwnerId &&
			(input.responder.type === "user" || input.responder.type === "tedi")
		)
			await updateWorkItemSpecification(context.db, {
				orgId,
				workItemId: workItem.id,
				actor: input.responder,
				accountableOwnerType: input.responder.type,
				accountableOwnerId: input.responder.id,
				expectedWorkItemVersion: current.version,
			});
		if (current?.disposition === "proposed")
			await acceptWorkItem(context.db, {
				orgId,
				workItemId: workItem.id,
				acceptanceContract: {
					version: 1,
					doneLooksLike: `${tedi.name} finished "${workItem.title}" and settled its attempt with evidence of the result.`,
				},
				actor: input.responder,
				acceptedAt: new Date().toISOString(),
			});
		const result = await activeActions.delegate(context, {
			organizationId: orgId,
			title: workItem.title,
			brief: start.brief,
			content: [
				start.brief,
				"",
				input.acceptedVersion === undefined
					? `This is Work Item "${workItem.title}" (${workItem.id}); the member accepted it from their Tedix inbox. Do the first step now, then settle the attempt with what you did and the evidence.`
					: `This is Work Item "${workItem.title}" (${workItem.id}). ${
							occurrence
								? `It repeats (${occurrence.rule}), and this is the run for ${occurrence.day}. Do it afresh; earlier runs are tasks of their own.`
								: "The member accepted it in Tedix."
						} Carry out the task and report the result, with links to anything you made.`,
			].join("\n"),
			tediId: tedi.id,
			idempotencyKey: await seededUuid(
				`work-proposal-start:${workItem.id}${startKey(input)}`,
			),
			workItemId: workItem.id,
		});
		const waiting = result.status === "requires_approval";
		const failed = result.status === "failed";
		return {
			...base,
			status: failed ? "failed" : "started",
			summary: failed
				? `Created "${workItem.title}", but handing it to ${tedi.name} failed.`
				: waiting
					? `Created "${workItem.title}" and asked ${tedi.name} to start; it is waiting for your approval.`
					: `Started: ${tedi.name} is working on "${workItem.title}".`,
			link: result.conversationId
				? `/chat?conversation=${encodeURIComponent(result.conversationId)}`
				: itemLink,
			tediId: tedi.id,
			tediName: tedi.name,
			homeRunId: result.runId,
			...(result.conversationId
				? { conversationId: result.conversationId }
				: {}),
			runStatus: result.status,
		};
	}
	if (start.kind === "factory") {
		const tedi = await proposalTedi(context, orgId, undefined);
		const plan = await activeActions.planFactory(context, {
			goal: start.brief,
			...(start.name ? { name: start.name } : {}),
			ownerTedi: tedi?.id ?? "default",
		});
		const command = `tedix factory create --goal ${quote(start.brief)} --name ${quote(plan.name)}`;
		return {
			...base,
			status: "planned",
			summary: `Planned the factory "${plan.name}" (${plan.cron}); nothing runs until you switch it on with: ${command}`,
			link: itemLink,
			command,
			...(tedi ? { tediId: tedi.id, tediName: tedi.name } : {}),
		};
	}
	const made = await activeActions.createDocument(context, {
		title: workItem.title.slice(0, 120),
		...(start.workspaceId ? { workspaceId: start.workspaceId } : {}),
		blocks: [
			{ type: "heading", level: 1, text: workItem.title.slice(0, 200) },
			{ type: "paragraph", text: `Draft. ${start.brief}` },
			{ type: "heading", level: 2, text: "Notes" },
			{
				type: "paragraph",
				text: `Tracked as Work Item ${workItem.id}. Ask Tedix in chat to fill in a section.`,
			},
		],
	});
	return {
		...base,
		status: "drafted",
		summary: `Drafted "${workItem.title}" in your Tedix workspace.`,
		link: `/outputs/${made.outputId}`,
		outputId: made.outputId,
	};
}

/**
 * Start the proposal's first step for its first Work Item. Fail-soft: the
 * Work exists and the accept stands; a failure is the receipt.
 */
export async function startAcceptedProposal(
	context: BaseContext,
	input: {
		orgId: string;
		workItemId: string;
		start: ProposalStart;
		responder: WorkActor;
		/** Set when the task page already accepted this exact version. */
		acceptedVersion?: number;
		/** A repeating task starts once for each due day instead of once. */
		occurrence?: { day: string; rule: string };
		/** Set when a person starts a reopened task, which may have run before. */
		reopenedVersion?: number;
		/** Record that it cannot start, and why, instead of starting it. */
		refusal?: string;
	},
): Promise<ProposalStartReceipt> {
	const now = () => new Date().toISOString();
	// listTediTasksToStart and latestStartReceipts read these ids.
	const ending = startKey(input);
	const latchId = `${input.workItemId}:proposal-start${ending}`;
	const doneId = `${input.workItemId}:proposal-started${ending}`;
	const workItem = await getWorkItemById(
		context.db,
		input.workItemId,
		input.orgId,
	);
	const title = workItem?.title ?? "the proposed work";
	const latch = await addWorkItemCommentIfAbsent(context.db, {
		id: latchId,
		workItemId: input.workItemId,
		orgId: input.orgId,
		authorType: "system",
		authorId: "work-proposal",
		body: input.occurrence
			? `Starting the run for ${input.occurrence.day}.`
			: "Accepted. Starting the task.",
		metadata: { source: "workProposal.accepted", kind: input.start.kind },
		createdAt: now(),
	});
	if (!latch.inserted) {
		const done = await getWorkItemCommentById(context.db, doneId, {
			orgId: input.orgId,
			workItemId: input.workItemId,
		});
		const prior = done?.metadata?.receipt as ProposalStartReceipt | undefined;
		if (prior) return prior;
		return {
			kind: input.start.kind,
			status: "failed",
			summary: `Could not confirm the start for "${title}". Ask Tedix in chat.`,
			link: osLink(context, `/work/items/${input.workItemId}`),
			workItemId: input.workItemId,
		};
	}
	let receipt: ProposalStartReceipt;
	try {
		receipt = await run(context, {
			...input,
			workItem: { id: input.workItemId, title },
		});
	} catch (error) {
		console.warn("[work-proposal] start failed", {
			workItemId: input.workItemId,
			kind: input.start.kind,
			exception: safeExceptionTopology(error),
		});
		const message =
			error instanceof ORPCError && CLIENT_ERROR_CODES.has(error.code)
				? error.message.replace(/\s+/g, " ").trim().slice(0, 300)
				: undefined;
		const failure = message
			? `starting it failed: ${message.replace(/\.$/, "")}`
			: "it could not be started";
		receipt = {
			kind: input.start.kind,
			status: "failed",
			summary: `${input.acceptedVersion === undefined ? `Created "${title}"` : "The task is saved"}, but ${failure}. Ask Tedix in chat to start it.`,
			link: `/work/items/${input.workItemId}`,
			workItemId: input.workItemId,
			...(message ? { error: message } : {}),
		};
	}
	receipt = { ...receipt, link: osLink(context, receipt.link) };
	await addWorkItemCommentIfAbsent(context.db, {
		id: doneId,
		workItemId: input.workItemId,
		orgId: input.orgId,
		authorType: "system",
		authorId: "work-proposal",
		body: `${receipt.summary} ${receipt.link}`,
		metadata: {
			source: "workProposal.accepted",
			receipt: receipt,
		},
		createdAt: now(),
	}).catch((error: unknown) =>
		console.warn("[work-proposal] start receipt not recorded", {
			workItemId: input.workItemId,
			exception: safeExceptionTopology(error),
		}),
	);
	return receipt;
}
