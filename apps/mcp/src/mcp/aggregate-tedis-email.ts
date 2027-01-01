// Tedi mailbox and outbound email tool specs.
import { SHARED_TEDI_EMAIL_DOMAIN } from "@tedix/api-contract/schemas/tedi-email";
import {
	EMAIL_ADDRESS_CREATE_SCHEMA,
	EMAIL_ADDRESS_DELETE_SCHEMA,
	EMAIL_ADDRESS_LIST_SCHEMA,
	EMAIL_ADDRESS_UPDATE_SCHEMA,
	EMAIL_ATTACHMENT_GET_SCHEMA,
	EMAIL_INBOX_LIST_SCHEMA,
	EMAIL_MESSAGE_SOURCE_GET_SCHEMA,
	EMAIL_SEARCH_SCHEMA,
	EMAIL_SEND_SCHEMA,
	EMAIL_THREAD_READ_SCHEMA,
	ROUTING_POLICY_KEYS_HINT,
} from "./aggregate-tedis-email-schemas";
import {
	MUTATING,
	READ_ONLY,
	type TediToolSpec,
} from "./aggregate-tedis-shared";

export const EMAIL_TOOLS: TediToolSpec[] = [
	{
		// Platform-routed via apps/api `/rpc/tediEmail/sendEmail` → sendTransactionalEmail.
		// Runtime-neutral. `rpcEndpoint` makes this an
		// RPC-transport tool, so the aggregate config carries the selected tedi
		// identity out of band and the handler resolves it to `tediId` for the
		// contract. Mailbox reads ride the same RPC route below.
		name: "send_tedi_email",
		remoteName: "send_tedi_email",
		description: "Send a new outbound email as this tedi.",
		inputSchema: EMAIL_SEND_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "tediEmail/sendEmail",
	},
	// Mailbox reads ride the same aggregate rpc transport as the address tools:
	// the selected tedi is injected as `tediId` and `allowExplicitTediId:false`
	// keeps the read bound to that tedi's own mailbox. `paramMap` whitelists the
	// forwarded fields so no caller input can reach a mutating sibling key
	// (e.g. `markRead` on readThread). Reviewed scopes match the API's
	// AUTHZ.messagingRead guard; `senderTrust` on threads is the verified-sender
	// verdict — a From header or routing allowlist alone is not authentication.
	{
		name: "list_tedi_email_threads",
		remoteName: "list_tedi_email_threads",
		description:
			"List this tedi's mailbox threads with sender, subject, preview and verified senderTrust (trusted only when the sender passed DKIM/DMARC and is allowlisted, a member, or a same-organization tedi address).",
		inputSchema: EMAIL_INBOX_LIST_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "tediEmail/listInbox",
		allowExplicitTediId: false,
		paramMap: {
			status: "status",
			unread: "unread",
			query: "query",
			cursor: "cursor",
			limit: "limit",
		},
	},
	{
		name: "read_tedi_email_thread",
		remoteName: "read_tedi_email_thread",
		description:
			"Read one of this tedi's mailbox threads and its messages. Read-only: it never marks mail read. Trust `senderTrust` on the thread for sender verification, not the From header.",
		inputSchema: EMAIL_THREAD_READ_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "tediEmail/readThread",
		allowExplicitTediId: false,
		paramMap: { threadId: "threadId" },
	},
	{
		name: "search_tedi_email",
		remoteName: "search_tedi_email",
		description:
			"Search this tedi's mailbox by sender, subject, preview and stored text body. Read-only.",
		inputSchema: EMAIL_SEARCH_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "tediEmail/search",
		allowExplicitTediId: false,
		paramMap: { query: "query", limit: "limit" },
	},
	{
		name: "get_tedi_email_attachment",
		remoteName: "get_tedi_email_attachment",
		description:
			"Read metadata and bounded base64 content for one of this tedi's email attachments. Read-only.",
		inputSchema: EMAIL_ATTACHMENT_GET_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "tediEmail/getAttachment",
		allowExplicitTediId: false,
		paramMap: { attachmentId: "attachmentId", maxBytes: "maxBytes" },
	},
	{
		name: "get_tedi_email_message_source",
		remoteName: "get_tedi_email_message_source",
		description:
			"Read the bounded stored raw MIME source or HTML body of one of this tedi's email messages for debugging. Read-only.",
		inputSchema: EMAIL_MESSAGE_SOURCE_GET_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "tediEmail/getMessageSource",
		allowExplicitTediId: false,
		paramMap: { messageId: "messageId", part: "part", maxBytes: "maxBytes" },
	},
	{
		name: "propose_tedi_email_filing",
		remoteName: "propose_tedi_email_filing",
		description:
			"Propose the workspace, folder and file name for each attachment in one of this tedi's mailbox threads, with the reason. Files nothing: only a signed-in person can file, from this tedi's Email page in Team.",
		inputSchema: EMAIL_THREAD_READ_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "tediEmail/proposeFiling",
		allowExplicitTediId: false,
		paramMap: { threadId: "threadId" },
	},
	// Mailbox address self-serve. All four ride the aggregate rpc transport so
	// the selected tedi is injected as `tediId` and the native dispatch gate
	// requires mcp:messaging.read / mcp:messaging.write, matching the API's
	// withAuthorization pairs (packages/mcp-shared reviewed-rpc-endpoint-scopes).
	{
		name: "list_tedi_email_addresses",
		remoteName: "list_tedi_email_addresses",
		description:
			`List this tedi's mailbox addresses ({slug}@${SHARED_TEDI_EMAIL_DOMAIN}, +tag aliases, custom domains) with status and routing policy. ` +
			ROUTING_POLICY_KEYS_HINT,
		inputSchema: EMAIL_ADDRESS_LIST_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "tediEmail/listAddresses",
	},
	{
		name: "create_tedi_email_address",
		remoteName: "create_tedi_email_address",
		description:
			`Create a mailbox for this tedi: {slug}@${SHARED_TEDI_EMAIL_DOMAIN} or {slug}+tag@${SHARED_TEDI_EMAIL_DOMAIN} with an optional inbound routing policy. ` +
			ROUTING_POLICY_KEYS_HINT,
		inputSchema: EMAIL_ADDRESS_CREATE_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "tediEmail/createAddress",
	},
	{
		name: "update_tedi_email_address",
		remoteName: "update_tedi_email_address",
		description:
			"Update a mailbox's status (active, paused, reserved) and/or replace its inbound routing policy, e.g. to set a sender allowlist. " +
			ROUTING_POLICY_KEYS_HINT,
		inputSchema: EMAIL_ADDRESS_UPDATE_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "tediEmail/updateAddress",
	},
	{
		// Named retire_, not delete_: a delete_ name or destructiveHint resolves
		// to mcp:messaging.admin in the native dispatch gate, one tier above the
		// API's mcp:messaging.write guard, which would lock tenant admins out of
		// their own mailbox. Stored threads and messages survive the row removal.
		name: "retire_tedi_email_address",
		remoteName: "retire_tedi_email_address",
		description:
			"Retire a mailbox address so it stops receiving mail; stored threads and messages are kept. To pause instead, use update_tedi_email_address with status=paused.",
		inputSchema: EMAIL_ADDRESS_DELETE_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "tediEmail/deleteAddress",
	},
];
