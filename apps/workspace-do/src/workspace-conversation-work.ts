import {
	TrackWorkDraftSchema,
	type ConversationWorkCard,
	type ConversationWorkLink,
	type TrackWorkDraft,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { isWorkspaceGuestTediAllowed } from "@tedix/db/queries/os-workspace-access";
import { readWorkStateChanges } from "@tedix/db/queries/work-items/events";
import { unsavableTextError } from "./call-failure";
import {
	conversationWorkReport,
	readConversationWorkCard,
	type WorkReportDetails,
	workLinkKey,
} from "./conversation-work";
import { withWorkspaceCoreStore } from "./core-store";
import type { TenantDataPort } from "./data-port-tenant";
import type { ActorKind, WorkspaceEnv, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import type { WorkspaceStorage } from "./runtime";
import { workspaceSessionAccess } from "./session-access";
import type { ClientFrame } from "./wire";
import type { TurnPolicy } from "./workspace-binding-call";
import type { TurnRow } from "./workspace-chat-rows";
import type { WorkspaceDO } from "./do";

type StoredWorkLink = ConversationWorkLink & {
	turnId: string;
	cursor: number;
	card: ConversationWorkCard;
	details?: WorkReportDetails;
};

type PendingWorkReport = {
	conversationId: string;
	sourceTurnId: string;
	message: string;
	lessonAttemptId?: string;
	card: ConversationWorkCard;
};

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
	sendTurn: WorkspaceDO["sendTurn"];
}

/** Work Items linked to a conversation, and the updates their changes post there. */
export function createWorkspaceConversationWork(host: Host) {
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
			host.ctx.storage.transactionSync(() => {
				host.store.put<StoredWorkLink>(key, {
					...link,
					turnId: turn.turnId,
					cursor,
					card,
					details,
				});
				host.store.put(
					`work-subscribe:${link.conversationId}:${workItemId}`,
					link,
				);
				host.events.append(link.conversationId, {
					type: "work.card",
					turnId: turn.turnId,
					card,
				});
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
			if (!source || source.conversation_id !== link.conversationId)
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
			if (page.events.length || changed) {
				const id = crypto.randomUUID();
				const report: PendingWorkReport = {
					conversationId: link.conversationId,
					sourceTurnId: source.turn_id,
					...conversationWorkReport(page.events, current, {
						card,
						details,
					}),
					card,
				};
				host.ctx.storage.transactionSync(() => {
					host.store.put(key, {
						...current,
						cursor: page.afterSequence,
						card,
						details,
					});
					host.store.put(
						`work-report:${link.conversationId}:${String(host.events.latestSeq()).padStart(16, "0")}:${id}`,
						report,
					);
					host.events.append(link.conversationId, {
						type: "work.card",
						turnId: stored.turnId,
						card,
					});
				});
			}
			if (hasPendingWorkReports()) await host.scheduleAlarm(Date.now());
			return page.hasMore ? "more" : "linked";
		});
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
		for (const [key, link] of storage.list<ConversationWorkLink>({
			prefix: "work-subscribe:",
		})) {
			await host.subscribeConversationToWork(link);
			storage.delete(key);
		}
		for (const [key, report] of storage.list<PendingWorkReport>({
			prefix: "work-report:",
		})) {
			const source = host.turn(report.sourceTurnId);
			if (!source) {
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
				try {
					await host.sendTurn(
						scope,
						{
							turnId: key,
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
		hasPendingWorkReports,
		flushConversationWork,
		trackWork,
	};
}
