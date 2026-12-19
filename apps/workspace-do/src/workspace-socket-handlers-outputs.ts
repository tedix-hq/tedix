import type { ClientFrame } from "./wire-client-frames";
import { control } from "./workspace-socket-frames";
import type {
	WorkspaceSocketAttachment,
	WorkspaceSocketHost,
} from "./workspace-socket-host";

export function createOutputHandlers(host: WorkspaceSocketHost) {
	async function readStaged(
		ws: WebSocket,
		attachment: WorkspaceSocketAttachment,
		frame: Extract<ClientFrame, { type: "read_staged" }>,
	) {
		await host.projection.readStagedOutput(ws, attachment, frame);
	}

	function readLedger(
		ws: WebSocket,
		attachment: WorkspaceSocketAttachment,
		frame: Extract<ClientFrame, { type: "read_ledger" }>,
	) {
		host.bindScope(attachment.scope);
		const page = host.events.historyPage(
			frame.conversationId,
			frame.before,
			frame.limit ?? 500,
		);
		control(ws, {
			type: "ledger.page",
			conversationId: frame.conversationId,
			events: page.events.map((event) => host.withTurnAuthors(event)),
			hasMore: page.more,
		});
	}

	return { readStaged, readLedger };
}
