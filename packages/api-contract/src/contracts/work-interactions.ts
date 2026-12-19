import {
	ListDecidedForYouInputSchema,
	ListDecidedForYouResultSchema,
	ReopenDelegatedApprovalInputSchema,
} from "../schemas/delegated-approvals";
import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import { outboundContract } from "./outbound";
import {
	CardHistoryInputSchema,
	CardHistorySchema,
	CardVersionsSchema,
	RequestCardChangesInputSchema,
	ReviseCardInputSchema,
	CardRevisionSchema,
	CardStyleRuleSchema,
	RememberCardStyleInputSchema,
	ReviewCardStyleRuleInputSchema,
} from "../schemas/card-revisions";
import { RegenerateDecisionCardInputSchema } from "../schemas/decision-card-presentation";
import {
	RefreshDecisionSourcesInputSchema,
	RefreshDecisionSourcesResultSchema,
} from "../schemas/work-interaction-decisions";
import {
	AckWorkInteractionDeliveryInputSchema,
	AckWorkInteractionDeliveryResultSchema,
	ListUndeliveredWorkInteractionResponsesInputSchema,
	ListUndeliveredWorkInteractionResponsesResultSchema,
	RecordReplyDraftDeliveryInputSchema,
	RecordReplyDraftDeliveryResultSchema,
} from "../schemas/work-interaction-delivery";
import {
	CancelWorkInteractionInputSchema,
	CreateWorkInteractionInputSchema,
	DismissCommitmentRemindersInputSchema,
	DismissCommitmentRemindersResultSchema,
	ReadOwnershipDeliveryInputSchema,
	OwnershipDeliverySchema,
	RouteWorkOwnershipRequestInputSchema,
	DelegateWorkInteractionInputSchema,
	DelegateWorkInteractionToStewardInputSchema,
	DelegateWorkInteractionToStewardResultSchema,
	RespondToWorkInteractionInputSchema,
	ReviewWorkInteractionInputSchema,
	SnoozeWorkInteractionInputSchema,
	WorkInteractionRequestSchema,
	WorkInteractionResponseSchema,
} from "../schemas/work-interactions";
import {
	GetWorkInteractionInputSchema,
	GetWorkInteractionResultSchema,
	ListWorkInteractionCliInboxInputSchema,
	ListWorkInteractionCliInboxResultSchema,
	ListWorkInteractionInboxInputSchema,
	ListWorkInteractionInboxResultSchema,
} from "../schemas/work-interaction-queries";

export const workInteractionsContract = oc
	.route({ tags: ["work-interactions"], prefix: "/work-interactions" })
	.errors(baseErrors)
	.router({
		outbound: outboundContract,
		listDecidedForYou: oc
			.route({
				description:
					"List interaction decisions delivered to the signed-in person.",
				mcp: { endpointScope: "mcp:messaging.read" },
			})
			.input(ListDecidedForYouInputSchema)
			.output(ListDecidedForYouResultSchema),
		reopenDelegatedApproval: oc
			.route({
				description: "Reopen a delegated approval for the interaction.",
				mcp: { endpointScope: "mcp:messaging.write" },
			})
			.input(ReopenDelegatedApprovalInputSchema)
			.output(WorkInteractionRequestSchema),
		snooze: oc
			.route({
				summary:
					"Hide an open card until the addressed person's chosen time without answering it",
				mcp: { scope: "mcp:messaging.write" },
			})
			.input(SnoozeWorkInteractionInputSchema)
			.output(WorkInteractionRequestSchema),
		dismissReminders: oc
			.route({
				mcp: {
					tool: "dismiss_commitment_reminders",
					kind: "destructive",
					endpointScope: "mcp:messaging.write",
				},
				summary:
					"Close the signed-in person's automatic follow-up reminders in one step",
			})
			.input(DismissCommitmentRemindersInputSchema)
			.output(DismissCommitmentRemindersResultSchema),
		rememberCardStyle: oc
			.route({
				description:
					"Save the selected style preference for future interaction cards.",
				mcp: { kind: "write", endpointScope: "mcp:messaging.write" },
			})
			.input(RememberCardStyleInputSchema)
			.output(CardStyleRuleSchema),
		reviewCardStyleRule: oc
			.route({
				description: "Review a proposed interaction card style rule.",
				mcp: { kind: "write", endpointScope: "mcp:messaging.write" },
			})
			.input(ReviewCardStyleRuleInputSchema)
			.output(CardStyleRuleSchema),
		cardHistory: oc
			.route({
				description: "Read the revisions of a Work interaction card.",
				mcp: {
					tool: "get_card_revision_history",
					endpointScope: "mcp:messaging.read",
				},
			})
			.input(CardHistoryInputSchema)
			.output(CardHistorySchema),
		listCardVersions: oc
			.route({
				mcp: {
					tool: "list_card_versions",
					kind: "read",
					endpointScope: "mcp:messaging.read",
				},
				summary:
					"List card versions and a plain-text diff without deciding, restoring or sending",
			})
			.input(CardHistoryInputSchema)
			.output(CardVersionsSchema),
		requestCardChanges: oc
			.route({
				mcp: {
					tool: "request_card_changes",
					kind: "write",
					endpointScope: "mcp:messaging.write",
				},
				summary:
					"Ask the card's owner to revise its content without deciding it",
			})
			.input(RequestCardChangesInputSchema)
			.output(WorkInteractionRequestSchema),
		reviseCard: oc
			.route({
				mcp: {
					tool: "revise_decision_card",
					kind: "write",
					endpointScope: "mcp:messaging.write",
				},
				summary:
					"Append a card revision, or restore a previous version; agent rewrites must cite the change request response",
			})
			.input(ReviseCardInputSchema)
			.output(CardRevisionSchema),
		refreshDecisionSources: oc
			.route({
				mcp: {
					tool: "refresh_decision_sources",
					kind: "write",
					endpointScope: "mcp:messaging.write",
				},
				method: "POST",
				path: "/decision-sources/refresh",
				summary: "Produce due decisions for the signed-in owner",
			})
			.input(RefreshDecisionSourcesInputSchema)
			.output(RefreshDecisionSourcesResultSchema),
		regenerateCard: oc
			.route({
				mcp: {
					tool: "regenerate_decision_card",
					kind: "write",
					endpointScope: "mcp:messaging.write",
				},
				method: "POST",
				path: "/{requestId}/card",
				summary: "Regenerate decision card copy without deciding it",
			})
			.input(RegenerateDecisionCardInputSchema)
			.output(WorkInteractionRequestSchema),
		listCliInboxProjection: oc
			.route({
				mcp: {
					tool: "list_work_interaction_cli_rows",
					endpointScope: "mcp:messaging.read",
				},
				method: "GET",
				path: "/cli-inbox",
				summary: "List open requests addressed to you",
				description:
					"List readable requests addressed to you, including requests routed to your lead agent if you are its owner. Use request.id from a returned row to read the full request.",
			})
			.input(ListWorkInteractionCliInboxInputSchema)
			.output(ListWorkInteractionCliInboxResultSchema),
		readOwnershipDelivery: oc
			.route({
				mcp: {
					tool: "get_work_ownership_delivery",
					kind: "read",
					endpointScope: "mcp:messaging.read",
				},
				method: "GET",
				path: "/{requestId}/ownership-delivery",
				summary: "Read the delivery receipt for an ownership request",
				description:
					"Read who received the existing request and what they can do next. Available to its requester, forwarding steward and recipient.",
			})
			.input(ReadOwnershipDeliveryInputSchema)
			.output(OwnershipDeliverySchema),
		routeOwnershipRequest: oc
			.route({
				mcp: {
					tool: "route_work_ownership_request",
					kind: "write",
					endpointScope: "mcp:messaging.write",
				},
				method: "POST",
				path: "/{requestId}/route-ownership",
				summary:
					"Send an existing ownership request to a person who can choose the first owner",
				description:
					"Use the original open coordination request for a proposed Work Item with no owner. Its creator or addressed steward can send it to an active organization owner or admin. The response is the delivery receipt. Report its id and version and the recipientName, workLink and nextAction from metadata.ownershipRoute. Retry the same call if the receipt was lost. Verify delivery using get_work_ownership_delivery with the same request ID. Ownership and acceptance stay unchanged.",
			})
			.input(RouteWorkOwnershipRequestInputSchema)
			.output(WorkInteractionRequestSchema),
		delegate: oc
			.route({
				mcp: { endpointScope: "mcp:messaging.write" },
				method: "POST",
				path: "/{requestId}/delegate",
				summary: "Delegate a question to a tedi",
			})
			.input(DelegateWorkInteractionInputSchema)
			.output(WorkInteractionRequestSchema),
		delegateToSteward: oc
			.route({
				mcp: { endpointScope: "mcp:messaging.write" },
				method: "POST",
				path: "/{requestId}/delegate-to-steward",
				summary: "Let the organization's steward tedi decide a question",
				description:
					"Hands an open question asked of you to the organization's designated steward tedi with your reason. The tedi decides in its own name; nothing is answered for you.",
			})
			.input(DelegateWorkInteractionToStewardInputSchema)
			.output(DelegateWorkInteractionToStewardResultSchema),
		create: oc
			.route({
				mcp: {
					tool: "create_work_interaction",
					kind: "write",
					endpointScope: "mcp:messaging.write",
				},
				method: "POST",
				path: "" as `/${string}`,
				summary: "Create a Work request",
				successStatus: 201,
			})
			.input(CreateWorkInteractionInputSchema)
			.output(WorkInteractionRequestSchema),
		respond: oc
			.route({
				mcp: {
					tool: "respond_work_interaction",
					kind: "write",
					endpointScope: "mcp:messaging.write",
				},
				method: "POST",
				path: "/{requestId}/responses",
				summary: "Respond to a Work request (interaction)",
				successStatus: 201,
			})
			.input(RespondToWorkInteractionInputSchema)
			.output(
				z.strictObject({
					request: WorkInteractionRequestSchema,
					response: WorkInteractionResponseSchema,
				}),
			),
		cancel: oc
			.route({
				mcp: {
					tool: "cancel_work_interaction",
					kind: "destructive",
					endpointScope: "mcp:messaging.write",
				},
				method: "POST",
				path: "/{requestId}/cancel",
				summary: "Cancel a Work request (interaction)",
			})
			.input(CancelWorkInteractionInputSchema)
			.output(WorkInteractionRequestSchema),
		review: oc
			.route({
				mcp: {
					tool: "review_work_interaction",
					kind: "write",
					endpointScope: "mcp:messaging.write",
				},
				method: "POST",
				path: "/{requestId}/review",
				summary:
					"Record the ask owner's review or verified continuation receipt",
			})
			.input(ReviewWorkInteractionInputSchema)
			.output(WorkInteractionRequestSchema),
		get: oc
			.route({
				mcp: {
					tool: "get_work_interaction",
					kind: "read",
					endpointScope: "mcp:messaging.read",
				},
				method: "GET",
				path: "/{requestId}",
				summary: "Get a Work request",
				description:
					"Read a request from your inbox (list_work_interactions) or outbox (list_work_interaction_outbox) using its request.id. An external agent with a live Attempt can also read requests linked to that Attempt's Work Item, except private session questions.",
			})
			.input(GetWorkInteractionInputSchema)
			.output(GetWorkInteractionResultSchema),
		listInbox: oc
			.route({
				mcp: {
					tool: "list_work_interactions",
					kind: "read",
					endpointScope: "mcp:messaging.read",
				},
				method: "GET",
				path: "" as `/${string}`,
				summary: "List the Work request inbox",
				description:
					"List requests addressed to the authenticated caller. Accepted fields: subjectSearch, decisionKind, states, kinds, workItemId, projectId, urgency, cursor, and limit. Use a returned request.id with get_work_interaction. For requests you created, use list_work_interaction_outbox.",
			})
			.input(ListWorkInteractionInboxInputSchema)
			.output(ListWorkInteractionInboxResultSchema),
		listOutbox: oc
			.route({
				mcp: {
					tool: "list_work_interaction_outbox",
					kind: "read",
					endpointScope: "mcp:messaging.read",
				},
				method: "GET",
				path: "/outbox",
				summary: "List the Work requests (interactions) the caller created",
				description:
					"List requests created by the authenticated caller. Use a returned request.id with get_work_interaction.",
			})
			.input(ListWorkInteractionInboxInputSchema)
			.output(ListWorkInteractionInboxResultSchema),
		listAudit: oc
			.route({
				mcp: {
					tool: "list_work_interaction_audit",
					kind: "read",
					workNamespaceReadOnly: true,
					endpointScope: "mcp:messaging.read",
				},
				method: "GET",
				path: "/audit",
				summary:
					"List the organization's Work request (interaction) audit ledger",
				description:
					"List the organization's request ledger as an active human organization owner or admin. An external agent with a live Attempt can list the requests of that Attempt's Work Item by passing its workItemId. Private session questions are excluded. Agents should use list_work_interactions for received requests and list_work_interaction_outbox for sent requests.",
			})
			.input(ListWorkInteractionInboxInputSchema)
			.output(ListWorkInteractionInboxResultSchema),
		listUndelivered: oc
			.route({
				mcp: {
					tool: "list_undelivered_work_interaction_responses",
					kind: "read",
					endpointScope: "mcp:messaging.read",
				},
				method: "GET",
				path: "/responses/undelivered",
				summary: "List the caller's answers not yet delivered to their session",
				description:
					'The caller\'s own answers to agent-session questions (metadata.sessionId) that no client has recorded as delivered, oldest first. A reply typed in the asking session itself, or a closure answered with metadata.delivery="none", is never listed. Clients deliver each one to its session, then call ack_work_interaction_delivery.',
			})
			.input(ListUndeliveredWorkInteractionResponsesInputSchema)
			.output(ListUndeliveredWorkInteractionResponsesResultSchema),
		ackDelivery: oc
			.route({
				mcp: {
					tool: "ack_work_interaction_delivery",
					kind: "write",
					endpointScope: "mcp:messaging.write",
				},
				method: "POST",
				path: "/responses/deliveries",
				summary: "Record that answers reached the asking session",
				description:
					"Records, once per answer, that it reached the agent session that asked (and with acknowledged=true, that the session ran a turn on it), or that it was handed to the user's lead session (via=handoff). Only the question's asker or the asked user may record it; other answers are ignored.",
			})
			.input(AckWorkInteractionDeliveryInputSchema)
			.output(AckWorkInteractionDeliveryResultSchema),
		recordDraftDelivery: oc
			.route({
				mcp: {
					tool: "record_reply_draft_delivery",
					kind: "write",
					endpointScope: "mcp:messaging.write",
				},
				method: "POST",
				path: "/{requestId}/draft-deliveries",
				summary: "Record that an auto reply draft reached the asking session",
				description:
					"Once a client has delivered an `auto` reply draft to the agent session that asked, this answers the question in the drafting tedi's name (a resolving answer with metadata {draftId, draftOutcome: auto}) and records the delivery, so the question leaves the user's inbox. Only the question's asker or asked user may call it; a repeat for the same draft returns the stored answer. The asked user may still correct the answer later with respond_work_interaction.",
			})
			.input(RecordReplyDraftDeliveryInputSchema)
			.output(RecordReplyDraftDeliveryResultSchema),
	});

export type WorkInteractionsContract = typeof workInteractionsContract;
