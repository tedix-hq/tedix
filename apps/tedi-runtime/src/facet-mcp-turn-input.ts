import type { ExecutionSurface } from "@tedix/api-contract/schemas/execution-requirement";
import type {
	DelegationAuthorityEnvelope,
	DelegationCapabilityPlan,
} from "@tedix/api-contract/schemas/kernel-delegation";
import type { ToolSet } from "ai";
import type { ChatTurnParams } from "./chat-turn-input";
import type { DelegationAuthorityMode } from "./delegation-authority";
import type { OperatorConsentAttestation } from "./operator-consent";
import type { ActiveTurnBinding } from "./runtime-state";
import type { RepositoryMode } from "./runtime-tool-guidance";
import type { SurfaceTrust } from "./turn-trust";

/** Input to `prepareMcpFacetTurn`, shared by the modules that assemble it. */
export interface McpFacetTurnInput {
	freshHistory?: boolean;
	executionRestriction?: ChatTurnParams["executionRestriction"];
	noFunds?: boolean;
	sessionKey: string;
	userMessage: string;
	conversationId: string;
	runId: string;
	traceId?: string;
	workItemId?: string;
	/** Trusted skill-run id for gateway cost attribution only. */
	gatewayAttributionRunId?: string;
	scheduledSkillSignIn?: ChatTurnParams["scheduledSkillSignIn"];
	callerTrust?: ChatTurnParams["callerTrust"];
	homeRunId?: string;
	/** Set only when a person picked this tedi in the chat. */
	personChatConversationId?: string;
	homeConversationId?: string;
	/** The member the API dispatched this turn for, when it named one. */
	actingUserId?: string;
	/** The member who wrote the schedule that fired this turn. */
	scheduledBy?: string;
	/** Set by the API when this turn is a work order Home wrote. */
	homeWorkOrder?: boolean;
	/** Tasks a picked tedi's message names; context beside the message. */
	taskReference?: string;
	/** Set for a turn the scheduler or the runtime started, not a person. */
	trustedInstructionOrigin?: ChatTurnParams["trustedInstructionOrigin"];
	personalRequest?: boolean;
	executionSurface?: ExecutionSurface;
	repositoryMode?: RepositoryMode;
	authorityEnvelope?: DelegationAuthorityEnvelope;
	capabilityPlan?: DelegationCapabilityPlan;
	authorityMode?: DelegationAuthorityMode;
	operatorConsent?: OperatorConsentAttestation;
	/** Omitted ⇒ trusted; `untrusted` keeps the MCP read-only allowlist. */
	trust?: SurfaceTrust;
	/** Restore closures without invoking cognitive retrieval or inference. */
	toolsOnly?: boolean;
}

export interface McpFacetTurnSetup {
	tools: ToolSet;
	system: string;
	stableSystemPrefix?: string;
	turnBinding: ActiveTurnBinding | null;
}
