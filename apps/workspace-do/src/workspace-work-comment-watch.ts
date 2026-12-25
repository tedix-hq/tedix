import type {
	ConversationWorkLink,
	WatchWorkCommentSchema,
	WorkCommentWatchReceipt,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { isWorkspaceGuestTediAllowed } from "@tedix/db/queries/os-workspace-access/tedi";
import {
	getWorkEventHeadSequence,
	hasMatchingWorkCommentEvent,
} from "@tedix/db/queries/work-items/events";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { z } from "zod";
import { CallNotApplied } from "./call-failure";
import type { WorkspaceScope } from "./env";
import { workspaceSessionAccess } from "./session-access";
import type { ConversationWorkLinkHost } from "./workspace-conversation-work-links";

type Turn = { conversationId: string; turnId: string };
type Watch = WorkCommentWatchReceipt & {
	requesterId: string;
	tediId: string | null;
	turnId: string;
	postedTextHash: string;
	afterSequence: number;
	since: string;
};

function watchKey(conversationId: string, workItemId: string) {
	return `work-comment-watch:${conversationId}:${workItemId}`;
}

function subscriptionKey(watchId: string) {
	return `work-subscribe:comment:${watchId}`;
}

export function createWorkspaceWorkCommentWatch(
	host: ConversationWorkLinkHost,
) {
	async function mayReadWork(
		scope: WorkspaceScope,
		turn: Turn,
		watch: {
			requesterId: string;
			tediId: string | null;
			workItemId: string;
		},
	) {
		const session = {
			scope,
			actorId: watch.requesterId,
			actorKind: "user" as const,
			scopes: null,
		};
		const access = await workspaceSessionAccess(host.env, session, true);
		if (access === "unknown")
			throw new Error("Cannot verify Work watch access");
		if (
			access === "denied" ||
			(watch.tediId &&
				!(await isWorkspaceGuestTediAllowed(
					coreQueryDb(host.env),
					scope.organizationId,
					session,
					watch.tediId,
				)))
		)
			return false;
		const privateChat = await host.onlyOpenableBy(scope, watch.requesterId);
		const port = host.tenantDataPort(scope, "user", turn, {
			shared: !privateChat,
		});
		return Boolean(await port.workForChat(watch.workItemId));
	}

	async function register(
		scope: WorkspaceScope,
		turn: Turn,
		{
			workItemId,
			exactText,
			expiresInHours,
		}: z.output<typeof WatchWorkCommentSchema>,
	): Promise<WorkCommentWatchReceipt> {
		const source = host.turn(turn.turnId);
		if (
			source?.actor_kind !== "user" ||
			source.conversation_id !== turn.conversationId
		)
			throw new CallNotApplied(
				"A person must request this watch from this chat",
			);
		const requester = {
			requesterId: source.actor_id,
			tediId: source.tedi_id,
			workItemId,
		};
		if (!(await mayReadWork(scope, turn, requester)))
			throw new CallNotApplied(
				"No Work Item with this id is reachable from this chat",
			);
		const now = Date.now();
		const since = new Date(now).toISOString();
		const [afterSequence, postedTextHash] = await Promise.all([
			getWorkEventHeadSequence(
				coreQueryDb(host.env),
				scope.organizationId,
				workItemId,
			),
			sha256Hex(exactText),
		]);
		const key = watchKey(turn.conversationId, workItemId);
		host.conversationRow(turn.conversationId);
		const receipt = host.ctx.storage.transactionSync(() => {
			const previous = host.store.get<Watch>(key);
			if (previous && previous.expiresAt > since) {
				if (
					previous.requesterId !== requester.requesterId ||
					previous.tediId !== requester.tediId ||
					previous.postedTextHash !== postedTextHash
				)
					throw new CallNotApplied(
						"This chat already has a watch for that Work Item",
					);
				const { watchId, expiresAt } = previous;
				return { watchId, workItemId, expiresAt };
			}
			const watchId = crypto.randomUUID();
			const expiresAt = new Date(
				now + expiresInHours * 3_600_000,
			).toISOString();
			const receipt = { watchId, workItemId, expiresAt };
			const link: ConversationWorkLink = {
				...scope,
				conversationId: turn.conversationId,
				workItemId,
				commentWatch: { id: watchId, expiresAt },
			};
			if (previous) host.store.delete(subscriptionKey(previous.watchId));
			host.store.put("activity-scope", scope);
			host.store.put(key, {
				...receipt,
				...requester,
				turnId: turn.turnId,
				postedTextHash,
				afterSequence,
				since,
			} satisfies Watch);
			host.store.put(subscriptionKey(watchId), link);
			return receipt;
		});
		await host.scheduleAlarm(Date.now());
		return receipt;
	}

	function cancel(
		turn: Turn,
		{ workItemId, watchId }: Pick<Watch, "workItemId" | "watchId">,
	) {
		const source = host.turn(turn.turnId);
		const key = watchKey(turn.conversationId, workItemId);
		return host.ctx.storage.transactionSync(() => {
			const watch = host.store.get<Watch>(key);
			if (
				!watch ||
				watch.watchId !== watchId ||
				source?.actor_kind !== "user" ||
				source.conversation_id !== turn.conversationId ||
				watch.requesterId !== source.actor_id
			)
				return { cancelled: false };
			host.store.delete(key);
			host.store.delete(subscriptionKey(watchId));
			return { cancelled: watch.expiresAt > new Date().toISOString() };
		});
	}

	function isCurrent(link: ConversationWorkLink) {
		return Boolean(
			link.commentWatch &&
			host.store.get<Watch>(watchKey(link.conversationId, link.workItemId))
				?.watchId === link.commentWatch.id,
		);
	}

	async function deliver(
		link: ConversationWorkLink,
	): Promise<"linked" | "gone"> {
		const key = watchKey(link.conversationId, link.workItemId);
		const watch = host.store.get<Watch>(key);
		if (!watch || watch.watchId !== link.commentWatch?.id) return "gone";
		const expired = () => watch.expiresAt <= new Date().toISOString();
		const finish = (notify: boolean) =>
			host.ctx.storage.transactionSync(() => {
				if (!isCurrent(link)) return "gone" as const;
				if (
					notify &&
					!expired() &&
					host.hasConversation(link, link.conversationId) &&
					!host.store.get(`conversation-transfer:${link.conversationId}`)
				) {
					host.events.append(link.conversationId, {
						type: "reminder.posted",
						turnId: `work-comment-watch:${watch.watchId}`,
						workItemId: link.workItemId,
						text: `The requested comment arrived. [Open Work Item](/work/items/${link.workItemId}).`,
					});
				}
				host.store.delete(key);
				host.store.delete(subscriptionKey(watch.watchId));
				return "gone" as const;
			});
		if (expired() || !host.hasConversation(link, link.conversationId))
			return finish(false);
		if (
			!(await hasMatchingWorkCommentEvent(coreQueryDb(host.env), {
				orgId: link.organizationId,
				...watch,
			}))
		)
			return isCurrent(link) ? "linked" : "gone";

		// Access can change while waiting. Never copy the comment or matcher to chat.
		return finish(
			await mayReadWork(
				link,
				{
					conversationId: link.conversationId,
					turnId: watch.turnId,
				},
				watch,
			),
		);
	}

	return { register, cancel, isCurrent, deliver };
}
