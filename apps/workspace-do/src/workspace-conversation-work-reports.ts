import type { ConversationWorkCard } from "@tedix/api-contract/schemas/workspace-work-chat";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { isWorkspaceGuestTediAllowed } from "@tedix/db/queries/os-workspace-access/tedi";
import {
	conversationWorkReport,
	settledAttemptId,
	visibleWorkReport,
	type WorkChange,
	type WorkReportDetails,
} from "./conversation-work-report";
import type { TenantDataPort } from "./data-port-tenant";
import type { ActorKind, WorkspaceEnv, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import { workspaceLog } from "./log";
import { runEndedReportId } from "./run-report";
import type { WorkspaceStorage } from "./runtime";
import { workspaceSessionAccess } from "./session-access";
import type { TurnPolicy } from "./workspace-binding-call";
import type { TurnRow } from "./workspace-chat-rows";
import type { WorkspaceDoHost } from "./workspace-do-host";
import { listKvKeys } from "./workspace-do-storage";

export interface ConversationWorkReportHost {
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	readonly store: WorkspaceStorage;
	readonly events: SqlEventLedger;
	turn(turnId: string): TurnRow | undefined;
	runningTurnIn(conversationId: string): TurnRow | undefined;
	onlyOpenableBy(scope: WorkspaceScope, userId: string): Promise<boolean>;
	tenantDataPort(
		scope: WorkspaceScope,
		actorKind: ActorKind,
		turn?: { conversationId: string; turnId: string },
		policy?: Pick<TurnPolicy, "shared">,
	): TenantDataPort;
	sendTurn: WorkspaceDoHost["sendTurn"];
}

type PendingWorkReport = {
	conversationId: string;
	sourceTurnId: string;
	message: string;
	lessonAttemptId?: string;
	deliveryId?: string;
	card: ConversationWorkCard;
};

export function queueWorkReport(
	host: Pick<ConversationWorkReportHost, "events" | "store">,
	previous: {
		conversationId: string;
		turnId: string;
		card: ConversationWorkCard;
		details?: WorkReportDetails;
	},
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

export function hasPendingWorkReports(
	host: Pick<ConversationWorkReportHost, "ctx">,
	conversationId?: string,
): boolean {
	const prefix = conversationId
		? `work-report:${conversationId}:`
		: "work-report:";
	return !host.ctx.storage.kv
		.list({ prefix, limit: 1 })
		[Symbol.iterator]()
		.next().done;
}

export async function flushWorkReports(
	host: ConversationWorkReportHost,
	scope: WorkspaceScope,
	reconcile: (
		scope: WorkspaceScope,
		conversationId: string,
		workItemId: string,
	) => Promise<void>,
) {
	const storage = host.ctx.storage.kv;
	for (const key of listKvKeys(storage, "work-report:")) {
		const report = storage.get<PendingWorkReport>(key);
		if (!report) continue;
		const source = host.turn(report.sourceTurnId);
		if (
			source?.actor_kind !== "user" ||
			source.conversation_id !== report.conversationId ||
			(report.deliveryId &&
				(host.store.get(report.deliveryId) ||
					host.turn(report.deliveryId) ||
					host.store.get(`work-report-failed:${report.deliveryId}`)))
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
			const item = await port.workForChat(report.card.workItemId);
			const attempt =
				report.card.attempt && item
					? (
							await listWorkItemAttempts(coreQueryDb(host.env), {
								orgId: item.orgId,
								workItemId: item.id,
								limit: 1,
							})
						).data[0]
					: null;
			if (
				!item ||
				(report.card.waiting?.prompt && !privateChat) ||
				(report.card.attempt && attempt?.id !== report.card.attempt.id)
			) {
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
						// The run's and the Check's own words, which the chat keeps.
						text: visibleWorkReport(
							report.message,
							item.description ?? "",
							attempt?.summary?.slice(0, 4_000) ?? null,
						),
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
				if (!report.deliveryId) throw error;
				workspaceLog.warn("The linked Work result could not be delivered", {
					event: "workspace.work_report_failed",
					error,
				});
				host.store.put(`work-report-failed:${report.deliveryId}`, true);
				await reconcile(scope, report.conversationId, report.card.workItemId);
			}
		}
		storage.delete(key);
	}
}
