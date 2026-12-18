import { callRpc } from "@tedix/api-client/internal";
import type { EmbeddedCapabilityAdapter } from "@tedix/chat-transport/embedded-capability";
import type {
	EmbeddedArtifactPin,
	EmbeddedConversationCapabilitySnapshot,
} from "@tedix/chat-transport/embedded-contract";
import { type EmbeddedClaims, embeddedApi } from "./embedded-api";
import type { ResolvedTedi } from "./isolate-health";

type ConversationAttachmentOperations = Pick<
	EmbeddedCapabilityAdapter,
	| "listConversationCapabilities"
	| "attachConversationCapability"
	| "detachConversationCapability"
	| "listConversationArtifactPins"
	| "attachConversationArtifactPin"
	| "detachConversationArtifactPin"
>;

export function createEmbeddedConversationAttachments(
	env: Cloudflare.Env,
	tedi: ResolvedTedi,
	authenticate: (token: string) => Promise<{ claims: EmbeddedClaims }>,
) {
	const readConversationCapabilities = (
		claims: EmbeddedClaims,
	): Promise<EmbeddedConversationCapabilitySnapshot> => {
		if (!claims.sessionKey || !claims.hostUserId || !tedi.orgId) {
			throw new Error(
				"Embedded conversation capability authority is incomplete",
			);
		}
		return callRpc(
			"tedis/listEmbeddedConversationCapabilities",
			{ tediId: tedi.id, conversationId: claims.sessionKey },
			embeddedApi(env, tedi, claims, "apps:read"),
		);
	};
	const readConversationArtifactPins = (
		claims: EmbeddedClaims,
	): Promise<{ pins: EmbeddedArtifactPin[] }> => {
		if (!claims.sessionKey || !claims.hostUserId || !tedi.orgId) {
			throw new Error("Embedded artifact pin authority is incomplete");
		}
		return callRpc(
			"tedis/listEmbeddedConversationArtifactPins",
			{ tediId: tedi.id, conversationId: claims.sessionKey },
			embeddedApi(env, tedi, claims, "apps:read"),
		);
	};
	const operations: ConversationAttachmentOperations = {
		listConversationCapabilities: async (token) => {
			const { claims } = await authenticate(token);
			return readConversationCapabilities(claims);
		},
		attachConversationCapability: async (token, input) => {
			const { claims } = await authenticate(token);
			if (!claims.sessionKey || !claims.hostUserId || !tedi.orgId) {
				throw new Error(
					"Embedded conversation capability authority is incomplete",
				);
			}
			return callRpc(
				"tedis/attachEmbeddedConversationCapability",
				{
					tediId: tedi.id,
					conversationId: claims.sessionKey,
					capabilityId: input.capabilityId,
					replayName: input.replayName,
					hostUserId: claims.hostUserId,
				},
				embeddedApi(env, tedi, claims, "apps:write"),
			);
		},
		detachConversationCapability: async (token, referenceId) => {
			const { claims } = await authenticate(token);
			if (!claims.sessionKey || !claims.hostUserId || !tedi.orgId) {
				throw new Error(
					"Embedded conversation capability authority is incomplete",
				);
			}
			return callRpc(
				"tedis/detachEmbeddedConversationCapability",
				{
					tediId: tedi.id,
					conversationId: claims.sessionKey,
					referenceId,
					hostUserId: claims.hostUserId,
				},
				embeddedApi(env, tedi, claims, "apps:write"),
			);
		},
		listConversationArtifactPins: async (token) => {
			const { claims } = await authenticate(token);
			return readConversationArtifactPins(claims);
		},
		attachConversationArtifactPin: async (token, input) => {
			const { claims } = await authenticate(token);
			if (!claims.sessionKey || !claims.hostUserId || !tedi.orgId) {
				throw new Error("Embedded artifact pin authority is incomplete");
			}
			return callRpc(
				"tedis/attachEmbeddedConversationArtifactPin",
				{
					tediId: tedi.id,
					conversationId: claims.sessionKey,
					artifactId: input.artifactId,
					replayName: input.replayName,
					hostUserId: claims.hostUserId,
				},
				embeddedApi(env, tedi, claims, "apps:write"),
			);
		},
		detachConversationArtifactPin: async (token, pinId) => {
			const { claims } = await authenticate(token);
			if (!claims.sessionKey || !claims.hostUserId || !tedi.orgId) {
				throw new Error("Embedded artifact pin authority is incomplete");
			}
			return callRpc(
				"tedis/detachEmbeddedConversationArtifactPin",
				{
					tediId: tedi.id,
					conversationId: claims.sessionKey,
					pinId,
					hostUserId: claims.hostUserId,
				},
				embeddedApi(env, tedi, claims, "apps:write"),
			);
		},
	};
	return {
		operations,
		readConversationCapabilities,
		readConversationArtifactPins,
	};
}
