import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	ReadHomeAttachmentInputSchema,
	UploadHomeAttachmentInputSchema,
} from "../schemas/chat-attachments";
import { TediMessageAttachmentSchema } from "../schemas/cognitive-runtime";
import {
	ConversationCapabilityReplayNameSchema,
	ConversationCapabilitySchema,
	ConversationArtifactPinSchema,
	HomeConversationSchema,
	HomeMessageSchema,
	ListHomeConversationsInputSchema,
	ReadHomeConversationEventsInputSchema,
	ReadHomeMessagesInputSchema,
	HomeConversationWaitSchema,
	ListHomeConversationWaitsInputSchema,
	StopHomeConversationWaitInputSchema,
} from "../schemas/kernel-conversations";
import {
	ReadHomeConversationChargesInputSchema,
	HomeConversationChargesSchema,
} from "../schemas/kernel-runs";
import {
	EnqueueHomeMessageInputSchema,
	EnqueueHomeMessageOutputSchema,
} from "../schemas/kernel-runtime";
import { RuntimeStreamReadOutputSchema } from "../schemas/runtime-submissions";

export const kernelRuntimeConversationsContract = {
	listConversationCapabilities: oc
		.route({
			method: "GET",
			path: "/conversations/{conversationId}/capabilities",
			summary: "List named conversation capabilities",
			mcp: { hidden: true, retired: true, scope: "mcp:tedis.read" },
		})
		.input(
			z.strictObject({
				conversationId: z.string().min(1),
				organizationId: z
					.string()
					.optional()
					.describe(
						"Optional explicit organization scope; omitted to use the authenticated principal's organization.",
					),
			}),
		)
		.output(z.object({ capabilities: z.array(ConversationCapabilitySchema) })),

	listConversationArtifactPins: oc
		.route({
			method: "GET",
			path: "/conversations/{conversationId}/artifact-pins",
			summary: "List immutable conversation artifact pins",
			mcp: { hidden: true, retired: true, scope: "mcp:tedis.read" },
		})
		.input(
			z.strictObject({
				conversationId: z.string().min(1),
				organizationId: z
					.string()
					.optional()
					.describe(
						"Optional explicit organization scope; omitted to use the authenticated principal's organization.",
					),
			}),
		)
		.output(z.object({ pins: z.array(ConversationArtifactPinSchema) })),

	attachConversationArtifactPin: oc
		.route({
			method: "POST",
			path: "/conversations/{conversationId}/artifact-pins",
			summary: "Pin an immutable artifact revision",
			description:
				"Pins the current SHA-256 revision of a platform-published single-file artifact as context only. It grants no tools, MCP scopes, policy, or FGA authority.",
			mcp: { hidden: true, retired: true, scope: "mcp:tedis.write" },
		})
		.input(
			z.object({
				conversationId: z.string().min(1),
				organizationId: z
					.string()
					.optional()
					.describe(
						"Optional explicit organization scope; omitted to use the authenticated principal's organization.",
					),
				artifactId: z.string().min(1).max(200),
				replayName: ConversationCapabilityReplayNameSchema,
			}),
		)
		.output(z.object({ pin: ConversationArtifactPinSchema })),

	detachConversationArtifactPin: oc
		.route({
			method: "DELETE",
			path: "/conversations/{conversationId}/artifact-pins/{pinId}",
			summary: "Detach an artifact revision pin",
			mcp: { hidden: true, retired: true, scope: "mcp:tedis.admin" },
		})
		.input(
			z.object({
				conversationId: z.string().min(1),
				organizationId: z
					.string()
					.optional()
					.describe(
						"Optional explicit organization scope; omitted to use the authenticated principal's organization.",
					),
				pinId: z.uuid(),
			}),
		)
		.output(z.object({ detached: z.literal(true), pinId: z.uuid() })),

	attachConversationCapability: oc
		.route({
			method: "POST",
			path: "/conversations/{conversationId}/capabilities",
			summary: "Attach a named conversation capability",
			description:
				"Adds context-only capability metadata. Execution authority remains governed by MCP scopes, capability links, tool policy, and FGA.",
			mcp: { hidden: true, retired: true, scope: "mcp:tedis.write" },
		})
		.input(
			z.object({
				conversationId: z.string().min(1),
				organizationId: z
					.string()
					.optional()
					.describe(
						"Optional explicit organization scope; omitted to use the authenticated principal's organization.",
					),
				capabilityId: z.uuid(),
				replayName: ConversationCapabilityReplayNameSchema,
			}),
		)
		.output(z.object({ capability: ConversationCapabilitySchema })),

	detachConversationCapability: oc
		.route({
			method: "DELETE",
			path: "/conversations/{conversationId}/capabilities/{referenceId}",
			summary: "Detach a named conversation capability",
			mcp: { hidden: true, retired: true, scope: "mcp:tedis.admin" },
		})
		.input(
			z.object({
				conversationId: z.string().min(1),
				organizationId: z
					.string()
					.optional()
					.describe(
						"Optional explicit organization scope; omitted to use the authenticated principal's organization.",
					),
				referenceId: z.uuid(),
			}),
		)
		.output(z.object({ detached: z.literal(true), referenceId: z.uuid() })),

	uploadAttachment: oc
		.route({
			method: "POST",
			path: "/attachments",
			summary: "Upload a private Home chat attachment",
			mcp: { scope: "mcp:tedis.write" },
		})
		.input(UploadHomeAttachmentInputSchema)
		.output(TediMessageAttachmentSchema),
	readAttachment: oc
		.route({
			method: "GET",
			path: "/conversations/{conversationId}/attachment",
			summary: "Read one file sent in a Home conversation",
			description:
				"Returns the file's contents as a data URL to someone who can read the conversation, or null when the file is no longer stored.",
			mcp: { scope: "mcp:tedis.read" },
		})
		.input(ReadHomeAttachmentInputSchema)
		.output(z.object({ attachment: TediMessageAttachmentSchema.nullable() })),
	listConversations: oc
		.route({
			mcp: {
				tool: "list_kernel_runtime_conversations",
				homeAliases: ["list_conversations", "read_conversation_title"],
				homeScope: "mcp:messaging.read",
				endpointScope: "mcp:tedis.read",
			},
			method: "GET",
			path: "/conversations",
			summary: "List Tedix Home conversations",
			description:
				"Lists or searches chats by title: the organization's older Home conversations and, for a signed-in person calling through MCP or the CLI, their own chats in Tedix OS.",
		})
		.input(ListHomeConversationsInputSchema)
		.output(
			z.object({
				conversations: z.array(HomeConversationSchema),
				nextCursor: z.string().nullable().optional(),
			}),
		),

	renameConversation: oc
		.route({
			method: "POST",
			path: "/conversations/{conversationId}/rename",
			summary: "Rename a Tedix Home conversation",
			description:
				"Renames a Home conversation (chat): updates its operator-facing title. Event-sourced: " +
				"writes a `conversation.updated` kernel runtime event whose title " +
				"overlays the derived conversation list.",
			mcp: { scope: "mcp:tedis.write" },
		})
		.input(
			z.object({
				conversationId: z.string().min(1),
				title: z.string().min(1).max(200),
				organizationId: z.string().optional(),
			}),
		)
		.output(z.object({ conversation: HomeConversationSchema })),

	deleteConversation: oc
		.route({
			method: "POST",
			path: "/conversations/{conversationId}/delete",
			summary: "Permanently delete a Tedix Home conversation",
			description:
				"Permanently deletes a Home conversation (chat) and its conversation-owned content. Every active Home run is " +
				"canceled first through the canonical parent/child cascade, including " +
				"delegated and steering child runs. The runtime event ledger, parent run " +
				"rows, submissions, pending approval/wake state, grants, and model-facing " +
				"kernel trace bundles are removed. A content-free tombstone prevents late " +
				"events from reviving the conversation, and a separate audit receipt records " +
				"the destructive action. Accepted Work Items and child-tedi ledgers are not " +
				"conversation-owned and remain intact. The main Home thread is protected.",
			mcp: { scope: "mcp:tedis.admin" },
		})
		.input(
			z.object({
				conversationId: z.string().min(1),
				organizationId: z.string().optional(),
			}),
		)
		.output(
			z.object({
				ok: z.boolean(),
				conversationId: z.string(),
				deletedAt: z.string(),
				hardDeleted: z.literal(true),
				canceledRunCount: z.number().int().nonnegative(),
			}),
		),

	pinConversation: oc
		.route({
			method: "POST",
			path: "/conversations/{conversationId}/pin",
			summary: "Pin or unpin a Tedix Home conversation",
			description:
				"Pins or unpins a Home conversation (chat). Event-sourced — writes " +
				"a `conversation.updated` kernel runtime event with a `pinned` boolean " +
				"marker, the same event kind `renameConversation`/`deleteConversation` " +
				"use. Org-durable and shared across every surface (Tedix OS + CLI), unlike " +
				"the retired per-user `tedi_session_states` pin overlay. Clearable: " +
				"`pinned: false` unpins (sets `pinnedAt` back to null).",
			mcp: { scope: "mcp:tedis.write" },
		})
		.input(
			z.object({
				conversationId: z.string().min(1),
				pinned: z.boolean(),
				organizationId: z.string().optional(),
			}),
		)
		.output(z.object({ conversation: HomeConversationSchema })),

	archiveConversation: oc
		.route({
			method: "POST",
			path: "/conversations/{conversationId}/archive",
			summary: "Archive or restore a Tedix Home conversation",
			description:
				"Archives or restores a Home conversation (chat): a clearable archive marker that keeps the immutable runtime ledger. " +
				"Archived conversations are hidden from ordinary lists and can be restored by " +
				"sending `archived: false`.",
			mcp: { scope: "mcp:tedis.write" },
		})
		.input(
			z.object({
				conversationId: z.string().min(1),
				archived: z.boolean(),
				organizationId: z
					.string()
					.optional()
					.describe(
						"Omitted for the authenticated caller organization; internal operators may supply it only within their authorized tenant scope",
					),
			}),
		)
		.output(z.object({ conversation: HomeConversationSchema })),

	readMessages: oc
		.route({
			mcp: {
				tool: "read_kernel_runtime_messages",
				homeAliases: ["read_home_messages", "read_home_messages_compact"],
				homeScope: "mcp:messaging.read",
				endpointScope: "mcp:tedis.read",
			},
			method: "GET",
			path: "/conversations/{conversationId}/messages",
			summary: "Read Tedix Home conversation messages",
			description:
				"Returns org-scoped Home transcript rows without borrowing a tedi runtime ledger.",
		})
		.input(ReadHomeMessagesInputSchema)
		.output(
			z.object({
				messages: z.array(HomeMessageSchema),
				nextCursor: z.string().nullable().optional(),
			}),
		),

	enqueueMessage: oc
		.route({
			mcp: {
				tool: "enqueue_kernel_runtime_message",
				homeAliases: ["ask"],
				homeScope: "mcp:messaging.write",
				endpointScope: "mcp:tedis.write",
			},
			method: "POST",
			path: "/messages/enqueue",
			summary: "Record or delegate a Tedix Home message",
			description:
				"Records a message and its run. A person's message goes to one of their private chats in Tedix OS, unless it names an older Home conversation or a workspace chat they can use; the returned conversationId says which. Delegated execution remains explicit through delegateToTediId.",
		})
		.input(EnqueueHomeMessageInputSchema)
		.output(EnqueueHomeMessageOutputSchema),

	readConversationCharges: oc
		.route({
			method: "GET",
			path: "/conversations/{conversationId}/charges",
			summary: "Read a Tedix Home conversation's credit usage",
			description:
				"Sums the Tedix credits recorded for the conversation's runs and their delegated child runs. Unsettled usage is not included. Tedis are refused, because other people can read their answers.",
			mcp: { scope: "mcp:billing.read" },
		})
		.input(ReadHomeConversationChargesInputSchema)
		.output(HomeConversationChargesSchema),

	listConversationWaits: oc
		.route({
			method: "GET",
			path: "/conversations/{conversationId}/waits",
			summary: "List what tedis are waiting for in a Home conversation",
			description:
				"Returns the active event triggers that will wake a tedi in this conversation, such as a coding run that has not reported back yet.",
			mcp: { scope: "mcp:tedis.read" },
		})
		.input(ListHomeConversationWaitsInputSchema)
		.output(z.object({ waits: z.array(HomeConversationWaitSchema) })),

	stopConversationWait: oc
		.route({
			method: "POST",
			path: "/conversations/{conversationId}/waits/{subscriptionId}/stop",
			summary: "Stop a tedi waiting in a Home conversation",
			description:
				"Turns off one event trigger that would wake a tedi in this conversation. The tedi is no longer woken when the event arrives.",
			mcp: { scope: "mcp:tedis.write" },
		})
		.input(StopHomeConversationWaitInputSchema)
		.output(z.object({ stopped: z.boolean() })),

	readConversationEvents: oc
		.route({
			method: "GET",
			path: "/conversations/{conversationId}/events",
			summary: "Read a conversation's run-free durable event stream by offset",
			description:
				"Canonical-D1 replay of a Home conversation's durable events that carry no run id — the conversation.updated overlay family (rename, pin, archive) and, once the ledger is purged, the permanent-delete tombstone marker as the stream's terminal frame. Returns the same stream receipt shape as readRunEvents so resume-by-offset clients share one cursor model.",
			mcp: { endpointScope: true, scope: "mcp:tedis.read" },
		})
		.input(ReadHomeConversationEventsInputSchema)
		.output(RuntimeStreamReadOutputSchema),
};
