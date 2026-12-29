import type { DecisionCardKind } from "@/components/decision-card-types";
import { OS_COPY } from "@/shared/os-copy";
import { decisionEnvelope } from "@/lib/decision-deck";
import {
	ConnectionAccessRequestSchema,
	type ConnectionAccessRequest,
} from "@tedix/api-contract/schemas/connection-credentials";

export function connectionAccessDecision(request: {
	kind: string;
	creatorType: string;
	creatorId: string;
	orgId: string;
	requestedFromType: string;
	requestedFromId: string;
	metadata: Record<string, unknown>;
}) {
	if (
		request.kind !== "handoff" ||
		request.creatorType !== "system" ||
		request.creatorId !== "tedix" ||
		request.requestedFromType !== "user"
	)
		return;
	const { data } = ConnectionAccessRequestSchema.safeParse(
		request.metadata?.connectionAccess,
	);
	if (
		data?.organizationId === request.orgId &&
		data.ownerUserId === request.requestedFromId
	)
		return data;
}

export function connectionGrantEffect(request: ConnectionAccessRequest) {
	const recipient = request.skill
		? "the requested skill revision"
		: "the requesting tedi";
	if (request.scope !== "user") return `Lets ${recipient} use this connection.`;
	return `Approval gives ${recipient} permission on the app-wide list for your accounts in this organization${request.connectionInstanceId ? " and on the list for the requested account" : ""}. It can also allow use of your other accounts in the same app if their own restrictions allow it. Those restrictions stay in place.`;
}

export function connectorApproval(metadata?: Record<string, unknown> | null) {
	return typeof metadata?.approvalOperation === "string" &&
		metadata.approvalOperation.trim() &&
		typeof metadata.approvalTarget === "string" &&
		metadata.approvalTarget.trim()
		? { operation: metadata.approvalOperation, target: metadata.approvalTarget }
		: null;
}

/** Older connector approvals use question storage with an exact operation. */
export function interactionCardKind(request: {
	kind: string;
	metadata?: Record<string, unknown> | null;
}): DecisionCardKind {
	const metadata = request.metadata;
	if (connectorApproval(metadata)) return "approval";
	const decision = decisionEnvelope(metadata);
	return (
		decision?.kind ??
		(metadata?.schema === "tedix.outbound.v1"
			? "outbound"
			: request.kind === "handoff"
				? "proposal"
				: metadata?.decisionCard
					? "decision"
					: "question")
	);
}

export function connectorApprovalSummary(
	request: { metadata?: Record<string, unknown> | null; prompt: string },
	source: string,
) {
	const name = source.replace(/\s+session$/i, "");
	return connectorApproval(request.metadata)?.operation ===
		"tests_write.GenerateMagicLinkForTestUser" &&
		/non-delivered test-only link|not emailed/i.test(request.prompt)
		? OS_COPY.decisionDeck.testLoginSummary(name)
		: OS_COPY.decisionDeck.approvalSummary(name);
}
