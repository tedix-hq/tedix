import {
	WorkspaceConnectionReadInputSchema,
	type WorkspaceConnectionDecisionInput,
	type WorkspaceConnectionDecisionResult,
	type WorkspaceConnectionActor,
	type WorkspaceConnectionReadInput,
	type WorkspaceConnectionReadResult,
} from "@tedix/api-contract/schemas/workspace-connection-read";
import type {
	WorkspaceChatDriveInput,
	WorkspaceChatDriveResult,
} from "@tedix/api-contract/schemas/os-workspace-resources";
import type { TenantDataPort } from "./data-port-tenant";
import { boundedEventText } from "./event-ledger";
import { MAX_TOOL_RESULT_CHARS } from "./turn-tool-results";
import type { WorkspaceScope } from "./env";
import type { ConnectionRequest } from "./bindings";
import { CallNotApplied } from "./call-failure";

export interface AccountService {
	availableConnections?(
		input: import("@tedix/api-contract/schemas/workspace-available-connections").WorkspaceConnectionDiscoveryInput,
	): Promise<
		import("@tedix/api-contract/schemas/workspace-available-connections").AvailableWorkspaceConnection[]
	>;
	readLinkedDrive(
		input: WorkspaceChatDriveInput,
	): Promise<WorkspaceChatDriveResult>;
	readLinkedAccount(
		input: WorkspaceConnectionReadInput,
	): Promise<WorkspaceConnectionReadResult>;
	decideLinkedAccountApproval(
		input: WorkspaceConnectionDecisionInput,
	): Promise<WorkspaceConnectionDecisionResult>;
}

export class AccountReadHeld extends Error {
	constructor(readonly approvalId: string) {
		super(
			"Approval required. The connected account action will continue after the person's decision.",
		);
	}
}

export async function listLinkedAccounts(
	data: Pick<TenantDataPort, "listResources">,
	/** Nobody is present, so there is no "for you": list organization accounts. */
	unattended?: boolean,
) {
	return (await data.listResources())
		.filter((source) =>
			unattended
				? source.connectionScope === "organization" && source.kind === "account"
				: source.connectedForYou === true,
		)
		.map(({ id, name, service }) => ({ resourceId: id, name, service }));
}

export function workspaceAccounts(deps: {
	scope: WorkspaceScope;
	conversationId: string;
	actor: WorkspaceConnectionActor;
	data: Pick<TenantDataPort, "listResources" | "describeAccount">;
	api: AccountService;
	requestConnection?: (request: ConnectionRequest) => void;
	approvalRequestId?: string;
	allowStanding?: boolean;
	unattended?: boolean;
	sender?: string;
}) {
	return {
		list: () => listLinkedAccounts(deps.data, deps.unattended),
		describe: (resourceId: string) => {
			if (typeof resourceId !== "string" || !resourceId)
				throw new Error("Name the source by its resourceId.");
			return deps.data.describeAccount(resourceId);
		},
		read: (resourceId: string, toolName: string, args: unknown) =>
			callAccount(resourceId, toolName, args, "read"),
		write: (resourceId: string, toolName: string, args: unknown) =>
			callAccount(resourceId, toolName, args, "write"),
	};

	async function callAccount(
		resourceId: string,
		toolName: string,
		args: unknown,
		operation: "read" | "write",
	) {
		const parsed = WorkspaceConnectionReadInputSchema.safeParse({
			...deps.scope,
			conversationId: deps.conversationId,
			actor: deps.actor,
			...(operation === "write" ? { operation } : {}),
			...(operation === "write" && deps.allowStanding
				? { allowStanding: true }
				: {}),
			...(deps.unattended ? { unattended: true } : {}),
			...(deps.sender ? { sender: deps.sender } : {}),
			resourceId,
			toolName,
			args,
			...(deps.approvalRequestId
				? { approvalRequestId: deps.approvalRequestId }
				: {}),
		});
		if (!parsed.success)
			throw new CallNotApplied(
				"Supply a resourceId, a tool name, and a JSON object of arguments.",
			);
		const result = await deps.api.readLinkedAccount(parsed.data);
		switch (result.status) {
			case "ok": {
				const json = JSON.stringify(result.result);
				return json.length <= MAX_TOOL_RESULT_CHARS
					? result.result
					: {
							truncated: true,
							preview: boundedEventText(json, MAX_TOOL_RESULT_CHARS / 2 - 200),
						};
			}
			case "refused":
				throw new CallNotApplied(result.message);
			case "approval_required":
				if (deps.approvalRequestId)
					throw new CallNotApplied(
						"The approved action is still held by the connection policy.",
					);
				throw new AccountReadHeld(result.approvalId);
			case "not_connected": {
				const resource = (await deps.data.listResources()).find(
					(item) => item.id === resourceId,
				);
				if (resource?.providerId === result.providerId)
					deps.requestConnection?.({
						resourceId,
						resourceName: resource.name,
						service: resource.service,
						providerId: result.providerId,
						connectionScope:
							result.scope === "user" ? "personal" : "organization",
						...(result.reason === "expired" ? { reconnect: true } : {}),
						...(result.connectionInstanceId
							? { connectionInstanceId: result.connectionInstanceId }
							: {}),
						...(operation === "read" &&
						!deps.approvalRequestId &&
						(result.reason === "expired"
							? result.scope === "user" && result.connectionInstanceId
							: (resource.connectionInstanceId ?? null) ===
									(result.connectionInstanceId ?? null) &&
								resource.connectionScope ===
									(result.scope === "user" ? "personal" : "organization"))
							? { resumeRead: true as const }
							: {}),
					});
				throw new CallNotApplied(
					result.reason === "expired"
						? "Reconnect the account before using this source."
						: "Connect the account before using this source.",
				);
			}
		}
	}
}
