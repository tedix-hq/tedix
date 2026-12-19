import { parseProtocolMessage, CHAT_MESSAGE_TYPES } from "agents/chat";
import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import { admitAcpChatRequest } from "./acp-chat-request";
import {
	readAcpIdentity,
	type AcpConnection,
	type AcpIdentity,
	type NativeAcpHost,
} from "./acp-connection";
import {
	pumpNativeAcpResume,
	pumpNativeAcpTurn,
	reportAcpStreamError,
} from "./acp-stream";
import { releaseOnExit } from "./rpc-lifetime";

/** Agents wire transport over native Pi facets; the host owns run authority and effects. */
export class NativeAcpChannel {
	constructor(private readonly host: NativeAcpHost) {}
	async onConnect(connection: AcpConnection, request: Request): Promise<void> {
		const identity = readAcpIdentity(request.headers);
		await this.host.storage.put(`pi:acp:identity:${connection.id}`, identity);
		const url = new URL(request.url);
		const sessionKey =
			url.searchParams.get("sessionKey") ?? DEFAULT_SESSION_KEY;
		await this.host.storage.put(`pi:acp:session:${connection.id}`, sessionKey);
		if (
			!identity.subject ||
			identity.orgId !== this.host.identity().orgId ||
			identity.tediId !== this.host.identity().tediId
		) {
			connection.send(
				JSON.stringify({
					type: CHAT_MESSAGE_TYPES.CHAT_MESSAGES,
					messages: [],
				}),
			);
			return;
		}
		const facet = await this.host.facet(sessionKey);
		using _facet = releaseOnExit(facet);
		connection.send(
			JSON.stringify({
				type: CHAT_MESSAGE_TYPES.CHAT_MESSAGES,
				messages: await facet.historyMessages(),
			}),
		);
	}
	async onClose(connection: AcpConnection): Promise<void> {
		await this.host.storage.delete([
			`pi:acp:identity:${connection.id}`,
			`pi:acp:session:${connection.id}`,
			`pi:acp:active:${connection.id}`,
		]);
		const cancelEntries = await this.host.storage.list({
			prefix: `pi:acp:${connection.id}:`,
		});
		const cancelKeys = [...cancelEntries.keys()];
		for (let offset = 0; offset < cancelKeys.length; offset += 128)
			await this.host.storage.delete(cancelKeys.slice(offset, offset + 128));
	}
	async onMessage(
		connection: AcpConnection,
		raw: string | ArrayBuffer,
	): Promise<boolean> {
		if (typeof raw !== "string") return false;
		const event = parseProtocolMessage(raw);
		if (!event) return false;
		if (event.type === "messages") return true; // Flat client transcript writes are never authoritative.
		if (
			event.type === "stream-resume-request" ||
			event.type === "stream-resume-ack"
		) {
			const identity = await this.host.storage.get<AcpIdentity>(
				`pi:acp:identity:${connection.id}`,
			);
			const sessionKey = await this.host.storage.get<string>(
				`pi:acp:session:${connection.id}`,
			);
			if (
				!identity?.subject ||
				identity.orgId !== this.host.identity().orgId ||
				identity.tediId !== this.host.identity().tediId ||
				!sessionKey
			)
				throw new Error("Authenticated ACP resume identity required");
			const owned = await this.host.storage.get<{
				sessionKey: string;
				clientRequestId: string;
				requestId: string;
			}>(
				`pi:acp:owned:${encodeURIComponent(identity.subject)}:${encodeURIComponent(sessionKey)}`,
			);
			if (
				!owned ||
				(event.type === "stream-resume-ack" && event.id !== owned.requestId)
			) {
				if (event.type === "stream-resume-request")
					connection.send(
						JSON.stringify({
							type: CHAT_MESSAGE_TYPES.STREAM_RESUME_NONE,
							...(event.probeId ? { probeId: event.probeId } : {}),
						}),
					);
				return true;
			}
			await this.host.storage.put({
				[`pi:acp:active:${connection.id}`]: owned,
				[`pi:acp:${connection.id}:${owned.requestId}`]: owned,
			});
			if (event.type === "stream-resume-request") {
				connection.send(
					JSON.stringify({
						type: CHAT_MESSAGE_TYPES.STREAM_RESUMING,
						id: owned.requestId,
						...(event.probeId ? { probeId: event.probeId } : {}),
					}),
				);
				return true;
			}
			const facet = await this.host.facet(owned.sessionKey);
			using _facet = releaseOnExit(facet);
			const stream = await facet.resumeConfiguredConversationTurn(
				owned.clientRequestId,
			);
			if (!stream) {
				connection.send(
					JSON.stringify({
						type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
						id: owned.requestId,
						body: "",
						done: true,
						replay: true,
					}),
				);
				return true;
			}
			this.host.waitUntil(
				pumpNativeAcpResume(connection, owned.requestId, stream).catch(
					(error) =>
						reportAcpStreamError(this.host, connection, owned.requestId, error),
				),
			);
			return true;
		}
		if (event.type === "cancel") {
			const admitted = await this.host.storage.get<{
				sessionKey: string;
				clientRequestId: string;
			}>(`pi:acp:${connection.id}:${event.id}`);
			if (!admitted) return true;
			const runId = this.host.runId(admitted.clientRequestId);
			await this.host.cancelRun(runId, "run cancelled");
			const facet = await this.host.facet(admitted.sessionKey);
			using _facet = releaseOnExit(facet);
			await facet.cancelPiTurn();
			return true;
		}
		if (event.type === "tool-approval") {
			const identity = await this.host.storage.get<AcpIdentity>(
				`pi:acp:identity:${connection.id}`,
			);
			if (
				!identity?.canApprove ||
				!identity.subject ||
				identity.orgId !== this.host.identity().orgId ||
				identity.tediId !== this.host.identity().tediId
			)
				throw new Error(
					"Authenticated operator tool approval authority required",
				);
			const admitted = await this.host.storage.get<{
				sessionKey: string;
				clientRequestId: string;
			}>(`pi:acp:active:${connection.id}`);
			if (!admitted)
				throw new Error("Tool approval has no owned conversation request");
			const runId = this.host.runId(admitted.clientRequestId);
			const facet = await this.host.facet(admitted.sessionKey);
			using _facet = releaseOnExit(facet);
			const pending = (await facet.pendingToolApprovals()).filter(
				(approval) =>
					approval.runId === runId && approval.toolCallId === event.toolCallId,
			);
			if (pending.length !== 1)
				throw new Error(
					"Tool approval does not belong to the current owned run",
				);
			const approval = pending[0];
			if (!approval) throw new Error("Tool approval unavailable");
			await facet.resolveToolApproval({
				approvalId: approval.approvalId,
				approved: event.approved,
				userId: identity.subject,
			});
			return true;
		}
		if (event.type === "clear") {
			const identity = await this.host.storage.get<AcpIdentity>(
				`pi:acp:identity:${connection.id}`,
			);
			const sessionKey = await this.host.storage.get<string>(
				`pi:acp:session:${connection.id}`,
			);
			if (
				!identity?.subject ||
				identity.orgId !== this.host.identity().orgId ||
				identity.tediId !== this.host.identity().tediId ||
				!sessionKey
			)
				throw new Error("Authenticated ACP clear identity required");
			const admitted = await this.host.storage.get<{
				sessionKey: string;
				clientRequestId: string;
			}>(`pi:acp:active:${connection.id}`);
			if (admitted && admitted.sessionKey === sessionKey) {
				const runId = this.host.runId(admitted.clientRequestId);
				await this.host.cancelRun(runId, "conversation cleared");
			}
			const facet = await this.host.facet(sessionKey);
			using _facet = releaseOnExit(facet);
			await facet.cancelPiTurn();
			await facet.clearHistory();
			await this.host.storage.delete(`pi:acp:active:${connection.id}`);
			const owned = await this.host.storage.get<{ clientRequestId: string }>(
				`pi:acp:owned:${encodeURIComponent(identity.subject)}:${encodeURIComponent(sessionKey)}`,
			);
			if (owned)
				await this.host.storage.delete(
					`pi:acp:owned:${encodeURIComponent(identity.subject)}:${encodeURIComponent(sessionKey)}`,
				);
			const priorInputs = await this.host.storage.list({
				prefix: `pi:acp:user:${encodeURIComponent(identity.subject)}:${encodeURIComponent(sessionKey)}:`,
			});
			const priorInputKeys = [...priorInputs.keys()];
			for (let offset = 0; offset < priorInputKeys.length; offset += 128)
				await this.host.storage.delete(
					priorInputKeys.slice(offset, offset + 128),
				);
			// Clearing the runtime view retains the canonical D1 conversation ledger.
			for (const peer of this.host.connections()) {
				const peerIdentity = await this.host.storage.get<AcpIdentity>(
					`pi:acp:identity:${peer.id}`,
				);
				if (
					peerIdentity?.subject !== identity.subject ||
					peerIdentity.orgId !== identity.orgId ||
					peerIdentity.tediId !== identity.tediId
				)
					continue;
				if (
					(await this.host.storage.get<string>(`pi:acp:session:${peer.id}`)) !==
					sessionKey
				)
					continue;
				peer.send(JSON.stringify({ type: CHAT_MESSAGE_TYPES.CHAT_CLEAR }));
				peer.send(
					JSON.stringify({
						type: CHAT_MESSAGE_TYPES.CHAT_MESSAGES,
						messages: [],
					}),
				);
			}
			return true;
		}
		if (event.type === "tool-result")
			throw new Error("This runtime exposes server-resolved tools only");
		if (event.type !== "chat-request") return true;
		if (event.init.method !== "POST") return true;
		const input = await admitAcpChatRequest(
			this.host,
			connection,
			event.id,
			event.init.body,
		);
		this.host.waitUntil(
			pumpNativeAcpTurn(this.host, connection, event.id, input).catch((error) =>
				reportAcpStreamError(this.host, connection, event.id, error),
			),
		);
		return true;
	}
}
