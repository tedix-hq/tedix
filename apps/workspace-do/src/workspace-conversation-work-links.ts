import type {
	ConversationWorkCard,
	ConversationWorkLink,
	ConversationWorkStatus,
	FollowWorkReceipt,
	WorkNotice,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import { getMemberAccessByUserId } from "@tedix/db/queries/member-reads";
import { getOsWorkspaceProject } from "@tedix/db/queries/os-workspaces/projects";
import {
	getWorkItemById,
	readWorkspaceWorkReach,
} from "@tedix/db/queries/work-items/work-item-reads";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { readWorkStateChanges } from "@tedix/db/queries/work-items/events";
import {
	readWorkPersonNeeds,
	type WorkPersonNeed,
} from "@tedix/db/queries/work-items/person-needs";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { CallNotApplied } from "./call-failure";
import { readConversationWorkCard, workLinkKey } from "./conversation-work";
import {
	FOLLOW_ACCESS_LOST,
	followExpired,
	followResult,
	liveRunUpdate,
	nextFollowCheck,
	nextNoticeCheck,
	noticeNow,
	type PostedNotice,
	type WorkFollow,
} from "./conversation-work-follow";
import {
	settledAttemptId,
	type WorkReportDetails,
} from "./conversation-work-report";
import { comparableWorkStatus } from "./conversation-work-status";
import { runEndedReportId } from "./run-report";
import { withWorkspaceCoreStore } from "./core-store";
import type { WorkspaceScope } from "./env";
import { workspaceLog } from "./log";
import type { WireEvent } from "./wire-events";
import {
	type WorkspaceSession,
	workspaceSessionAccess,
} from "./session-access";
import {
	type ConversationWorkReportHost,
	hasPendingWorkReports,
	queueWorkReport,
} from "./workspace-conversation-work-reports";
import { listKvKeys } from "./workspace-do-storage";
import { createWorkspaceWorkCommentWatch } from "./workspace-work-comment-watch";

type StoredWorkLink = ConversationWorkLink & {
	turnId: string;
	cursor: number;
	card: ConversationWorkCard;
	details?: WorkReportDetails;
	reconcileAt?: number;
	/** The person asked for one update, so other changes only update the card. */
	quiet?: boolean;
	liveRun?: boolean;
	follow?: WorkFollow;
	/** The last notice a follow posted here; null once known to be none. */
	posted?: PostedNotice | null;
};

const WORK_RECONCILE_MS = 60_000;

function cardFacts(card: ConversationWorkCard) {
	return { ...card, status: comparableWorkStatus(card.status) };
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
	hasConversation(scope: WorkspaceScope, conversationId: string): boolean;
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
	const commentWatch = createWorkspaceWorkCommentWatch(host);

	function deliveryFor(link: ConversationWorkLink, fromHere: boolean) {
		return (attemptId: string): ConversationWorkStatus["delivery"] => {
			if (!fromHere) return null;
			const id = runEndedReportId(attemptId);
			const turn = host.turn(id);
			if (turn && turn.conversation_id !== link.conversationId) return null;
			if (turn?.status === "finished") return "delivered";
			if (
				turn?.status === "failed" ||
				turn?.status === "cancelled" ||
				host.store.get(`work-report-failed:${id}`)
			)
				return "failed";
			return "pending";
		};
	}

	async function linkConversationWork(
		scope: WorkspaceScope,
		turn: { conversationId: string; turnId: string },
		workItemId: string,
		quiet = false,
	) {
		const link = { ...scope, conversationId: turn.conversationId, workItemId };
		const key = workLinkKey(link.conversationId, workItemId);
		const linked = host.store.get<StoredWorkLink>(key);
		if (linked) {
			// Asking for a link again after a follow ended turns its updates back on.
			if (linked.quiet && !linked.liveRun && !linked.follow && !quiet)
				host.store.put(key, { ...linked, quiet: undefined });
			return { workItemId };
		}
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
		const fromHere = startedInConversation(link, item.sourceSessionKey);
		const liveRun =
			fromHere &&
			item.metadata?.shipAndVerify &&
			item.sourceIntentId === `${item.sourceSessionKey}:${turn.turnId}`;
		const { card, details, reconcileAt } = await readConversationWorkCard(
			core,
			item,
			privateChat ? source.actor_id : null,
			deliveryFor(link, fromHere),
		);
		host.conversationRow(link.conversationId);
		if (!host.store.get(key)) {
			const stored: StoredWorkLink = {
				...link,
				turnId: turn.turnId,
				cursor,
				card,
				details,
				reconcileAt: liveRun ? Date.now() : reconcileAt,
				...(quiet || liveRun ? { quiet: true } : {}),
				...(liveRun
					? {
							liveRun: true,
							follow: {
								id: crypto.randomUUID(),
								requesterId: source.actor_id,
								expiresAt: new Date(Date.now() + 168 * 3_600_000).toISOString(),
							},
						}
					: {}),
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
				if (fromHere && !liveRun && settledAttemptId(card))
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

	const readNeeds = async (item: WorkItem, subject: string | undefined) =>
		!subject ||
		item.disposition === "completed" ||
		item.disposition === "cancelled"
			? []
			: readWorkPersonNeeds(coreQueryDb(host.env), {
					orgId: item.orgId,
					workItemId: item.id,
					reviewWorkItemId: item.reviewWorkItemId,
					subject,
					now: new Date().toISOString(),
				});

	/** Post one update when the Work finishes or needs the person who asked. */
	async function followWork(
		scope: WorkspaceScope,
		turn: { conversationId: string; turnId: string },
		{
			workItemId,
			expiresInHours,
		}: { workItemId: string; expiresInHours: number },
	): Promise<FollowWorkReceipt> {
		const source = host.turn(turn.turnId);
		if (
			source?.actor_kind !== "user" ||
			source.conversation_id !== turn.conversationId
		)
			throw new CallNotApplied("A person must ask to follow Work in this chat");
		const requesterId = source.actor_id;
		const privateChat = await host.onlyOpenableBy(scope, requesterId);
		const port = host.tenantDataPort(scope, "user", turn, {
			shared: !privateChat,
		});
		const item = await port.workForChat(workItemId);
		if (!item)
			throw new CallNotApplied(
				"No Work Item with this id is reachable from this chat",
			);
		const { card, details } = await readConversationWorkCard(
			coreQueryDb(host.env),
			item,
			null,
			() => null,
		);
		const receipt = { workItemId, url: `/work/items/${workItemId}` };
		const result = followResult(
			card,
			(await readNeeds(item, requesterId))[0] ?? null,
			privateChat,
			details.checkWorkItemId,
		);
		if (result)
			return {
				...receipt,
				status: result.state,
				update: result.text,
				...(result.links ? { links: result.links } : {}),
			};

		await linkConversationWork(scope, turn, workItemId, true);
		const now = Date.now();
		const key = workLinkKey(turn.conversationId, workItemId);
		const follow = host.ctx.storage.transactionSync(() => {
			const stored = host.store.get<StoredWorkLink>(key);
			if (!stored) throw new CallNotApplied("This chat is no longer available");
			const active = stored.follow;
			if (active && Date.parse(active.expiresAt) > now) {
				if (active.requesterId !== requesterId)
					throw new CallNotApplied(
						"Someone else already follows this Work Item in this chat",
					);
				return active;
			}
			const follow: WorkFollow = {
				id: crypto.randomUUID(),
				requesterId,
				expiresAt: new Date(now + expiresInHours * 3_600_000).toISOString(),
			};
			host.store.put("activity-scope", scope);
			host.store.put(key, { ...stored, quiet: true, follow, reconcileAt: now });
			// An older link may have lost its subscription while access was away.
			host.store.put(`work-subscribe:${turn.conversationId}:${workItemId}`, {
				...scope,
				conversationId: turn.conversationId,
				workItemId,
			} satisfies ConversationWorkLink);
			return follow;
		});
		await host.scheduleAlarm(now);
		return {
			...receipt,
			status: "following",
			expiresAt: follow.expiresAt,
			now: card.status?.explanation ?? "",
		};
	}

	function unfollowWork(
		turn: { conversationId: string; turnId: string },
		workItemId: string,
	) {
		const source = host.turn(turn.turnId);
		const key = workLinkKey(turn.conversationId, workItemId);
		const stored = host.store.get<StoredWorkLink>(key);
		if (
			!stored?.follow ||
			source?.actor_kind !== "user" ||
			source.conversation_id !== turn.conversationId ||
			stored.follow.requesterId !== source.actor_id
		)
			return { cancelled: false };
		host.store.put(key, { ...stored, follow: undefined });
		return { cancelled: true };
	}

	/** End a follow whose person or chat can no longer open the Work. */
	function dropFollow(
		key: string,
		follow: WorkFollow | undefined,
		tell: boolean,
	) {
		if (!follow) return;
		host.ctx.storage.transactionSync(() => {
			const current = host.store.get<StoredWorkLink>(key);
			if (current?.follow?.id !== follow.id) return;
			host.store.put(key, { ...current, follow: undefined });
			if (tell)
				host.events.append(current.conversationId, {
					type: "reminder.posted",
					turnId: `work-follow:${follow.id}`,
					text: FOLLOW_ACCESS_LOST,
				});
		});
	}

	/** A notice posted before links kept it, unless it already told the end. */
	function savedNotice(
		link: ConversationWorkLink,
		item: WorkItem,
		requesterId: string | undefined,
	): PostedNotice | null {
		const event = host.events.lastFollowNotice(link.conversationId, item.id);
		const endedAt = item.cancelledAt ?? item.completedAt;
		if (!event || (endedAt && Date.parse(event.at) >= Date.parse(endedAt)))
			return null;
		// Even older notices end with their link as Markdown.
		const text = event.text.replace(/ \[Open Work Item\]\([^)\s]*\)\.$/, "");
		return {
			turnId: event.turnId,
			text,
			...(event.links ? { links: event.links } : {}),
			...(text.includes("/work/items/") ? { oldWords: true } : {}),
			...(requesterId ? { requesterId } : {}),
		};
	}

	/** Called by the Work change signal object for an exact, registered link. */
	async function deliverConversationWorkChanges(
		link: ConversationWorkLink,
	): Promise<"linked" | "more" | "gone"> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(link);
			if (link.commentWatch) return commentWatch.deliver(link);
			const key = workLinkKey(link.conversationId, link.workItemId);
			const stored = host.store.get<StoredWorkLink>(key);
			if (!stored) return "gone";
			const source = host.turn(stored.turnId);
			if (
				source?.actor_kind !== "user" ||
				source.conversation_id !== link.conversationId
			)
				return "gone";
			const mayOpen = async (actorId: string) => {
				const access = await workspaceSessionAccess(
					host.env,
					{ scope: link, actorId, actorKind: "user", scopes: null },
					true,
				);
				if (access === "unknown")
					throw new Error("Cannot verify conversation access");
				return access === "allowed";
			};
			// In a shared chat the follower may not be who linked the item.
			let { follow } = stored;
			if (follow && !(await mayOpen(follow.requesterId))) {
				dropFollow(key, follow, false);
				follow = undefined;
			}
			const actorId = follow?.requesterId ?? source.actor_id;
			if (!follow && !(await mayOpen(actorId))) return "gone";
			const privateChat = await host.onlyOpenableBy(link, actorId);
			const port = host.tenantDataPort(
				link,
				"user",
				{
					turnId: stored.turnId,
					conversationId: link.conversationId,
				},
				{ shared: !privateChat },
			);
			const core = coreQueryDb(host.env);
			const page = await readWorkStateChanges(core, {
				orgId: link.organizationId,
				workItemId: link.workItemId,
				afterSequence: stored.cursor,
				limit: 30,
			});
			const item = await port.workForChat(link.workItemId);
			if (!item) {
				dropFollow(key, follow, true);
				return "gone";
			}
			const fromHere = startedInConversation(link, item.sourceSessionKey);
			const posted =
				stored.posted === undefined && stored.quiet
					? savedNotice(
							stored,
							item,
							privateChat || stored.liveRun ? source.actor_id : undefined,
						)
					: stored.posted;
			const followNeeds = readNeeds(item, follow?.requesterId);
			const [read, [need = null], postedNeeds] = await Promise.all([
				readConversationWorkCard(
					core,
					item,
					privateChat ? actorId : null,
					deliveryFor(link, fromHere),
				),
				followNeeds,
				posted?.requesterId === follow?.requesterId
					? followNeeds
					: readNeeds(item, posted?.requesterId),
			]);
			const { card, details } = read;
			const previous = stored.card.status;
			if (
				previous?.state === "running" &&
				card.status?.state === "running" &&
				previous.attemptId === card.status.attemptId &&
				previous.progressAt &&
				(!card.status.progressAt ||
					previous.progressAt >= card.status.progressAt)
			) {
				card.status.progress = previous.progress;
				card.status.progressAt = previous.progressAt;
			}
			// A repeated wake after a retry only advances or displays a new state once.
			const current = host.store.get<StoredWorkLink>(key);
			if (!current) return "gone";
			if (
				current.follow?.id !== follow?.id ||
				current.cursor !== stored.cursor ||
				JSON.stringify(current.card) !== JSON.stringify(stored.card) ||
				current.reconcileAt !== stored.reconcileAt
			)
				return "more";
			// The ledger can catch up after we already reported the saved outcome.
			const previousAttemptId = settledAttemptId(stored.card);
			const seen = new Set<string>();
			const events = page.events.filter(({ data }) => {
				const incident = `${data.change}:${data.attempt_id ?? ""}:${data.disposition ?? ""}`;
				if (seen.has(incident)) return false;
				seen.add(incident);
				if (data.change === "attempt_settled")
					return (
						data.attempt_id === settledAttemptId(card) &&
						data.attempt_id !== previousAttemptId
					);
				if (data.change === "attempt_started")
					return (
						data.attempt_id === card.attempt?.id &&
						!card.attempt.outcome &&
						stored.card.attempt?.id !== card.attempt.id
					);
				if (data.change === "attempt_expired")
					return (
						data.attempt_id === card.attempt?.id &&
						stored.card.status?.reason !== "lease_expired"
					);
				return !data.disposition || data.disposition === card.disposition;
			});
			const settled = settledAttemptId(card) !== previousAttemptId;
			// A run started here reports its own result, once.
			const runReports =
				fromHere &&
				!current.liveRun &&
				settled &&
				settledAttemptId(card) !== undefined;
			// A chat being moved takes no new messages; the follow waits for it.
			const due =
				follow &&
				!host.store.get(`conversation-transfer:${link.conversationId}`)
					? follow
					: undefined;
			const liveUpdate = (expired: boolean) =>
				current.liveRun ? liveRunUpdate(item, read.review, expired) : undefined;
			const resultFor = (need: WorkPersonNeed | null) =>
				followResult(card, need, privateChat, details.checkWorkItemId);
			const result = due && resultFor(need);
			const news = due && (liveUpdate(false) ?? result);
			const expired =
				due && !news && Date.parse(due.expiresAt) <= Date.now()
					? (liveUpdate(true) ?? { text: followExpired(card) })
					: undefined;
			const update: WorkNotice | undefined = news ?? expired;
			// A run's own report already tells the person its result.
			const notice: PostedNotice | undefined =
				follow && update && !(result && runReports)
					? {
							turnId: `work-follow:${follow.id}`,
							text: update.text,
							links: update.links,
							details: update.details,
							requesterId: follow.requesterId,
							expired: Boolean(expired),
							recheckUntil: follow.expiresAt,
						}
					: undefined;
			// The notice stays as posted; the card says what it would say now.
			if (posted && !notice)
				card.notice = noticeNow(
					posted,
					[
						liveUpdate(posted.expired === true),
						...(postedNeeds.length ? postedNeeds : [null]).map(resultFor),
					].filter((says) => says != null),
					card,
				);
			const changed =
				JSON.stringify(cardFacts(card)) !==
				JSON.stringify(cardFacts(stored.card));
			if (!changed) card.status = stored.card.status;
			const nextCheck = Math.min(
				read.reconcileAt ?? Infinity,
				follow && !update
					? nextFollowCheck(follow, Date.now())
					: nextNoticeCheck(notice ?? posted, card, Date.now()),
			);
			const reconcileAt = Number.isFinite(nextCheck) ? nextCheck : undefined;
			if (
				page.events.length ||
				changed ||
				update ||
				current.posted !== posted ||
				current.reconcileAt !== reconcileAt
			) {
				host.ctx.storage.transactionSync(() => {
					host.store.put(key, {
						...current,
						cursor: Math.max(current.cursor, page.afterSequence),
						card,
						details,
						reconcileAt,
						posted: notice ?? posted,
						...(update ? { follow: undefined } : {}),
					});
					if ((events.length || settled) && (!current.quiet || runReports))
						queueWorkReport(host, current, card, details, events, fromHere);
					if (changed) {
						host.events.append(link.conversationId, {
							type: "work.card",
							turnId: stored.turnId,
							card,
						});
					}
					if (notice)
						host.events.append(link.conversationId, {
							type: "reminder.posted",
							turnId: notice.turnId,
							workItemId: link.workItemId,
							text: notice.text,
							links: notice.links,
							details: notice.details,
						});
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
		workItemId?: string,
	) {
		let pending = false;
		const prefix = workItemId
			? workLinkKey(conversationId, workItemId)
			: `work-link:${conversationId}:`;
		for (const [key, link] of host.ctx.storage.kv.list<StoredWorkLink>({
			prefix,
		})) {
			if (workItemId && link.workItemId !== workItemId) continue;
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
			// Keep a recheck requested while this one ran, such as on reconnect.
			if (outcome === "gone" && reconcileAt === link.reconcileAt)
				reconcileAt = undefined;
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
			const current = link.commentWatch
				? commentWatch.isCurrent(link)
				: host.store.get(workLinkKey(link.conversationId, link.workItemId));
			if (!current) {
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

	async function privateWorkViewer(session: WorkspaceSession) {
		if (session.actorKind !== "user" || session.scopes !== null) return false;
		const [privateChat, member] = await Promise.all([
			host.onlyOpenableBy(session.scope, session.actorId),
			getMemberAccessByUserId(
				coreQueryDb(host.env),
				session.scope.organizationId,
				session.actorId,
			),
		]);
		return privateChat && member?.status === "active";
	}

	async function readableWork(
		session: WorkspaceSession,
		workItemId: string,
		isPrivate: () => Promise<boolean>,
	) {
		const db = coreQueryDb(host.env);
		const item = await getWorkItemById(
			db,
			workItemId,
			session.scope.organizationId,
		);
		if (!item) return null;
		if (await isPrivate()) return item;
		if (!item.projectId) return null;
		const project = await getOsWorkspaceProject(db, {
			...session.scope,
			projectId: item.projectId,
		});
		return project?.status === "active" ? item : null;
	}

	async function linkedWorkRecipient(
		session: WorkspaceSession,
		conversationId: string,
		workItemId: string,
	) {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(session.scope);
			const link = host.store.get<StoredWorkLink>(
				workLinkKey(conversationId, workItemId),
			);
			const source = link && host.turn(link.turnId);
			if (
				!link ||
				link.organizationId !== session.scope.organizationId ||
				link.workspaceId !== session.scope.workspaceId ||
				link.conversationId !== conversationId ||
				link.workItemId !== workItemId ||
				source?.conversation_id !== conversationId ||
				source.actor_kind !== "user"
			)
				throw new Error("This task is not linked to this conversation.");
			const item = await readableWork(session, workItemId, () =>
				privateWorkViewer(session),
			);
			if (
				!item ||
				item.disposition === "completed" ||
				item.disposition === "cancelled"
			)
				throw new Error("This linked task is no longer available to resume.");
			return source.tedi_id;
		});
	}

	/** Recheck current viewer and project reachability for ledger replay and push. */
	async function visibleWorkEvents(
		session: WorkspaceSession,
		events: WireEvent[],
	) {
		const reportTurns = new Map<string, string | undefined>();
		const workOf = (event: WireEvent): string | undefined => {
			if (event.type === "work.card") return event.card.workItemId;
			if (
				event.type === "agent_run.ended" ||
				event.type === "agent_run.question" ||
				event.type === "reminder.posted"
			)
				return event.workItemId;
			if (
				!("turnId" in event) ||
				!event.turnId ||
				!(
					event.turnId.startsWith("work-report:") ||
					event.turnId.startsWith("agent-run-ended:")
				)
			)
				return undefined;
			if (!reportTurns.has(event.turnId)) {
				const [start] = host.events.ofTurn(event.turnId, "turn.started");
				reportTurns.set(
					event.turnId,
					start?.type === "turn.started"
						? start.runReport?.workItemId
						: undefined,
				);
			}
			return reportTurns.get(event.turnId);
		};
		const owned = events.map((event) => ({ event, workId: workOf(event) }));
		const ids = [...new Set(owned.flatMap(({ workId }) => workId ?? []))];
		if (!ids.length) return events;
		// One read for every item: a long chat names dozens, and it opens on this.
		// The access check needs nothing from it, so neither waits for the other.
		// A live update can arrive outside a database scope, so this opens one.
		const [reach, access] = await withWorkspaceCoreStore(
			host.env,
			host.ctx,
			() =>
				Promise.all([
					readWorkspaceWorkReach(
						coreQueryDb(host.env),
						session.scope,
						session.actorId,
						ids,
					).catch(() => null),
					workspaceSessionAccess(host.env, session),
				]),
		).catch(() => [null, "unknown"] as const);
		if (access !== "allowed") return [];
		const isPrivate =
			session.actorKind === "user" &&
			session.scopes === null &&
			reach?.privateToUser === true;
		const readable = new Set(
			(reach?.work ?? [])
				.filter(({ inWorkspaceProject }) => isPrivate || inWorkspaceProject)
				.map(({ id }) => id),
		);
		return owned.flatMap(({ event, workId }) => {
			if (workId && !readable.has(workId)) return [];
			if (
				event.type === "work.card" &&
				event.card.waiting?.prompt &&
				(host.turn(event.turnId)?.actor_id !== session.actorId || !isPrivate)
			)
				return [
					{ ...event, card: { ...event.card, waiting: { prompt: null } } },
				];
			return [event];
		});
	}

	return {
		commentWatch,
		linkConversationWork,
		followWork,
		unfollowWork,
		deliverConversationWorkChanges,
		reconcileConversationWork,
		reconcileDueWorkLinks,
		flushWorkSubscriptions,
		visibleWorkEvents,
		linkedWorkRecipient,
	};
}
