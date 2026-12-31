import type { WorkItemComment } from "@tedix/api-contract/schemas/work-item-comments";
import type { WorkspaceRecentChat } from "@tedix/api-contract/schemas/workspace-unread";
import type {
	ConversationSummary,
	WorkspaceChatLedgerEvent,
} from "../../src/lib/workspace-chat-protocol";
import { fid, ORG_ID } from "./core";
import { publishLocalFile } from "./files";
import { workItem, WORK_ITEMS } from "./work";

export const SAMPLE_FILE_CREATOR = "demo-alex";
const TASK_ID = fid("70", 0xc1);
const CHAT_ID = fid("96", 0xc1);
const TURN_ID = fid("97", 0xc1);

let sample: ReturnType<typeof buildSample> | undefined;

function buildSample(
	workspace: { id: string; name: string },
	projectId: string,
	builtAt: number,
) {
	const createdAt = new Date(builtAt).toISOString();
	// Make the older file appear under an earlier month even on the last day
	// of a long month.
	const older = new Date(builtAt);
	older.setUTCDate(1);
	older.setUTCMonth(older.getUTCMonth() - 2);
	const bytes = Buffer.from(
		"Cypress price audit\nSample checkout total: €49 including delivery.\n",
	);
	publishLocalFile(
		fid("40", 0xc1),
		{
			workspaceId: workspace.id,
			filename: "Cypress price audit.txt",
			mimeType: "text/plain",
			size: bytes.length,
			bytes,
		},
		SAMPLE_FILE_CREATOR,
		older.toISOString(),
		true,
		"Cypress/Receipts",
	);
	const task = {
		...workItem(
			0xc1,
			"Check the checkout total",
			"accepted",
			null,
			"normal",
			createdAt,
		),
		projectId,
		description:
			"Compare the sample checkout with the listing before replying.",
		sourceIntentId: `workspace:${workspace.id}:task:${TASK_ID}`,
	};
	const comment: WorkItemComment = {
		id: fid("71", 0xc1),
		workItemId: TASK_ID,
		orgId: ORG_ID,
		authorType: "user",
		authorId: SAMPLE_FILE_CREATOR,
		body: "The Cypress delivery fee is already included in the €49 checkout total.",
		metadata: null,
		createdAt,
	};
	const conversation: ConversationSummary = {
		id: CHAT_ID,
		title: "Checkout comparison",
		updatedAt: createdAt,
		lastTurnAt: createdAt,
	};
	const stamp = { conversationId: CHAT_ID, turnId: TURN_ID, at: createdAt };
	const events: WorkspaceChatLedgerEvent[] = [
		{
			...stamp,
			seq: 1,
			type: "turn.started",
			text: "What did the Cypress checkout show?",
			authorId: "dev-operator",
			authorKind: "person",
		},
		{
			...stamp,
			seq: 2,
			type: "assistant.done",
			messageId: fid("97", 0xc2),
			text: "The Cypress basket total was €49 including delivery.",
		},
		{ ...stamp, seq: 3, type: "turn.finished", status: "done", durationMs: 0 },
	];
	const recentChat: WorkspaceRecentChat = {
		workspaceId: workspace.id,
		workspaceName: workspace.name,
		conversationId: CHAT_ID,
		title: conversation.title,
		lastMessageAt: createdAt,
	};
	return { task, comment, conversation, events, recentChat };
}

export function installSearchSample(
	workspace: { id: string; name: string },
	projectId: string,
	builtAt: number,
) {
	sample = buildSample(workspace, projectId, builtAt);
}

export function localSearchWorkItems() {
	return sample ? [...WORK_ITEMS, sample.task] : WORK_ITEMS;
}

export function localSearchTaskCreator(workItemId: string) {
	return sample?.task.id === workItemId ? SAMPLE_FILE_CREATOR : undefined;
}

export function localSearchTaskComments(workItemId: string) {
	return sample?.task.id === workItemId ? [sample.comment] : [];
}

export function localRecentWorkspaceChats() {
	return sample ? [sample.recentChat] : [];
}

export function localWorkspaceChat(workspaceId: string) {
	return sample?.recentChat.workspaceId === workspaceId ? sample : undefined;
}
