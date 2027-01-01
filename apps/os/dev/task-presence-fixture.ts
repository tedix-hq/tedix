import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { personKey } from "@tedix/api-contract/utils/person-key";
import {
	encodeFrame,
	parseClientFrame,
	TASK_DETAILS_ROOM_KEY,
} from "../src/collab/protocol";
import type { CollabVerifiedIdentity } from "../src/collab/presence";
import { handleLocalRpc } from "./local-fixtures";
import { WORK_ITEMS } from "./local-fixtures/work";

/** Sample identities come from the fixture profile handler, never a socket frame. */
export function taskPresenceFixtureUpgrade() {
	const server = new WebSocketServer({ noServer: true });
	const rooms = new Map<
		string,
		Map<
			WebSocket,
			{ peerId: number; user: CollabVerifiedIdentity; present: boolean }
		>
	>();
	let nextPeerId = 0;
	return (request: IncomingMessage, stream: Duplex, head: Buffer): void => {
		const { pathname } = new URL(request.url ?? "/", "http://localhost");
		const match = /^\/collab\/work\/([^/]+)\/([^/]+)$/.exec(pathname);
		if (!match || match[2] !== encodeURIComponent(TASK_DETAILS_ROOM_KEY))
			return;
		const task = WORK_ITEMS.find((item) => item.id === match[1]);
		const sample = request.headers["x-tedix-sample-person"];
		if (
			!task ||
			(task.disposition !== "accepted" && task.disposition !== "proposed") ||
			(sample !== undefined && sample !== "demo-alex")
		) {
			stream.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
			return;
		}
		const profile = handleLocalRpc(
			"/api/rpc/userProfile/getMine",
			"GET",
			undefined,
			undefined,
			undefined,
			sample,
		)?.body as { json: { id: string; name: string } };
		const { id, name } = profile.json;
		void personKey(task.orgId, "human", id)
			.then((key) => {
				if (stream.destroyed) return;
				server.handleUpgrade(request, stream, head, (socket) => {
					const peers = rooms.get(task.id) ?? new Map();
					rooms.set(task.id, peers);
					const peer = {
						peerId: ++nextPeerId,
						user: {
							key,
							displayName: name,
							kind: "human",
							role: "build",
							verified: true,
						} satisfies CollabVerifiedIdentity,
						present: false,
					};
					peers.set(socket, peer);
					const broadcast = () => {
						const frame = encodeFrame({
							t: "presence",
							peers: [...peers.values()]
								.filter(({ present }) => present)
								.map(({ peerId, user }) => [peerId, { user }]),
						});
						for (const client of peers.keys())
							if (client.readyState === WebSocket.OPEN) client.send(frame);
					};
					socket.on("error", () => socket.terminate());
					socket.on("close", () => {
						peers.delete(socket);
						if (peers.size === 0) rooms.delete(task.id);
						else broadcast();
					});
					socket.on("message", (message) => {
						if (parseClientFrame(String(message))?.t !== "presence") return;
						peer.present = true;
						broadcast();
					});
					socket.send(encodeFrame({ t: "hello", peerId: peer.peerId }));
				});
			})
			.catch(() => stream.destroy());
	};
}
