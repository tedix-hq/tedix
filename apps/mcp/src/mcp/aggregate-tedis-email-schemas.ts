import { SHARED_TEDI_EMAIL_DOMAIN } from "@tedix/api-contract/schemas/tedi-email";
import type { ToolInputJsonSchema } from "@tedix/api-contract/schemas/tools";

export const EMAIL_INBOX_LIST_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		status: {
			type: "string",
			enum: ["open", "archived", "spam", "all"],
		},
		unread: { type: "boolean" },
		query: { type: "string" },
		cursor: { type: "string" },
		limit: { type: "integer", minimum: 1, maximum: 100 },
	},
	additionalProperties: false,
};

// Deliberately no `markRead`: the aggregate read tools are read-only, and a
// paramMap whitelist (not the schema alone) keeps a caller-supplied markRead
// from ever reaching `tediEmail/readThread`.
export const EMAIL_THREAD_READ_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		threadId: { type: "string", format: "uuid" },
	},
	required: ["threadId"],
	additionalProperties: false,
};

export const EMAIL_SEARCH_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		query: { type: "string" },
		limit: { type: "integer", minimum: 1, maximum: 100 },
	},
	required: ["query"],
	additionalProperties: false,
};

const EMAIL_RECIPIENT_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		email: { type: "string", format: "email" },
		name: { type: "string" },
	},
	required: ["email"],
	additionalProperties: false,
};

export const EMAIL_SEND_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		to: {
			type: "array",
			items: EMAIL_RECIPIENT_SCHEMA,
			minItems: 1,
			maxItems: 50,
		},
		cc: {
			type: "array",
			items: EMAIL_RECIPIENT_SCHEMA,
			maxItems: 50,
		},
		bcc: {
			type: "array",
			items: EMAIL_RECIPIENT_SCHEMA,
			maxItems: 50,
		},
		subject: { type: "string" },
		text: { type: "string" },
		html: { type: "string" },
		replyTo: EMAIL_RECIPIENT_SCHEMA,
		threadId: { type: "string", format: "uuid" },
	},
	required: ["to", "subject"],
	additionalProperties: false,
};

export const EMAIL_ATTACHMENT_GET_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		attachmentId: { type: "string", format: "uuid" },
		maxBytes: { type: "integer" },
	},
	required: ["attachmentId"],
	additionalProperties: false,
};

export const EMAIL_MESSAGE_SOURCE_GET_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		messageId: { type: "string", format: "uuid" },
		part: { type: "string", enum: ["raw", "html"] },
		maxBytes: { type: "integer" },
	},
	required: ["messageId", "part"],
	additionalProperties: false,
};

export const EMAIL_ADDRESS_LIST_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		status: {
			type: "string",
			enum: ["active", "paused", "reserved", "all"],
		},
	},
	additionalProperties: false,
};

/**
 * Mirrors `EmailRoutingPolicySchema` (packages/api-contract/src/schemas/
 * tedi-email.ts). Strict on both sides: the inbound policy reads exactly these
 * keys, so an unknown key is rejected rather than silently ignored.
 */
const EMAIL_ROUTING_POLICY_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		allowedSenders: {
			type: "array",
			items: { type: "string" },
			maxItems: 200,
			description:
				'Trusted senders: full lowercase emails ("ceo@example.com") or @domain suffixes ("@example.com"). A match is trusted only when the message passed DKIM or DMARC for that domain. Replaces the whole list on update.',
		},
		untrustedSenders: {
			type: "string",
			enum: ["deliver", "quarantine"],
			description:
				"Disposition for senders not in allowedSenders: deliver runs a reply-only turn; quarantine stores the message as spam and never reaches the model.",
		},
		spamThreshold: {
			type: "number",
			minimum: 0,
			maximum: 20,
			description:
				"Spam score (0-20, default 5) at or above which inbound mail is quarantined regardless of sender.",
		},
		source: {
			type: "string",
			maxLength: 100,
			description: "Optional provenance label for who or what set this policy.",
		},
	},
	additionalProperties: false,
};

export const EMAIL_ADDRESS_CREATE_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		address: {
			type: "string",
			format: "email",
			description: `Mailbox to create for this tedi: {slug}@${SHARED_TEDI_EMAIL_DOMAIN} (kind primary) or {slug}+tag@${SHARED_TEDI_EMAIL_DOMAIN} (kind plus) activate immediately; alias and custom_domain addresses are reserved until a platform admin provisions them.`,
		},
		kind: {
			type: "string",
			enum: ["primary", "plus", "alias", "custom_domain"],
		},
		routingPolicy: EMAIL_ROUTING_POLICY_SCHEMA,
	},
	required: ["address", "kind"],
	additionalProperties: false,
};

export const EMAIL_ADDRESS_UPDATE_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		addressId: { type: "string", format: "uuid" },
		status: {
			type: "string",
			enum: ["active", "paused"],
			description:
				"active receives mail; paused keeps the address and its threads but stops routing. Omit to leave the status unchanged.",
		},
		routingPolicy: {
			anyOf: [EMAIL_ROUTING_POLICY_SCHEMA, { type: "null" }],
			description:
				"Replaces the whole routing policy; null clears it (default routing). Omit to leave it unchanged.",
		},
	},
	required: ["addressId"],
	additionalProperties: false,
};

export const EMAIL_ADDRESS_DELETE_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		addressId: { type: "string", format: "uuid" },
	},
	required: ["addressId"],
	additionalProperties: false,
};

export const ROUTING_POLICY_KEYS_HINT =
	"routingPolicy keys: allowedSenders = sender emails or @domain suffixes trusted only with a DKIM/DMARC pass; untrustedSenders = deliver (reply-only turn) | quarantine (stored as spam, no model) for everyone else; spamThreshold = spam score 0-20 (default 5) at or above which mail is quarantined.";
