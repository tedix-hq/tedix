import type { WorkItemComment } from "@tedix/api-contract/schemas/work-item-comments";
import type { WorkspaceChatOutputChange } from "@tedix/api-contract/schemas/workspace-chat-change";
import type { WorkspaceRecentChat } from "@tedix/api-contract/schemas/workspace-unread";
import type {
	ConversationSummary,
	WorkspaceChatLedgerEvent,
} from "../../src/lib/workspace-chat-protocol";
import { APP_RUNTIME_ENTRY, fid, ORG_ID } from "./core";
import { publishLocalFile } from "./files";
import { gadgetHandlers } from "./gadgets-handlers";
import { outputHandlers } from "./outputs-handlers";
import { workItem, WORK_ITEMS } from "./work";

export const SAMPLE_FILE_CREATOR = "demo-alex";
const TASK_ID = fid("70", 0xc1);
const CHAT_ID = fid("96", 0xc1);
const TURN_ID = fid("97", 0xc1);

let sample: ReturnType<typeof buildSample> | undefined;

function sampleReplyChanges(workspaceId: string) {
	const rows = (total: number) => ({
		kind: "sheet" as const,
		columns: ["Item", "Total"],
		rows: [["Cypress basket", total]],
	});
	const apply = (title: string, newer?: number): WorkspaceChatOutputChange => {
		const { output } = outputHandlers["osWorkspaces/outputs/create"]({
			workspaceId,
			title,
			kind: "sheet",
			content: rows(39),
		});
		const { revision } = outputHandlers["osWorkspaces/outputs/revise"]({
			outputId: output.id,
			content: rows(49),
		});
		if (newer !== undefined)
			outputHandlers["osWorkspaces/outputs/revise"]({
				outputId: output.id,
				content: rows(newer),
			});
		return {
			outputId: output.id,
			title,
			revision: revision.revision,
			revisionId: revision.id,
		};
	};
	const { output: file } = outputHandlers["osWorkspaces/outputs/create"]({
		workspaceId,
		title: "Checkout note",
		kind: "document",
		content: {
			kind: "document",
			blocks: [
				{
					type: "paragraph",
					text: "The Cypress basket total includes delivery.",
				},
			],
		},
	});
	const { gadget } = gadgetHandlers["osWorkspaces/gadgets/create"]({
		workspaceId,
		name: "Checkout summary",
	});
	const scope = { workspaceId, gadgetId: gadget.id };
	const { revision: base } = gadgetHandlers["osWorkspaces/gadgets/revise"]({
		...scope,
		manifest: { entry: APP_RUNTIME_ENTRY, capabilities: [] },
		files: {
			"client.js": 'export default function App() { return "Checkout: €39"; }',
		},
	});
	const summary = "Show the total including delivery.";
	const { proposal } = gadgetHandlers["osAppRuntime/proposeEdit"]({
		...scope,
		conversationId: CHAT_ID,
		expectedRevisionId: base.id,
		edits: [{ path: "client.js", before: "€39", after: "€49" }],
		summary,
	});
	const decision = {
		proposalId: proposal.id,
		expectedSequence: proposal.sequence,
		rationale: summary,
	};
	outputHandlers["osWorkspaces/collaboration/accept"](decision);
	outputHandlers["osWorkspaces/collaboration/merge"](decision);
	return {
		outputs: [
			{
				outputId: file.id,
				title: file.title,
				revision: 1,
				revisionId: file.currentRevisionId ?? undefined,
			},
			apply("Checkout totals"),
			apply("Supplier comparison", 53),
		],
		draft: {
			appId: gadget.id,
			name: gadget.name,
			proposalId: proposal.id,
			sequence: proposal.sequence,
			baseRevisionId: base.id,
			files: ["client.js"],
			summary,
		},
	};
}

function buildSample(
	workspace: { id: string; name: string },
	projectId: string,
	builtAt: number,
) {
	const createdAt = new Date(builtAt).toISOString();
	// Keep the old result within the same month across time zones.
	const older = new Date(builtAt);
	older.setUTCDate(15);
	older.setUTCMonth(older.getUTCMonth() - 3);
	const originalAt = older.toISOString();
	const year = new Date(builtAt).getUTCFullYear();
	const taskCreatedAt = new Date(Date.UTC(year - 2, 7, 10, 12)).toISOString();
	const taskFinishedAt = new Date(Date.UTC(year - 1, 1, 10, 12)).toISOString();
	const bytes = Buffer.from(
		"Cypress price audit\nSample checkout total: €49 including delivery.\nDie Lieferkostenabrechnung wurde bereits geprüft.\n",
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
		originalAt,
		true,
		"Cypress/Receipts",
	);
	const task = {
		...workItem(
			0xc1,
			"Check the checkout total",
			"done",
			null,
			"normal",
			taskCreatedAt,
		),
		projectId,
		completedAt: taskFinishedAt,
		landedAt: taskFinishedAt,
		description:
			"Compare the sample checkout with the listing before replying.",
		workspaceId: workspace.id,
	};
	const comment: WorkItemComment = {
		id: fid("71", 0xc1),
		workItemId: TASK_ID,
		orgId: ORG_ID,
		authorType: "user",
		authorId: SAMPLE_FILE_CREATOR,
		body: "The Cypress delivery fee is already included in the €49 checkout total.",
		metadata: null,
		createdAt: originalAt,
	};
	const conversation: ConversationSummary = {
		id: CHAT_ID,
		title: "Checkout comparison",
		updatedAt: createdAt,
		lastTurnAt: createdAt,
	};
	const stamp = { conversationId: CHAT_ID, turnId: TURN_ID, at: originalAt };
	const followUp = {
		conversationId: CHAT_ID,
		turnId: fid("97", 0xc3),
		at: createdAt,
	};
	const changes = sampleReplyChanges(workspace.id);
	const receipts: Extract<
		WorkspaceChatLedgerEvent,
		{ type: "approval.executed" }
	>[] = [
		...changes.outputs.map((output, index) => ({
			...followUp,
			seq: 0,
			type: "approval.executed" as const,
			approvalId: fid("98", index + 1),
			status: "applied" as const,
			output,
		})),
		{
			...followUp,
			seq: 0,
			type: "approval.executed",
			approvalId: fid("98", 4),
			status: "applied",
			change: {
				kind: "work",
				title: task.title,
				workItemId: task.id,
				before: "No checkout note",
				after: "Comment added",
			},
		},
		{
			...followUp,
			seq: 0,
			type: "approval.executed",
			approvalId: fid("98", 5),
			status: "applied",
			change: { kind: "outside" },
		},
	];
	const events: WorkspaceChatLedgerEvent[] = [
		{
			...stamp,
			seq: 1,
			type: "turn.started",
			text: "What did the Cypress basket show?",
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
		{
			...followUp,
			seq: 4,
			type: "turn.started",
			text: "Does the old quote still apply? Update the checkout records and email the team.",
			authorId: "dev-operator",
			authorKind: "person",
		},
		...receipts.flatMap((receipt, index): WorkspaceChatLedgerEvent[] => [
			{
				...followUp,
				seq: 0,
				type: "approval.requested",
				approvalId: receipt.approvalId,
				stepId: `checkout-change-${index}`,
				title:
					receipt.output?.title ??
					(receipt.change?.kind === "work"
						? task.title
						: "Email sent to the team"),
				reason: "Sample checkout update",
				automatic: true,
			},
			{
				...followUp,
				seq: 0,
				type: "approval.decided",
				approvalId: receipt.approvalId,
				by: "dev-operator",
				decision: "approve",
				automatic: true,
			},
			receipt,
		]),
		{ ...followUp, seq: 0, type: "app_draft.staged", draft: changes.draft },
		{
			...followUp,
			seq: 5,
			type: "assistant.done",
			messageId: fid("97", 0xc4),
			text: "The old quote expired. Request a new one before placing an order. Die Lieferkosten Abrechnung liegt im Ordner.",
		},
		{
			...followUp,
			seq: 6,
			type: "turn.finished",
			status: "done",
			durationMs: 0,
		},
	];
	events.forEach((event, index) => {
		event.seq = index + 1;
	});
	const recentChat: WorkspaceRecentChat = {
		workspaceId: workspace.id,
		workspaceName: workspace.name,
		conversationId: CHAT_ID,
		title: conversation.title,
		lastMessageAt: createdAt,
	};
	const replacedBy = {
		workItemId: fid("70", 0xc2),
		title: "Request a new Cypress quote",
		at: createdAt,
	};
	return { task, comment, conversation, events, recentChat, replacedBy };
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

export function localSearchTaskReplacement(workItemId: string) {
	return sample?.task.id === workItemId ? sample.replacedBy : null;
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
