export const INTERACTION_REPLY_EVENT = "work.interaction.responded";

export const interactionReplyEventDefinition = {
	name: INTERACTION_REPLY_EVENT,
	description:
		"A response was saved to a Tedix Interaction. Poll the response ledger, or subscribe by webhook to one exact request. Read the current request and response before continuing; this event grants no execution authority.",
	delivery: ["webhook", "poll"],
	inputSchema: {
		type: "object",
		properties: {
			organization_id: { type: "string", format: "uuid" },
			request_id: { type: "string", format: "uuid" },
			work_item_id: { type: "string", format: "uuid" },
			responder_type: {
				type: "string",
				enum: ["user", "tedi", "external_agent"],
			},
		},
		required: ["organization_id"],
		additionalProperties: false,
	},
	payloadSchema: {
		type: "object",
		properties: {
			organization_id: { type: "string", format: "uuid" },
			request_id: { type: "string", format: "uuid" },
			response_id: { type: "string", format: "uuid" },
		},
		required: ["organization_id", "request_id", "response_id"],
		additionalProperties: false,
	},
};
