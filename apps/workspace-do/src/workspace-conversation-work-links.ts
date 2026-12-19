import type {
	ConversationWorkCard,
	ConversationWorkLink,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { readWorkStateChanges } from "@tedix/db/queries/work-items/events";
import {
	readConversationWorkCard,
	settledAttemptId,
	type WorkReportDetails,
	workLinkKey,
} from "./conversation-work";
import { withWorkspaceCoreStore } from "./core-store";
import type { WorkspaceScope } from "./env";
import { workspaceLog } from "./log";
import { workspaceSessionAccess } from "./session-access";
import {
	type ConversationWorkReportHost,
	hasPendingWorkReports,
	queueWorkReport,
} from "./workspace-conversation-work-reports";
import { listKvKeys } from "./workspace-do-storage";

type StoredWorkLink = ConversationWorkLink & {
	turnId: string;
	cursor: number;
	card: ConversationWorkCard;
	details?: WorkReportDetails;
	reconcileAt?: number;
};

const WORK_RECONCILE_MS = 60_000;

function unsettled(card: ConversationWorkCard) {
	return card.disposition === "accepted" && !card.attempt?.outcome;
}

export interface ConversationWorkLinkHost extends Pick<
	ConversationWorkReportHost,
	| "env"
	| "ctx"
	| "store"
	| "events"
	| "turn"
	| "onlyOpenableBy"
	| "tenantDataPort"
> {
	bindScope(scope: WorkspaceScope): void;
	conversationRow(conversationId: string): unknown;
	scheduleAlarm(due: number): Promise<void>;
	subscribeConversationToWork(link: ConversationWorkLink): Promise<void>;
}

function startedInConversation(
	link: ConversationWorkLink,
	sourceSessionKey: string | null,
) {
	return (
		sourceSessionKey === `workspace:${link.workspaceId}:${link.conversationId}`
	);
}

export function createConversationWorkLinks(host: ConversationWorkLinkHost) {
	async function linkConversationWork(
		scope: WorkspaceScope,
		turn: { conversationId: string; turnId: string },
		workItemId: string,
	) {
		const link = { ...scope, conversationId: turn.conversationId, workItemId };
		const key = workLinkKey(link.conversationId, workItemId);
		if (host.store.get(key)) return { workItemId };
		const source = host.turn(turn.turnId);
		if (
			source?.actor_kind !== "user" ||
			source.conversation_id !== link.conversationId
		)
			throw new Error("A person must ask to link Work from this conversation");
		const privateChat = await host.onlyOpenableBy(scope, source.actor_id);
		const core = coreQueryDb(host.env);
		const { afterSequence: cursor } = await readWorkStateChanges(core, {
			orgId: scope.organizationId,
			limit: 1,
		});
		const port = host.tenantDataPort(scope, "user", turn, {
			shared: !privateChat,
		});
		const item = await port.workForChat(workItemId);
		if (!item)
			throw new Error("No Work Item with this id is reachable from this chat");
		const { card, details } = await readConversationWorkCard(
			core,
			item,
			privateChat ? source.actor_id : null,
		);
		host.conversationRow(link.conversationId);
		if (!host.store.get(key)) {
			const fromHere = startedInConversation(link, item.sourceSessionKey);
			const stored: StoredWorkLink = {
				...link,
				turnId: turn.turnId,
				cursor,
				card,
				details,
				reconcileAt:
					unsettled(card) && (fromHere || card.attempt)
						? Date.now() + WORK_RECONCILE_MS
						: undefined,
			};
			host.ctx.storage.transactionSync(() => {
				host.store.put("activity-scope", scope);
				host.store.put(key, stored);
				host.store.put(
					`work-subscribe:${link.conversationId}:${workItemId}`,
					link,
				);
				host.events.append(link.conversationId, {
					type: "work.card",
					turnId: turn.turnId,
					card,
				});
				// The run may have settled before the link captured its event cursor.
				if (fromHere && settledAttemptId(card))
					queueWorkReport(
						host,
						{ ...stored, card: { ...card, attempt: null } },
						card,
						details,
						[],
						fromHere,
					);
			});
		}
		await host.scheduleAlarm(Date.now());
		return { workItemId };
	}

	/** Called by the Work change signal object for an exact, registered link. */
	async function deliverConversationWorkChanges(
		link: ConversationWorkLink,
	): Promise<"linked" | "more" | "gone"> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(link);
			const key = workLinkKey(link.conversationId, link.workItemId);
			const stored = host.store.get<StoredWorkLink>(key);
			if (!stored) return "gone";
			const source = host.turn(stored.turnId);
			if (
				source?.actor_kind !== "user" ||
				source.conversation_id !== link.conversationId
			)
				return "gone";
			const session = {
				scope: link,
				actorId: source.actor_id,
				actorKind: "user",
				scopes: null,
			};
			const access = await workspaceSessionAccess(host.env, session, true);
			if (access === "unknown")
				throw new Error("Cannot verify conversation access");
			if (access === "denied") return "gone";
			const privateChat = await host.onlyOpenableBy(link, source.actor_id);
			const port = host.tenantDataPort(
				link,
				"user",
				{
					turnId: stored.turnId,
					conversationId: link.conversationId,
				},
				{ shared: !privateChat },
			);
			const item = await port.workForChat(link.workItemId);
			if (!item) return "gone";

			const core = coreQueryDb(host.env);
			const page = await readWorkStateChanges(core, {
				orgId: link.organizationId,
				workItemId: link.workItemId,
				afterSequence: stored.cursor,
				limit: 30,
			});
			const { card, details } = await readConversationWorkCard(
				core,
				item,
				privateChat ? source.actor_id : null,
			);
			const changed = JSON.stringify(card) !== JSON.stringify(stored.card);
			// A repeated wake after a retry only advances or displays a new state once.
			const current = host.store.get<StoredWorkLink>(key);
			if (!current) return "gone";
			if (
				current.cursor !== stored.cursor ||
				JSON.stringify(current.card) !== JSON.stringify(stored.card)
			)
				return "more";
			const fromHere = startedInConversation(link, item.sourceSessionKey);
			const reconcileAt =
				unsettled(card) && (fromHere || card.attempt)
					? Date.now() + WORK_RECONCILE_MS
					: undefined;
			// The ledger can catch up after we already reported the saved outcome.
			const previousAttemptId = settledAttemptId(stored.card);
			const events = page.events.filter(
				({ data }) =>
					data.change !== "attempt_settled" ||
					data.attempt_id !== previousAttemptId,
			);
			if (
				page.events.length ||
				changed ||
				current.reconcileAt !== reconcileAt
			) {
				host.ctx.storage.transactionSync(() => {
					host.store.put(key, {
						...current,
						cursor: page.afterSequence,
						card,
						details,
						reconcileAt,
					});
					if (events.length || changed) {
						queueWorkReport(host, current, card, details, events, fromHere);
						host.events.append(link.conversationId, {
							type: "work.card",
							turnId: stored.turnId,
							card,
						});
					}
				});
			}
			if (hasPendingWorkReports(host)) await host.scheduleAlarm(Date.now());
			else if (reconcileAt !== undefined) await host.scheduleAlarm(reconcileAt);
			return page.hasMore ? "more" : "linked";
		});
	}

	async function reconcileConversationWork(
		scope: WorkspaceScope,
		conversationId: string,
	) {
		let pending = false;
		for (const [key, link] of host.ctx.storage.kv.list<StoredWorkLink>({
			prefix: `work-link:${conversationId}:`,
		})) {
			if (
				link.card.disposition === "completed" ||
				link.card.disposition === "cancelled"
			)
				continue;
			host.store.put(key, { ...link, reconcileAt: Date.now() });
			pending = true;
		}
		if (pending) {
			host.store.put("activity-scope", scope);
			await host.scheduleAlarm(Date.now());
		}
	}

	async function reconcileDueWorkLinks(scope: WorkspaceScope) {
		const storage = host.ctx.storage.kv;
		let next = Infinity;
		for (const key of listKvKeys(storage, "work-link:")) {
			const link = storage.get<StoredWorkLink>(key);
			if (link?.reconcileAt === undefined) continue;
			if (link.reconcileAt > Date.now()) {
				next = Math.min(next, link.reconcileAt);
				continue;
			}
			const { conversationId, workItemId } = link;
			const outcome = await deliverConversationWorkChanges({
				...scope,
				conversationId,
				workItemId,
			}).catch((error: unknown) => {
				workspaceLog.warn("Work reconciliation is still queued", {
					event: "workspace.work_reconciliation_pending",
					error,
				});
				return "retry" as const;
			});
			const current = host.store.get<StoredWorkLink>(key);
			if (!current) continue;
			let { reconcileAt } = current;
			if (outcome === "gone") reconcileAt = undefined;
			if (outcome === "more") reconcileAt = Date.now();
			if (outcome === "retry" && reconcileAt === link.reconcileAt)
				reconcileAt = Date.now() + WORK_RECONCILE_MS;
			if (reconcileAt !== current.reconcileAt)
				host.store.put(key, { ...current, reconcileAt });
			next = Math.min(next, reconcileAt ?? Infinity);
		}
		return next;
	}

	async function flushWorkSubscriptions() {
		const storage = host.ctx.storage.kv;
		let next = Infinity;
		for (const key of listKvKeys(storage, "work-subscribe:")) {
			const link = storage.get<ConversationWorkLink>(key);
			if (!link) continue;
			if (!host.store.get(workLinkKey(link.conversationId, link.workItemId))) {
				storage.delete(key);
				continue;
			}
			try {
				await host.subscribeConversationToWork(link);
				storage.delete(key);
			} catch (error) {
				workspaceLog.warn("Work update subscription is still queued", {
					event: "workspace.work_subscription_pending",
					error,
				});
				next = Math.min(next, Date.now() + WORK_RECONCILE_MS);
			}
		}
		return next;
	}

	return {
		linkConversationWork,
		deliverConversationWorkChanges,
		reconcileConversationWork,
		reconcileDueWorkLinks,
		flushWorkSubscriptions,
	};
}
