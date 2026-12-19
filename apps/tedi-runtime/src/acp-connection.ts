import type { Connection } from "agents";
import type { SessionMessage } from "agents/sessions";
import type { StreamChatTurnInput } from "./chat-stream-input";
import type { ConversationFacet } from "./conversation-facet";
import { ACTING_USER_HEADER } from "./mcp-authorization";

export type NativeAcpTurnInput = StreamChatTurnInput & {
	actingUserId?: string;
	durableSubmissionId?: string;
	messengerMetadata?: Record<string, unknown>;
	originalUiMessage?: SessionMessage;
	regenerationOf?: string;
};

export type AcpConnection = Pick<Connection, "id" | "send">;

export interface AcpIdentity {
	subject: string;
	actingUserId?: string;
	orgId: string;
	tediId: string;
	canApprove: boolean;
}

export interface NativeAcpHost {
	storage: Pick<DurableObjectStorage, "get" | "put" | "delete" | "list">;
	identity(): { orgId: string; tediId: string };
	waitUntil(promise: Promise<unknown>): void;
	connections(): Iterable<AcpConnection>;
	facet(
		sessionKey: string,
	): Promise<
		Pick<
			ConversationFacet,
			| "resumeConfiguredConversationTurn"
			| "cancelPiTurn"
			| "pendingToolApprovals"
			| "resolveToolApproval"
			| "clearHistory"
			| "historyMessages"
		>
	>;
	runId(clientRequestId: string): string;
	cancelRun(runId: string, reason: string): Promise<void>;
	streamChatTurn(input: NativeAcpTurnInput): Promise<Response>;
	onError(error: unknown): void;
}

export function readAcpIdentity(headers: Headers): AcpIdentity {
	return {
		subject: headers.get("X-Tedi-Auth-Subject") ?? "",
		actingUserId: headers.get(ACTING_USER_HEADER) ?? undefined,
		orgId: headers.get("X-Tedi-Auth-OrgId") ?? "",
		tediId: headers.get("X-Tedi-Auth-TediId") ?? "",
		canApprove: headers.get("X-Tedix-Can-Approve-Tools") === "true",
	};
}
