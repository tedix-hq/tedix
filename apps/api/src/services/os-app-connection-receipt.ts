import type { WorkspaceConnectionActor } from "@tedix/api-contract/schemas/workspace-connection-read";
import type { WorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import type { BaseContext } from "../rpc/orpc";
import type { OwnAccessEvaluation } from "./connection-access-check";

export type ConnectionCaller =
	| { kind: "app"; session: WorkspaceAppSession }
	| {
			kind: "agent";
			workspaceId: string;
			conversationId: string;
			actor: WorkspaceConnectionActor;
			operation?: "read" | "write";
	  };

/**
 * The app's Runs tab lists one observation receipt per connection read. It
 * records who read which slot through which account and what the access check
 * found, never the provider data itself.
 */
export function observationReceipt(
	context: BaseContext,
	caller: ConnectionCaller,
	resource: OsWorkspaceResourceRow,
	read: {
		appSlug: string;
		toolId: string;
		actingUserId: string | null;
		tediId: string | undefined;
	},
	access: OwnAccessEvaluation,
) {
	return {
		id: crypto.randomUUID(),
		organizationId: resource.organizationId,
		workspaceId: resource.workspaceId,
		// Agent observations use a conversation namespace; there is no gadget FK.
		gadgetId:
			caller.kind === "app"
				? caller.session.gadgetId
				: `conversation:${caller.conversationId}`,
		...(caller.kind === "app"
			? {
					revisionId: caller.session.revisionId,
					revision: caller.session.revision,
				}
			: {}),
		input: JSON.stringify({
			kind: "connection_observation",
			operation:
				caller.kind === "agent" ? (caller.operation ?? "read") : "read",
			...(caller.kind === "agent"
				? { conversationId: caller.conversationId, actor: caller.actor }
				: {}),
			appSlug: read.appSlug,
			toolId: read.toolId,
			slot: resource.slot,
			providerId: resource.providerId,
			resourceType: resource.resourceType,
			providerResourceId: resource.providerResourceId,
			resourceName: resource.name,
			account:
				resource.connectionScope === "user" ? "personal" : "organization",
			actingUserId: read.actingUserId,
			checkEachPersonsAccess: access.setting,
			ownAccess: access.outcome,
			mode: access.mode,
			wouldDeny: access.wouldDeny,
			containsRestrictedData: access.containsRestrictedData,
		}),
		grantedCapabilities: JSON.stringify([
			caller.kind === "agent" && caller.operation === "write"
				? "connections.execute"
				: "connections.read",
		]),
		policyDecision: JSON.stringify({
			allowed: !access.denied,
			reasons: [
				"connection_observation",
				`own_access:${access.outcome}`,
				...(access.denied ? ["own_access:denied"] : []),
			],
		}),
		createdByKind: read.tediId
			? ("tedi" as const)
			: read.actingUserId
				? ("user" as const)
				: ("service" as const),
		createdById:
			read.tediId ??
			read.actingUserId ??
			(caller.kind === "agent"
				? `workspace-agent:${caller.conversationId}`
				: ""),
		runtimeEnvironment: context.env.ENVIRONMENT,
	};
}
