import type { CallerIdentity } from "./caller-identity";
import type { SkillConsentCredential } from "./approval-skill-consent";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { hashValue } from "@tedix/agent-governance/hash";
import type {
	CallOutcome,
	ChangeRecord,
	ComplianceDecision,
} from "@tedix/agent-governance/types";
import {
	CallRefusedError,
	guardedCall,
} from "@tedix/agent-governance/wrap-binding";
import { declaresSkipAppliedChangeRecord } from "./change-record-policy";
import { stripDestructiveApprovalArgs } from "./destructive-approval-schema";
import type {
	GatewayCallGates,
	GatewayLedgerOptions,
	GatewayRefusedCall,
} from "./gateway-adapters";
import { GatewayAccountabilityAdapter } from "./gateway-accountability-adapter";
import { gatewayPolicyDigest, workItemSubject } from "./gateway-call-utils";
import {
	describeGatewayCall,
	GatewayComplianceAdapter,
} from "./gateway-compliance-adapter";

/** Record a refusal from a dispatch gate that runs before compliance admission. */
export async function recordGatewayRefusal(
	gates: GatewayRefusedCall,
	gate: ComplianceDecision["gate"],
	reason: string,
	backgroundContext?: GatewayLedgerOptions["backgroundContext"],
): Promise<ChangeRecord> {
	const call = describeGatewayCall(gates);
	const subject = workItemSubject(gates.tool, gates.args);
	return new GatewayAccountabilityAdapter(gates.agent, {
		...(subject ? { subject } : {}),
		policyDigest: await gatewayPolicyDigest(gates),
		...(backgroundContext ? { backgroundContext } : {}),
	}).append({
		resource: call.resource,
		operation: call.operation,
		actor: call.actor,
		source: call.source,
		argsHash: await hashValue(call.args),
		outcome: "denied",
		decision: {
			verdict: "deny",
			gate,
			reason,
			riskTier: call.riskTier ?? "unclassified",
			blastRadius: call.blastRadius ?? "unclassified",
		},
	});
}

async function ledgerOptions(
	gates: GatewayCallGates,
): Promise<GatewayLedgerOptions> {
	const config = gates.tool.config;
	return {
		// Classify by the owning API, including tedi aliases, rather than names
		// or caller arguments. Lowercase `workflows` is a separate domain.
		recordAllCalls:
			config?.transport === "rpc" &&
			typeof config.endpoint === "string" &&
			/^work(?:[A-Z][A-Za-z]*)?\//.test(config.endpoint),
		skipAppliedChangeRecord: declaresSkipAppliedChangeRecord(
			gates.tool.meta as Record<string, unknown> | null | undefined,
		),
		subject: workItemSubject(gates.tool, gates.args),
		policyDigest: await gatewayPolicyDigest(gates),
		...(gates.toolGateway ? { toolGateway: gates.toolGateway } : {}),
	};
}

export interface GuardedGatewayCall {
	/** The gate response to return to the client when the call was refused. */
	failure: CallToolResult | null;
	decision: ComplianceDecision;
	record: ChangeRecord;
	/** Arguments with the approval fields removed, ready for execution. */
	executionArgs: Record<string, unknown>;
	result: CallToolResult | null;
}

/**
 * check -> execute -> record for one gateway tool call. `execute` receives
 * the stripped arguments and runs only when the decision is `allow`.
 */
export async function guardGatewayCall(
	gates: GatewayCallGates,
	execute: (
		executionArgs: Record<string, unknown>,
		verifiedHomeAgentPrincipalId?: string,
		verifiedOwnerToolUserId?: string,
		skillConsentCredential?: SkillConsentCredential,
		verifiedHomeConnection?: CallerIdentity["verifiedHomeConnection"],
		verifiedOwnerToolAgent?: CallerIdentity,
	) => Promise<CallToolResult>,
): Promise<GuardedGatewayCall> {
	const compliance = new GatewayComplianceAdapter(gates);
	const accountability = new GatewayAccountabilityAdapter(
		gates.agent,
		await ledgerOptions(gates),
	);
	const call = describeGatewayCall(gates);
	const executionArgs = stripDestructiveApprovalArgs(gates.tool, gates.args);
	try {
		const { result, decision, record } = await guardedCall(
			call,
			() =>
				execute(
					executionArgs,
					compliance.verifiedHomeAgentPrincipalId,
					compliance.verifiedOwnerToolUserId,
					compliance.skillConsentCredential,
					compliance.verifiedHomeConnection,
					compliance.verifiedOwnerToolAgent,
				),
			{
				compliance,
				accountability,
				approval: () => compliance.approvalEvidence,
				classify: (result) =>
					result.isError
						? { status: "not_applied", error: resultText(result) }
						: { status: "applied" },
			},
		);
		return { failure: null, decision, record, executionArgs, result };
	} catch (error) {
		if (error instanceof CallRefusedError) {
			return {
				failure: compliance.failure ?? refusalResult(error.decision),
				decision: error.decision,
				record: error.record,
				executionArgs,
				result: null,
			};
		}
		throw error;
	}
}

export interface AdmittedGatewayCall {
	verifiedHomeConnection?: CallerIdentity["verifiedHomeConnection"];
	verifiedHomeAgentPrincipalId?: string;
	verifiedOwnerToolUserId?: string;
	verifiedOwnerToolAgent?: CallerIdentity;
	skillConsentCredential?: SkillConsentCredential;
	failure: CallToolResult | null;
	decision: ComplianceDecision;
	executionArgs: Record<string, unknown>;
	/** Append the ledger row once the call ran (or failed). No-op after a refusal. */
	settle(outcome: CallOutcome): Promise<ChangeRecord | null>;
}

/**
 * check -> (caller executes) -> settle, for call sites that own their own
 * execution loop. Same adapters and same decision as `guardGatewayCall`.
 */
export async function admitGatewayCall(
	gates: GatewayCallGates,
): Promise<AdmittedGatewayCall> {
	const compliance = new GatewayComplianceAdapter(gates);
	const accountability = new GatewayAccountabilityAdapter(
		gates.agent,
		await ledgerOptions(gates),
	);
	const call = describeGatewayCall(gates);
	const executionArgs = stripDestructiveApprovalArgs(gates.tool, gates.args);
	const argsHash = await hashValue(call.args);
	const decision = await compliance.check(call);
	const common = {
		resource: call.resource,
		operation: call.operation,
		actor: call.actor,
		source: call.source,
		decision,
		argsHash,
	};
	if (decision.verdict !== "allow") {
		await accountability.append({
			...common,
			outcome: decision.verdict === "deny" ? "denied" : "needs_approval",
		});
		await compliance.record(call, decision, {
			status: "not_applied",
			error: decision.reason,
		});
		return {
			failure: compliance.failure ?? refusalResult(decision),
			decision,
			executionArgs,
			settle: async () => null,
		};
	}
	let settled = false;
	return {
		failure: null,
		decision,
		executionArgs,
		verifiedHomeAgentPrincipalId: compliance.verifiedHomeAgentPrincipalId,
		verifiedHomeConnection: compliance.verifiedHomeConnection,
		verifiedOwnerToolUserId: compliance.verifiedOwnerToolUserId,
		verifiedOwnerToolAgent: compliance.verifiedOwnerToolAgent,
		skillConsentCredential: compliance.skillConsentCredential,
		settle: async (outcome) => {
			if (settled) return null;
			settled = true;
			const approval = compliance.approvalEvidence;
			const record = await accountability.append({
				...common,
				...(approval ? { approval } : {}),
				outcome: outcome.status,
			});
			await compliance.record(call, decision, outcome);
			return record;
		},
	};
}

function resultText(result: CallToolResult): string {
	return result.content
		.map((c) => (c.type === "text" ? c.text : ""))
		.join("\n")
		.slice(0, 1024);
}

function refusalResult(decision: ComplianceDecision): CallToolResult {
	return {
		isError: true,
		content: [
			{
				type: "text",
				text: `Call refused by ${decision.gate}: ${decision.reason}`,
			},
		],
	};
}
