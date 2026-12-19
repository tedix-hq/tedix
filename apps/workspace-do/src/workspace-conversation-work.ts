import {
	TrackWorkDraftSchema,
	type ConversationWorkCard,
	type ConversationWorkLink,
	type TrackWorkDraft,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { isWorkspaceGuestTediAllowed } from "@tedix/db/queries/os-workspace-access/tedi";
import { readWorkStateChanges } from "@tedix/db/queries/work-items/events";
import { unsavableTextError } from "./call-failure";
import {
	conversationWorkReport,
	readConversationWorkCard,
	settledAttemptId,
	type WorkChange,
	type WorkReportDetails,
	workLinkKey,
} from "./conversation-work";
import { withWorkspaceCoreStore } from "./core-store";
import type { TenantDataPort } from "./data-port-tenant";
import type { ActorKind, WorkspaceEnv, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import { workspaceLog } from "./log";
import { runEndedReportId } from "./run-report";
import type { WorkspaceStorage } from "./runtime";
import { workspaceSessionAccess } from "./session-access";
import type { ClientFrame } from "./wire-client-frames";
import type { TurnPolicy } from "./workspace-binding-call";
import type { TurnRow } from "./workspace-chat-rows";
import type { WorkspaceDoHost } from "./workspace-do-host";
import { listKvKeys } from "./workspace-do-storage";

type StoredWorkLink = ConversationWorkLink & {
	turnId: string;
	cursor: number;
	card: ConversationWorkCard;
	details?: WorkReportDetails;
	reconcileAt?: number;
};

type PendingWorkReport = {
	conversationId: string;
	sourceTurnId: string;
	message: string;
	lessonAttemptId?: string;
	deliveryId?: string;
	card: ConversationWorkCard;
};

const WORK_RECONCILE_MS = 60_000;

function unsettled(card: ConversationWorkCard) {
	return card.disposition === "accepted" && !card.attempt?.outcome;
}

interface Host {
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	readonly store: WorkspaceStorage;
	readonly events: SqlEventLedger;
	bindScope(scope: WorkspaceScope): void;
	turn(turnId: string): TurnRow | undefined;
	runningTurnIn(conversationId: string): TurnRow | undefined;
	conversationRow(conversationId: string): unknown;
	onlyOpenableBy(scope: WorkspaceScope, userId: string): Promise<boolean>;
	tenantDataPort(
		scope: WorkspaceScope,
		actorKind: ActorKind,
		turn?: { conversationId: string; turnId: string },
		policy?: Pick<TurnPolicy, "shared">,
	): TenantDataPort;
	scheduleAlarm(due: number): Promise<void>;
	subscribeConversationToWork(link: ConversationWorkLink): Promise<void>;
	sendTurn: WorkspaceDoHost["sendTurn"];
}

/** Work Items linked to a conversation, and the updates their changes post there. */
export function createWorkspaceConversationWork(host: Host) {
	function queueWorkReport(
		previous: StoredWorkLink,
		card: ConversationWorkCard,
		details: WorkReportDetails,
		events: WorkChange[],
		fromHere: boolean,
	) {
		const attemptId = settledAttemptId(card);
		const report: PendingWorkReport = {
			conversationId: previous.conversationId,
			sourceTurnId: previous.turnId,
			...conversationWorkReport(events, previous, { card, details }),
			card,
			deliveryId:
				fromHere && attemptId && attemptId !== settledAttemptId(previous.card)
					? runEndedReportId(attemptId)
					: undefined,
		};
		const seq = String(host.events.latestSeq()).padStart(16, "0");
		host.store.put(
			`work-report:${previous.conversationId}:${seq}:${crypto.randomUUID()}`,
			report,
		);
	}

	function startedInConversation(
		link: ConversationWorkLink,
		sourceSessionKey: string | null,
	) {
		return (
			sourceSessionKey ===
			`workspace:${link.workspaceId}:${link.conversationId}`
		);
	}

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
						queueWorkReport(current, card, details, events, fromHere);
						host.events.append(link.conversationId, {
							type: "work.card",
							turnId: stored.turnId,
							card,
						});
					}
				});
			}
			if (hasPendingWorkReports()) await host.scheduleAlarm(Date.now());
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

	function hasPendingWorkReports(conversationId?: string): boolean {
		const prefix = conversationId
			? `work-report:${conversationId}:`
			: "work-report:";
		return !host.ctx.storage.kv
			.list({ prefix, limit: 1 })
			[Symbol.iterator]()
			.next().done;
	}

	async function flushConversationWork(scope: WorkspaceScope) {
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
		// Preserve the next reconciliation even if starting a queued turn fails.
		if (Number.isFinite(next)) await host.scheduleAlarm(next);
		for (const key of listKvKeys(storage, "work-report:")) {
			const report = storage.get<PendingWorkReport>(key);
			if (!report) continue;
			const source = host.turn(report.sourceTurnId);
			if (
				source?.actor_kind !== "user" ||
				source.conversation_id !== report.conversationId ||
				(report.deliveryId && host.store.get(report.deliveryId))
			) {
				storage.delete(key);
				continue;
			}
			if (host.runningTurnIn(report.conversationId)) continue;
			const session = {
				scope,
				actorId: source.actor_id,
				actorKind: "user",
				scopes: null,
			};
			const access = await workspaceSessionAccess(host.env, session, true);
			if (access === "unknown")
				throw new Error("Cannot verify Work update recipient");
			const tediId = source.tedi_id ?? undefined;
			if (
				access === "allowed" &&
				(!tediId ||
					(await isWorkspaceGuestTediAllowed(
						coreQueryDb(host.env),
						scope.organizationId,
						session,
						tediId,
					)))
			) {
				const turn = {
					turnId: source.turn_id,
					conversationId: report.conversationId,
				};
				const privateChat = await host.onlyOpenableBy(scope, source.actor_id);
				const port = host.tenantDataPort(scope, "user", turn, {
					shared: !privateChat,
				});
				if (!(await port.workForChat(report.card.workItemId))) {
					storage.delete(key);
					continue;
				}
				try {
					await host.sendTurn(
						scope,
						{
							turnId: report.deliveryId ?? key,
							conversationId: report.conversationId,
							actorId: source.actor_id,
							actorKind: "user",
							tediId,
							text: report.message,
							runReport: {
								workItemId: report.card.workItemId,
								title: report.card.title,
								lessonAttemptId: report.lessonAttemptId,
							},
						},
						"Work update",
					);
				} catch (error) {
					if (host.runningTurnIn(report.conversationId)) continue;
					throw error;
				}
			}
			storage.delete(key);
		}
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
		if (Number.isFinite(next)) await host.scheduleAlarm(next);
		return hasPendingWorkReports();
	}

	async function trackWork(
		scope: WorkspaceScope,
		frame: Extract<ClientFrame, { type: "track_work" }>,
		userId: string,
	) {
		const offer = host.store.get<{ turnId: string; draft: TrackWorkDraft }>(
			`work-offer:${frame.conversationId}:${frame.offerId}`,
		);
		const source = offer && host.turn(offer.turnId);
		if (
			!offer ||
			!source ||
			source.actor_id !== userId ||
			source.actor_kind !== "user"
		)
			throw new Error("This Work offer belongs to the person who asked");
		host.conversationRow(frame.conversationId);
		const draft = TrackWorkDraftSchema.parse({
			...offer.draft,
			doneWhen: frame.doneWhen,
			...(typeof frame.projectId === "string"
				? { projectId: frame.projectId }
				: {}),
		});
		const textError = unsavableTextError([draft]);
		if (textError) throw new Error(textError);
		const turn = { conversationId: frame.conversationId, turnId: offer.turnId };
		if (host.store.get(workLinkKey(turn.conversationId, frame.offerId))) return;
		const port = host.tenantDataPort(scope, "user", turn);
		const item = await port.trackWork(frame.offerId, draft, userId);
		await linkConversationWork(scope, turn, item.id);
	}

	return {
		linkConversationWork,
		deliverConversationWorkChanges,
		reconcileConversationWork,
		hasPendingWorkReports,
		flushConversationWork,
		trackWork,
	};
}
