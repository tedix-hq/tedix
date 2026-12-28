import { announceUnreadChange } from "@tedix/db/core-store/work-change";
import type {
	ChatGroups,
	ChatGroupsChange,
} from "@tedix/api-contract/schemas/chat-groups";
import type { WorkspaceRpc } from "./workspace-rpc";
import { trackWorkspaceWaitUntil } from "./core-store";
import {
	durableObjectIdFromName,
	durableObjectStubByName,
} from "@tedix/worker-kit/durable-objects";
import {
	applyPersonChats,
	changePersonChatGroups as changeGroupsInStore,
	conversationParticipants,
	forgetPersonChatWorkspace as forgetWorkspaceInStore,
	listPersonChats as listChatsInStore,
	PERSON_CHATS_SCHEMA,
	personChatGroups as groupsInStore,
	personChatsIn,
	personChatsName,
	personChatWorkspaces,
	personHasChatIn,
	queuePersonChats,
	renameGroupedChat as renameGroupedInStore,
	type PersonChat,
	type PersonChatEntry,
	type PersonChatsOwner,
	type PersonChatsSnapshot,
} from "./person-chats";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import { workspaceLog } from "./log";
import { personChatsStub } from "./workspace-service-stubs";
import type { WorkspaceStorage } from "./runtime";

interface Host {
	readonly ctx: DurableObjectState;
	readonly store: WorkspaceStorage;
	readonly env: WorkspaceEnv;
	bindScope(scope: WorkspaceScope): void;
	serializeActivity<T>(operation: () => Promise<T>): Promise<T>;
	conversationTediId(conversationId: string): string | null;
}

export function createWorkspacePersonChats(host: Host) {
	/**
	 * The person-chats object for `owner`: a Home index, never a workspace
	 * store, and only ever for the one person it was first written for.
	 */
	function personChatsStore(owner: PersonChatsOwner) {
		// Compare IDs: an object first opened by raw ID, as reports do, has no name.
		const expected = durableObjectIdFromName(
			host.env.WORKSPACE,
			host.env,
			personChatsName(owner),
		);
		if (!expected.equals(host.ctx.id))
			throw new Error("Chat index owner does not match this object");
		if (storeIdentity())
			throw new Error("A workspace store is not a chat index");
		const kept = host.store.get<PersonChatsOwner>("person-chats-owner");
		if (
			kept &&
			(kept.organizationId !== owner.organizationId ||
				kept.userId !== owner.userId)
		)
			throw new Error("Chat index owner does not match the stored owner");
		if (!kept)
			host.store.put("person-chats-owner", {
				organizationId: owner.organizationId,
				userId: owner.userId,
			});
		host.store.run(PERSON_CHATS_SCHEMA);
		return host.store;
	}

	/** A workspace store sends one person's chats there; see person-chats.ts. */
	function recordPersonChats(
		owner: PersonChatsOwner,
		snapshot: PersonChatsSnapshot,
	): boolean {
		const store = personChatsStore(owner);
		let applied = false;
		host.ctx.storage.transactionSync(() => {
			applied = applyPersonChats(store, snapshot);
		});
		return applied;
	}

	/** One person's chats across workspaces, newest first; readers check access. */
	function listPersonChats(owner: PersonChatsOwner, limit = 100): PersonChat[] {
		return listChatsInStore(
			personChatsStore(owner),
			Math.max(1, Math.min(limit, 200)),
		);
	}

	function listPersonChatWorkspaces(
		owner: PersonChatsOwner,
		withoutListed = false,
	): string[] {
		return personChatWorkspaces(personChatsStore(owner), withoutListed);
	}

	/** Counts archived chats too; the caller checks access. */
	function hasPersonChat(scope: WorkspaceScope, userId: string): boolean {
		host.bindScope(scope);
		return personHasChatIn(host.store, userId);
	}

	const withTedi = (chat: PersonChatEntry): PersonChatEntry => {
		const tediId = host.conversationTediId(chat.conversationId);
		return tediId ? { ...chat, tediId } : chat;
	};

	/** This workspace's chats past what the index keeps; the caller checks access. */
	function listPersonChatsBefore(
		scope: WorkspaceScope,
		userId: string,
		before: { at: string; id: string },
		limit: number,
	): PersonChatEntry[] {
		host.bindScope(scope);
		return personChatsIn(
			host.store,
			userId,
			before,
			Math.max(1, Math.min(limit, 101)),
		).map(withTedi);
	}

	/** Drops a workspace the person can no longer open. */
	function forgetPersonChatWorkspace(
		owner: PersonChatsOwner,
		workspaceId: string,
	) {
		forgetWorkspaceInStore(personChatsStore(owner), workspaceId);
	}

	function personChatGroups(owner: PersonChatsOwner): ChatGroups {
		return { groups: groupsInStore(personChatsStore(owner)) };
	}

	/** The person's other open screens read their list again. */
	function changePersonChatGroups(
		owner: PersonChatsOwner,
		change: ChatGroupsChange,
	): ChatGroups {
		const result = changeGroupsInStore(personChatsStore(owner), change);
		if (!result.refused)
			announceUnreadChange(owner.organizationId, { userId: owner.userId });
		return result;
	}

	function renameGroupedChat(
		owner: PersonChatsOwner,
		from: string,
		to: string,
	) {
		renameGroupedInStore(personChatsStore(owner), from, to);
	}

	/** Before a moved chat leaves this workspace: its people keep it grouped. */
	async function keepMovedChatGrouped(
		scope: WorkspaceScope,
		conversationId: string,
		destination: { workspaceId: string; conversationId: string },
	): Promise<void> {
		await Promise.all(
			conversationParticipants(host.store, conversationId).map((userId) => {
				const owner = { organizationId: scope.organizationId, userId };
				return personChatsStub(host.env, owner).renameGroupedChat(
					owner,
					`ws:${scope.workspaceId}:${conversationId}`,
					`ws:${destination.workspaceId}:${destination.conversationId}`,
				);
			}),
		);
	}

	function personChatSequence(
		owner: PersonChatsOwner,
		workspaceId: string,
	): number {
		return (
			personChatsStore(owner).exec<{ seq: number }>(
				"SELECT seq FROM person_chat_workspaces WHERE workspace_id = ?",
				workspaceId,
			)[0]?.seq ?? 0
		);
	}

	/** After restore, include pre-restore participants whose chats are now absent. */
	async function rebuildPersonChats(
		scope: WorkspaceScope,
		previousUserIds: string[] = [],
	): Promise<void> {
		host.bindScope(scope);
		const users = host.store
			.exec<{ actor_id: string }>(
				"SELECT DISTINCT actor_id FROM turns WHERE actor_kind = 'user'",
			)
			.map((row) => row.actor_id);
		markPersonChats([...new Set([...users, ...previousUserIds])]);
		await host.serializeActivity(() => flushPersonChats());
	}

	/** `flushPersonChats` sends what this queues. */
	const markPersonChats = (userIds: readonly string[]) =>
		queuePersonChats(host.store, userIds);

	/** The workspace this store serves, once it has been bound. */
	function storeIdentity(): WorkspaceScope | undefined {
		const [row] = host.store.exec<{
			organization_id: string;
			workspace_id: string;
		}>(
			"SELECT organization_id, workspace_id FROM tenant_store_identity WHERE slot = 1",
		);
		return row
			? { organizationId: row.organization_id, workspaceId: row.workspace_id }
			: undefined;
	}

	/**
	 * Sends queued chat lists now, in line with the activity flushes. The open
	 * screens of `notify` then read their lists again: the rows from workspaces
	 * they are not in have no other way to hear of a change.
	 */
	function flushPersonChatsSoon(notify: readonly string[] = []) {
		trackWorkspaceWaitUntil(
			host.ctx,
			host
				.serializeActivity(() => flushPersonChats())
				.catch(() => {})
				.then(() => {
					const identity = notify.length ? storeIdentity() : undefined;
					if (!identity) return;
					for (const userId of notify)
						announceUnreadChange(identity.organizationId, { userId });
				}),
		);
	}

	/**
	 * Sends each queued person a fresh snapshot of their chats here. A failed
	 * send stays queued for the next flush; a person queued again while a send
	 * was out stays queued, so the newer list goes too.
	 */
	async function flushPersonChats(): Promise<void> {
		const pending =
			host.store.get<Record<string, number>>("person-chats-pending") ?? {};
		if (!Object.keys(pending).length) return;
		const identity = storeIdentity();
		if (!identity) return;
		for (const [userId, mark] of Object.entries(pending)) {
			const owner = { organizationId: identity.organizationId, userId };
			try {
				const index = durableObjectStubByName(
					host.env.WORKSPACE,
					host.env,
					personChatsName(owner),
				) as unknown as WorkspaceRpc;
				// Read the consumer's floor before building a fresh snapshot. A
				// restored producer may be behind; never renumber an old payload.
				const kept = await index.personChatSequence(
					owner,
					identity.workspaceId,
				);
				const seq =
					Math.max(kept, host.store.get<number>("person-chats-seq") ?? 0) + 1;
				host.store.put("person-chats-seq", seq);
				const applied = await index.recordPersonChats(owner, {
					workspaceId: identity.workspaceId,
					seq,
					chats: personChatsIn(host.store, userId).map(withTedi),
				});
				if (!applied) continue;
				const left =
					host.store.get<Record<string, number>>("person-chats-pending") ?? {};
				if (left[userId] === mark) {
					delete left[userId];
					host.store.put("person-chats-pending", left);
				}
			} catch (error) {
				workspaceLog.warn("Home chat list update queued for retry", {
					event: "workspace.person_chats_retry",
					error,
				});
			}
		}
	}
	return {
		recordPersonChats,
		listPersonChats,
		listPersonChatWorkspaces,
		hasPersonChat,
		listPersonChatsBefore,
		forgetPersonChatWorkspace,
		personChatGroups,
		changePersonChatGroups,
		renameGroupedChat,
		keepMovedChatGrouped,
		personChatSequence,
		rebuildPersonChats,
		markPersonChats,
		flushPersonChatsSoon,
		flushPersonChats,
	};
}
