/**
 * Files dropped on a chat in the list, on their way to that chat's message
 * box. The box may not be on screen yet, so they wait here until it takes them.
 */
import { useEffect, useRef } from "react";

let waiting: { chat: string; files: File[] } | null = null;
const boxes = new Set<() => void>();

const chatKey = (workspaceId: string, conversationId: string) =>
	`${workspaceId}:${conversationId}`;

export function dropFilesOnChat(
	workspaceId: string,
	conversationId: string,
	files: File[],
) {
	if (files.length === 0) return;
	waiting = { chat: chatKey(workspaceId, conversationId), files };
	for (const take of [...boxes]) take();
}

/** Hands this chat's message box the files dropped on its row. */
export function useFilesDroppedOnChat(
	workspaceId: string,
	conversationId: string | null,
	enabled: boolean,
	add: (files: File[]) => void,
) {
	const latest = useRef(add);
	latest.current = add;
	useEffect(() => {
		if (!enabled || conversationId === null) return;
		const chat = chatKey(workspaceId, conversationId);
		const take = () => {
			if (waiting?.chat !== chat) return;
			const { files } = waiting;
			waiting = null;
			latest.current(files);
		};
		take();
		boxes.add(take);
		return () => {
			boxes.delete(take);
		};
	}, [workspaceId, conversationId, enabled]);
}
