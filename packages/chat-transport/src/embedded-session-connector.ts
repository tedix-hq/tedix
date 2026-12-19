import { newWebSocketRpcSession } from "capnweb";
import type { EmbeddedRootApi, EmbeddedSessionStub } from "./embedded-contract";

export interface EmbeddedSessionCredentials {
	streamUrl: string;
	token: string;
}

export type EmbeddedSessionConnector = (
	credentials: EmbeddedSessionCredentials,
) => Promise<EmbeddedSessionStub>;

export async function authenticateEmbeddedSocket(
	socket: string | WebSocket,
	token: string,
): Promise<EmbeddedSessionStub> {
	const root = newWebSocketRpcSession<EmbeddedRootApi>(socket);
	try {
		const session = await root.authenticate(token);
		return {
			ping: () => session.ping(),
			readTranscript: () => session.readTranscript(),
			readCompletedTurn: (id) => session.readCompletedTurn(id),
			stream: (input, subscriber) => session.stream(input, subscriber),
			cancel: (id) => session.cancel(id),
			resolvePageTool: (input) => session.resolvePageTool(input),
			listApprovals: () => session.listApprovals(),
			requestApproval: (description) => session.requestApproval(description),
			resolveApproval: (id, approved) => session.resolveApproval(id, approved),
			pin: (summary, page) => session.pin(summary, page),
			callPortableTool: (input) => session.callPortableTool(input),
			rankPortableTools: (input) => session.rankPortableTools(input),
			listConversationCapabilities: () =>
				session.listConversationCapabilities(),
			attachConversationCapability: (input) =>
				session.attachConversationCapability(input),
			detachConversationCapability: (referenceId) =>
				session.detachConversationCapability(referenceId),
			listConversationArtifactPins: () =>
				session.listConversationArtifactPins(),
			attachConversationArtifactPin: (input) =>
				session.attachConversationArtifactPin(input),
			detachConversationArtifactPin: (pinId) =>
				session.detachConversationArtifactPin(pinId),
			metrics: (input) => session.metrics(input),
			onRpcBroken: (callback) => root.onRpcBroken(callback),
			[Symbol.dispose]: () => {
				session[Symbol.dispose]();
				root[Symbol.dispose]();
			},
		};
	} catch (error) {
		root[Symbol.dispose]();
		throw error;
	}
}

export async function connectEmbeddedWebSocket(
	config: EmbeddedSessionCredentials,
): Promise<EmbeddedSessionStub> {
	const url = new URL(config.streamUrl);
	url.pathname = "/chat/capn";
	url.protocol = "wss:";
	return authenticateEmbeddedSocket(url.href, config.token);
}
