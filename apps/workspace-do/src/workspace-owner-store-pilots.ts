import { operationAllowed } from "@tedix/api-contract/schemas/os-collaborators";
import { coreDb, coreQueryDb } from "@tedix/db/core-store/scope";
import { listCalendarCoordinators } from "@tedix/db/queries/calendar-coordinator";
import { listConversationArtifactPins } from "@tedix/db/queries/conversation-artifact-pins";
import { listConversationCapabilities } from "@tedix/db/queries/conversation-capabilities";
import { listConversationSessionPolicies } from "@tedix/db/queries/conversation-session-policies";
import {
	hasKernelConversationGrants,
	listKernelConversationGrants,
} from "@tedix/db/queries/kernel-conversation-access";
import { getKernelConversation } from "@tedix/db/queries/kernel-conversations/reads";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access/roles";
import { listWorkspacePersonalResourceDelegations } from "@tedix/db/queries/personal-resource-delegations";
import { listWorkspaceFeedLedger } from "@tedix/db/queries/workspace-feed/ledger";
import { getWorkspaceFeedCursor } from "@tedix/db/queries/workspace-feed/projection";
import { listWorkspaceOutputIndexCurrent } from "@tedix/db/queries/workspace-feed/read";
import {
	CalendarOwnerStore,
	type CalendarOwnerReadout,
} from "./calendar-owner-store";
import {
	dropConversationPolicyProjection,
	storeConversationProjection,
	type ConversationProjection,
} from "./conversation-projection";
import { withWorkspaceCoreStore } from "./core-store";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import { FeedOwnerStore, type FeedOwnerReadout } from "./feed-owner-store";
import type { WorkspaceStorage } from "./runtime";

interface Host {
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	readonly store: WorkspaceStorage;
	bindScope(scope: WorkspaceScope): void;
	writeOutputs<T>(write: () => Promise<T>): Promise<T>;
}

/**
 * Pilots that copy core rows into this workspace's own store and report
 * parity. Each runs only for the one workspace its environment flag names.
 */
export function createWorkspaceOwnerStorePilots(host: Host) {
	/**
	 * Pilot: bring this workspace's own feed cursor and output index up to the
	 * retained core ledger, resuming from its own cursor (an empty store after
	 * a restore replays from the start), and report how it compares with the
	 * core projection that search still reads.
	 */
	async function syncFeedOwnerStore(
		scope: WorkspaceScope,
	): Promise<FeedOwnerReadout | "disabled"> {
		if (
			host.env.WORKSPACE_FEED_PILOT !==
			JSON.stringify([scope.organizationId, scope.workspaceId])
		)
			return "disabled";
		return withWorkspaceCoreStore(host.env, host.ctx, () =>
			host.writeOutputs(async () => {
				host.bindScope(scope);
				const db = coreDb(host.env);
				const owner = new FeedOwnerStore(host.store);
				const startedAt = owner.cursor();
				for (;;) {
					const cursor = owner.cursor();
					const page = await listWorkspaceFeedLedger(db, {
						...scope,
						fromSeq: cursor + 1,
						limit: 500,
					});
					if (page.length === 0) break;
					const { lastSeq } = host.ctx.storage.transactionSync(() =>
						owner.apply(page),
					);
					if (lastSeq <= cursor) break;
				}
				const rows = await listWorkspaceOutputIndexCurrent(
					coreQueryDb(host.env),
					scope,
				);
				const coreCursor = await getWorkspaceFeedCursor(db, scope);
				return owner.readout(startedAt, coreCursor, rows);
			}),
		);
	}

	/**
	 * Pilot: copy this workspace's calendar coordinator configurations and
	 * personal delegations from core into the owner store (replay-safe, a
	 * stored revocation stays) and report parity. Core stays authoritative.
	 */
	async function syncCalendarOwnerStore(
		scope: WorkspaceScope,
	): Promise<CalendarOwnerReadout | "disabled"> {
		if (
			host.env.WORKSPACE_CALENDAR_PILOT !==
			JSON.stringify([scope.organizationId, scope.workspaceId])
		)
			return "disabled";
		return withWorkspaceCoreStore(host.env, host.ctx, () =>
			host.writeOutputs(async () => {
				host.bindScope(scope);
				const db = coreQueryDb(host.env);
				const configurations = await listCalendarCoordinators(
					db,
					scope.organizationId,
					scope.workspaceId,
				);
				const delegations = await listWorkspacePersonalResourceDelegations(
					db,
					scope,
				);
				const owner = new CalendarOwnerStore(host.store);
				host.ctx.storage.transactionSync(() => {
					for (const c of configurations)
						owner.putConfiguration({
							id: c.id,
							ownerUserId: c.ownerUserId,
							revision: c.revision,
							mode: c.mode,
							configuration: c.configuration,
							updatedAt: c.updatedAt,
						});
					for (const d of delegations)
						owner.putDelegation({
							id: d.id,
							ownerUserId: d.ownerUserId,
							tediId: d.tediId,
							skillId: d.skillId,
							resourceId: d.resourceId,
							operations: d.operations,
							expiresAt: d.expiresAt,
							revokedAt: d.revokedAt,
						});
				});
				return owner.readout(
					configurations,
					delegations.map((d) => ({
						id: d.id,
						ownerUserId: d.ownerUserId,
						revokedAt: d.revokedAt,
						expiresAt: d.expiresAt,
					})),
				);
			}),
		);
	}

	async function readKernelConversationProjection(
		scope: WorkspaceScope,
		input: {
			conversationId: string;
			userId: string;
			includePins: boolean;
			includePolicy?: boolean;
		},
	): Promise<ConversationProjection | "disabled" | null> {
		if (
			host.env.WORKSPACE_CONVERSATION_PILOT !==
			JSON.stringify([scope.organizationId, scope.workspaceId])
		)
			return "disabled";
		return withWorkspaceCoreStore(host.env, host.ctx, () =>
			host.writeOutputs(async () => {
				host.bindScope(scope);
				const db = coreDb(host.env);
				const key = {
					organizationId: scope.organizationId,
					conversationId: input.conversationId,
				};
				const conversation = await getKernelConversation(db, key);
				if (
					conversation?.workspaceId !== scope.workspaceId ||
					conversation.deletedAt
				) {
					dropConversationPolicyProjection(host.store, input.conversationId);
					return null;
				}
				const pins = input.includePins
					? await listConversationArtifactPins(db, { ...key, limit: 201 })
					: undefined;
				if (
					!input.userId ||
					((await hasKernelConversationGrants(db, key)) &&
						!(
							await listKernelConversationGrants(db, {
								...key,
								granteeDescopeUserId: input.userId,
								limit: 1,
							})
						).length)
				) {
					dropConversationPolicyProjection(host.store, input.conversationId);
					return null;
				}
				const role = await readWorkspaceRuntimeRole(
					coreQueryDb(host.env),
					scope,
					{ actorKind: "user", actorId: input.userId },
				);
				if (!operationAllowed(role, "app.chat")) {
					dropConversationPolicyProjection(host.store, input.conversationId);
					return null;
				}
				// Capabilities and session policies are read only after grant and role
				// passed, from the same authoritative rows the API reads.
				const policy = input.includePolicy
					? {
							capabilities: await listConversationCapabilities(db, key),
							sessionPolicies: await listConversationSessionPolicies(db, key),
						}
					: undefined;
				if (
					pins &&
					(pins.length > 200 ||
						new TextEncoder().encode(JSON.stringify(pins)).length > 100_000)
				)
					throw new Error("Conversation pins exceed the workspace pilot limit");
				return host.ctx.storage.transactionSync(() =>
					storeConversationProjection(host.store, {
						conversation,
						pins,
						policy,
					}),
				);
			}),
		);
	}

	return {
		syncFeedOwnerStore,
		syncCalendarOwnerStore,
		readKernelConversationProjection,
	};
}
