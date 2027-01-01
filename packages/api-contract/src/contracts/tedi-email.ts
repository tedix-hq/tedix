import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
/**
 * Tedi Email Contract
 * Internal endpoints for inbound email routing and outbound email sending.
 *
 * Not tagged REST, so it stays out of the public OpenAPI spec.
 */

import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import * as z from "zod";
import { QueryBooleanSchema } from "../schemas/common";
import {
	AddEmailTrustedRecipientInputSchema,
	EmailRoutingPolicySchema,
	EmailTrustedRecipientSchema,
	ListEmailTrustedRecipientsInputSchema,
	ResolveTrustedRecipientSendInputSchema,
	ResolveTrustedRecipientSendOutputSchema,
	RevokeEmailTrustedRecipientInputSchema,
	SHARED_TEDI_EMAIL_DOMAIN,
} from "../schemas/tedi-email";
import {
	EmailAddressKindSchema,
	EmailAddressSchema,
	EmailAddressStatusSchema,
} from "../schemas/tedi-email-addresses";
import {
	InboundEmailInputSchema,
	InboundEmailOutputSchema,
	RecordEmailOutcomeInputSchema,
	RecordEmailOutcomeOutputSchema,
	ReplyEmailInputSchema,
	ReplyEmailOutputSchema,
	SendEmailInputSchema,
	SendEmailOutputSchema,
} from "../schemas/tedi-email-delivery";
import {
	EmailFilingViewSchema,
	FileEmailAttachmentsInputSchema,
	ProposeEmailFilingInputSchema,
	SetEmailFilingAutomaticInputSchema,
} from "../schemas/tedi-email-filing";
import {
	EmailAttachmentSchema,
	EmailMessageSchema,
} from "../schemas/tedi-email-messages";
import {
	EmailThreadSchema,
	EmailThreadStatusSchema,
	EmailThreadSummarySchema,
} from "../schemas/tedi-email-threads";

export const tediEmailContract = oc
	.errors(baseErrors)
	.route({ tags: ["tedi-email"], prefix: "/tediEmail" })
	.router({
		/**
		 * POST /tediEmail/inbound-email -- Persist inbound email in a tedi mailbox
		 * Called by tedi-runtime via the API_SERVICE binding.
		 */
		inboundEmail: oc
			.route({
				method: "POST",
				path: "/inbound-email",
				summary: "Persist inbound email in a tedi mailbox",
				description:
					"Persists parsed email in the resolved tedi mailbox. Tedi runtime separately forwards eligible messages to the Agent.",
				mcp: { retired: true, audience: "service", hidden: true },
			})
			.input(InboundEmailInputSchema)
			.output(InboundEmailOutputSchema),

		/** Content-free, append-only observations; neither arm classifies mail. */
		recordOutcome: oc
			.route({
				method: "POST",
				path: "/outcome",
				summary: "Record an observed email dispatch or runtime outcome",
				description:
					"Service-binding-only outcome receipt for an existing inbound mailbox message. Does not route, send, or triage email.",
				mcp: { retired: true, audience: "service", hidden: true },
			})
			.input(RecordEmailOutcomeInputSchema)
			.output(RecordEmailOutcomeOutputSchema),

		listInbox: oc
			.route({
				method: "GET",
				path: "/inbox",
				summary: "List tedi email inbox threads",
				description:
					"Lists durable mailbox threads for a tedi. Intended for per-tedi MCP email tools.",
				mcp: { scope: "mcp:messaging.read" },
			})
			.input(
				z.strictObject({
					tediId: z.string().uuid(),
					status: EmailThreadStatusSchema.optional(),
					unread: QueryBooleanSchema.optional(),
					query: z.string().min(1).max(200).optional(),
					cursor: z.string().optional(),
					limit: z.coerce.number().int().min(1).max(100).optional(),
				}),
			)
			.output(
				z.object({
					threads: z.array(EmailThreadSummarySchema),
					nextCursor: z.string().nullable(),
				}),
			),

		readThread: oc
			.route({
				method: "GET",
				path: "/threads/{threadId}",
				summary: "Read a tedi email thread",
				description: "Returns a durable mailbox thread and its messages.",
				mcp: { scope: "mcp:messaging.read" },
			})
			.input(
				z.object({
					tediId: z.string().uuid(),
					threadId: z.string().uuid(),
					markRead: QueryBooleanSchema.optional(),
				}),
			)
			.output(
				z.object({
					thread: EmailThreadSchema,
					messages: z.array(EmailMessageSchema),
				}),
			),

		search: oc
			.route({
				method: "GET",
				path: "/search",
				summary: "Search tedi email",
				description:
					"Searches normalized sender, subject, preview, and stored text body for one tedi.",
				mcp: { scope: "mcp:messaging.read" },
			})
			.input(
				z.strictObject({
					tediId: z.string().uuid(),
					query: z.string().min(1).max(500),
					limit: z.coerce.number().int().min(1).max(100).optional(),
				}),
			)
			.output(
				z.object({
					results: z.array(
						z.object({
							message: EmailMessageSchema,
							thread: EmailThreadSchema,
						}),
					),
				}),
			),

		mark: oc
			.route({
				method: "POST",
				path: "/mark",
				summary: "Update tedi email read/archive/spam state",
				description:
					"Marks a tedi email message or thread as read/unread, archived/unarchived, or spam/not-spam.",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.write" },
			})
			.input(
				z
					.object({
						tediId: z.string().uuid(),
						threadId: z.string().uuid().optional(),
						messageId: z.string().uuid().optional(),
						read: z.boolean().optional(),
						archived: z.boolean().optional(),
						spam: z.boolean().optional(),
					})
					.refine((d) => Boolean(d.threadId) || Boolean(d.messageId), {
						message: "threadId or messageId is required",
					}),
			)
			.output(
				z.object({
					ok: z.boolean(),
					threadId: z.string(),
					unreadCount: z.number(),
				}),
			),

		getAttachment: oc
			.route({
				method: "GET",
				path: "/attachments/{attachmentId}",
				summary: "Read a tedi email attachment",
				description:
					"Returns attachment metadata plus base64 content for small stored R2-backed attachments.",
				mcp: { hidden: true, retired: true, scope: "mcp:messaging.read" },
			})
			.input(
				z.object({
					tediId: z.string().uuid(),
					attachmentId: z.string().uuid(),
					maxBytes: z.coerce.number().int().min(1).max(2_000_000).optional(),
				}),
			)
			.output(
				z.object({
					attachment: EmailAttachmentSchema,
					messageId: z.string(),
					contentBase64: z.string().optional(),
					contentType: z.string().nullable().optional(),
					size: z.number().nullable().optional(),
					truncated: z.boolean(),
				}),
			),

		proposeFiling: oc
			.route({
				method: "POST",
				path: "/filing/propose",
				summary: "Propose where a thread's attachments belong",
				description:
					"For each attachment received in one thread: a workspace, folder and file name with the reason. Files nothing. A person files them from the mailbox.",
				mcp: { scope: "mcp:messaging.read" },
			})
			.input(ProposeEmailFilingInputSchema)
			.output(EmailFilingViewSchema),

		fileAttachments: oc
			.route({
				method: "POST",
				path: "/filing/file",
				summary: "File mailed attachments into workspaces",
				description:
					"A signed-in person's yes, as proposed or corrected. Agents cannot call this.",
				mcp: { hidden: true, retired: true, scope: "mcp:messaging.write" },
			})
			.input(FileEmailAttachmentsInputSchema)
			.output(EmailFilingViewSchema),

		setFilingAutomatic: oc
			.route({
				method: "POST",
				path: "/filing/automatic",
				summary: "Turn filing without asking on or off for one sender",
				description: "A signed-in person's choice. Agents cannot call this.",
				mcp: { hidden: true, retired: true, scope: "mcp:messaging.write" },
			})
			.input(SetEmailFilingAutomaticInputSchema)
			.output(z.object({ sender: z.string(), automatic: z.boolean() })),

		getMessageSource: oc
			.route({
				method: "GET",
				path: "/messages/{messageId}/source",
				summary: "Read stored raw or HTML email source",
				description:
					"Returns a bounded UTF-8 view of the stored raw MIME source or HTML body for debugging and rich-email inspection.",
				mcp: { scope: "mcp:messaging.read" },
			})
			.input(
				z.object({
					tediId: z.string().uuid(),
					messageId: z.string().uuid(),
					part: z.enum(["raw", "html"]),
					maxBytes: z.coerce.number().int().min(1).max(500_000).optional(),
				}),
			)
			.output(
				z.object({
					messageId: z.string(),
					part: z.enum(["raw", "html"]),
					content: z.string().optional(),
					contentType: z.string(),
					size: z.number().nullable().optional(),
					truncated: z.boolean(),
				}),
			),

		listAddresses: oc
			.route({
				method: "GET",
				path: "/addresses",
				summary: "List tedi email addresses",
				description:
					"Lists primary, alias, plus, and custom-domain addresses assigned or reserved for a tedi.",
				mcp: { scope: "mcp:messaging.read" },
			})
			.input(
				z.strictObject({
					tediId: z.string().uuid(),
					status: z.enum(["active", "paused", "reserved", "all"]).optional(),
				}),
			)
			.output(z.object({ addresses: z.array(EmailAddressSchema) })),

		listAddressRequests: oc
			.route({
				method: "GET",
				path: "/address-requests",
				summary: "List tedi email provisioning requests",
				description:
					"Platform operator view of reserved, active, and paused tedi email addresses across tenants.",
				mcp: { audience: "platform" },
			})
			.input(
				z.strictObject({
					organizationId: z.string().uuid().optional(),
					tediId: z.string().uuid().optional(),
					status: z.enum(["active", "paused", "reserved", "all"]).optional(),
					domain: z.string().min(1).max(255).optional(),
					kind: EmailAddressKindSchema.optional(),
					limit: z.coerce.number().int().min(1).max(100).optional(),
				}),
			)
			.output(
				z.object({
					addresses: z.array(EmailAddressSchema),
					total: z.number(),
				}),
			),

		createAddress: oc
			.route({
				method: "POST",
				path: "/addresses",
				summary: "Create or request a tedi email address",
				description: `A caller with tedis:update creates and activates \`{slug}@${SHARED_TEDI_EMAIL_DOMAIN}\` (primary) or \`{slug}+{tag}@${SHARED_TEDI_EMAIL_DOMAIN}\` (plus) for its own tedi; alias and custom-domain addresses are reserved until a platform admin provisions them. Tedi JWT callers always reserve.`,
				mcp: { scope: "mcp:messaging.write" },
			})
			.input(
				z.object({
					tediId: z.string().uuid(),
					address: z.string().email(),
					kind: EmailAddressKindSchema,
					/** Defaults to `active` for a self-serve shared-domain address, otherwise `reserved`. */
					status: EmailAddressStatusSchema.optional(),
					routingPolicy: EmailRoutingPolicySchema.optional(),
				}),
			)
			.output(z.object({ address: EmailAddressSchema })),

		updateAddress: oc
			.route({
				method: "POST",
				path: "/addresses/{addressId}",
				summary: "Update a tedi email address",
				description: `Tenant update (tedis:update) of status (active|paused) and routing policy for a primary or plus ${SHARED_TEDI_EMAIL_DOMAIN} address; alias and custom-domain rows stay platform-admin.`,
				mcp: { hidden: true, retired: true, scope: "mcp:messaging.write" },
			})
			.input(
				z.object({
					tediId: z.string().uuid(),
					addressId: z.string().uuid(),
					status: EmailAddressStatusSchema.optional(),
					routingPolicy: EmailRoutingPolicySchema.nullable().optional(),
				}),
			)
			.output(z.object({ address: EmailAddressSchema })),

		deleteAddress: oc
			.route({
				method: "DELETE",
				path: "/addresses/{addressId}",
				summary: "Delete a tedi email address",
				description:
					"Removes a mailbox address so it stops routing; the same authorization as updateAddress. Stored threads and messages are kept.",
				mcp: { hidden: true, retired: true, scope: "mcp:messaging.write" },
			})
			.input(
				z.object({
					tediId: z.string().uuid(),
					addressId: z.string().uuid(),
				}),
			)
			.output(
				z.object({
					deleted: z.boolean(),
					addressId: z.string(),
					address: z.string(),
				}),
			),

		provisionAddress: oc
			.route({
				method: "POST",
				path: "/address-requests/{addressId}/provision",
				summary: "Provision a tedi email address",
				description:
					"Platform-admin activation, pausing, or reservation update for a tedi email address request.",
				mcp: {
					hidden: true,
					retired: true,
					kind: "destructive",
					audience: "platform",
				},
			})
			.input(
				z.object({
					addressId: z.string().uuid(),
					status: EmailAddressStatusSchema,
					routingPolicy: EmailRoutingPolicySchema.optional(),
				}),
			)
			.output(z.object({ address: EmailAddressSchema })),

		/**
		 * POST /tediEmail/send -- Send transactional email on behalf of a tedi or app.
		 *
		 * Outbound delivery uses the Cloudflare Email Service `EMAIL` binding
		 * configured on apps/api. The durable mailbox row is written regardless of
		 * whether the provider accepts the send.
		 *
		 * Either `tediId` (UUID) or `appSlug` must be provided. When `appSlug`
		 * is supplied, the sender uses the onboarded Tedix sending domain.
		 */
		sendEmail: oc
			.route({
				method: "POST",
				path: "/send",
				summary: "Send email from a tedi or app",
				description:
					"Sends outbound email on behalf of a tedi (tediId) or an app (appSlug) through the Cloudflare Email Service binding.",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(SendEmailInputSchema)
			.output(SendEmailOutputSchema),

		replyEmail: oc
			.route({
				method: "POST",
				path: "/reply",
				summary: "Reply to a stored tedi email thread or message",
				description:
					"Sends a reply as a tedi and records the outbound message in the durable mailbox.",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.write" },
			})
			.input(ReplyEmailInputSchema)
			.output(ReplyEmailOutputSchema),

		listTrustedRecipients: oc
			.route({
				method: "GET",
				path: "/trusted-recipients",
				summary: "List a tedi's trusted email recipients",
				description:
					"Exact addresses this tedi may email without a human approval card. Owners and admins only.",
				mcp: { scope: "mcp:messaging.read" },
			})
			.input(ListEmailTrustedRecipientsInputSchema)
			.output(z.object({ recipients: z.array(EmailTrustedRecipientSchema) })),

		addTrustedRecipient: oc
			.route({
				method: "POST",
				path: "/trusted-recipients",
				summary: "Trust an email recipient for a tedi",
				description:
					"Lets this tedi email one exact address without a human approval card. Wildcards and domains are rejected. Owners and admins only; a tedi cannot trust recipients for itself.",
				mcp: { scope: "mcp:messaging.admin" },
			})
			.input(AddEmailTrustedRecipientInputSchema)
			.output(
				z.object({
					recipient: EmailTrustedRecipientSchema,
					created: z.boolean(),
				}),
			),

		revokeTrustedRecipient: oc
			.route({
				method: "POST",
				path: "/trusted-recipients/{recipientId}/revoke",
				summary: "Revoke a trusted email recipient",
				description:
					"Sends to this address need a human approval card again. Owners and admins only.",
				mcp: { scope: "mcp:messaging.admin" },
			})
			.input(RevokeEmailTrustedRecipientInputSchema)
			.output(z.object({ recipient: EmailTrustedRecipientSchema })),

		resolveTrustedRecipientSend: oc
			.route({
				method: "POST",
				path: "/trusted-recipients/resolve-send",
				summary: "Check whether a tedi send goes only to trusted recipients",
				description:
					"Internal service check for the MCP gateway and tedi runtime. Reads the trusted list and any reply target from storage.",
				mcp: { hidden: true, retired: true, audience: "platform" },
			})
			.input(ResolveTrustedRecipientSendInputSchema)
			.output(ResolveTrustedRecipientSendOutputSchema),
	});
