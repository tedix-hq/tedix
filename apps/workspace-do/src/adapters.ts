import {
	HOLDS,
	type ActionClass,
	type Hold,
} from "@tedix/api-contract/utils/approval-holds";
import {
	type ApprovalState,
	evaluateCall,
} from "@tedix/agent-governance/compliance";
import { hashValue } from "@tedix/agent-governance/hash";
import type {
	CallDescription,
	CallOutcome,
	ComplianceAdapter,
	ComplianceDecision,
} from "@tedix/agent-governance/types";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import { LEDGER_SCHEMA } from "./accountability-adapter";
import {
	actionClass,
	COMPUTER_READ_RESOURCE,
	STAGED_REASON,
	stagesCall,
	isChatSchedulerChange,
} from "./approval-modes";
import { isWorkspaceFileOperation } from "./file-actions";
import type { WorkspaceStorage } from "./runtime";

/** The decision reason of a call the Read only mode refused. */
export const READ_ONLY_REASON = "read_only_mode";

/** What one turn's approval mode needs to decide a call. */
export interface TurnHolds {
	/** The turn making the calls: a denial counts only while it is answered. */
	turnId: string;
	mode: ApprovalMode;
	/** Other people can open the workspace, so reading a computer asks. */
	computerReadsHeld: boolean;
	/** "Approve all like this" covers this gate and class in this turn. */
	approvedAll: (resource: string, cls: ActionClass) => boolean;
	/** Why a call the mode asks about needs no card, or false when it does. */
	allowedWithoutCard?: (call: CallDescription) => Promise<string | false>;
	/** A signed-in person sent the turn themself: a held file or Work write stages. */
	personSent?: boolean;
	approvalRequestId?: string;
}

function holdFor(
	call: CallDescription,
	holds: TurnHolds,
): Hold | "granted" | "stage" {
	const cls = actionClass({
		...call,
		args: Array.isArray(call.args) ? call.args : [call.args],
		organizationId: call.actor.organizationId,
	});
	// A plain read never waits; only a gate that holds one does.
	const plainRead = !call.riskTier || call.riskTier === "read";
	if (cls === "read" && plainRead) return "run";
	// Reminders reply in this chat, and someone can stop their own schedule.
	// Groups only order the sender's own chat list.
	if (
		cls === "change" &&
		call.resource === "chat" &&
		["remind", "cancelSchedule", "pauseSchedule", "changeGroups"].includes(
			call.operation,
		)
	)
		return holds.mode === "read_only" ? "refuse" : HOLDS.read[holds.mode];
	if (call.resource === COMPUTER_READ_RESOURCE && !holds.computerReadsHeld)
		return "run";
	// These writes use an automatic receipt so the reply can offer Undo.
	if (
		cls === "change" &&
		holds.mode === "auto" &&
		holds.personSent &&
		(call.resource === "folder" ||
			isWorkspaceFileOperation(call.resource, call.operation))
	)
		return "ask";
	const hold = HOLDS[cls][holds.mode];
	if (hold !== "ask") return hold;
	if (
		stagesCall({
			resource: call.resource,
			operation: call.operation,
			args: Array.isArray(call.args) ? call.args : [call.args],
			cls,
			mode: holds.mode,
			personSent: holds.personSent === true,
		})
	)
		return "stage";
	return holds.approvedAll(call.resource, cls) ? "granted" : "ask";
}

export interface WorkspacePolicy {
	/** Writes by this actor kind need a human approval receipt. */
	writesNeedApproval: boolean;
}

/**
 * Compliance for in-object calls. Reads always pass. A write passes when the
 * workspace policy allows it for this actor or the call carries an approval
 * receipt this object has recorded as granted; otherwise it holds for a
 * human. Decisions and outcomes are kept beside the change records.
 */
export class SqlComplianceAdapter implements ComplianceAdapter {
	constructor(
		private readonly storage: WorkspaceStorage,
		private readonly policy: WorkspacePolicy,
	) {
		storage.run(LEDGER_SCHEMA);
	}

	/**
	 * Whether the turn still answers the message whose request asked for this
	 * receipt: the asking turn itself, or a turn that reports a decision or
	 * continues it. A later message from a person starts a new request.
	 */
	private answersRequest(turnId: string, requestId: string) {
		const [asked] = this.storage.exec<{ turn_id: string }>(
			"SELECT turn_id FROM approvals WHERE approval_id = ?",
			requestId,
		);
		if (!asked) return false;
		const origins = (id: string) =>
			this.storage.get<string[]>(`create-origins:${id}`) ?? [id];
		const current = origins(turnId);
		return (
			asked.turn_id === turnId ||
			origins(asked.turn_id).some((id) => current.includes(id))
		);
	}

	/**
	 * A receipt covers exactly one call: same resource, operation and
	 * argument hash as the held call, and not yet consumed by a run. A denial
	 * also covers only the request it answered, so asking again shows a new
	 * card.
	 */
	private async receiptFor(call: CallDescription, holds?: TurnHolds) {
		// A scheduler receipt belongs to the replay of this chat's saved call,
		// even if another conversation happened to submit identical arguments.
		const scoped = isChatSchedulerChange(
			call.resource,
			call.operation,
			Array.isArray(call.args) ? call.args[0] : call.args,
		);
		const requestId = scoped ? holds?.approvalRequestId : undefined;
		if (scoped && !requestId) return undefined;
		const argsHash = await hashValue(call.args);
		return this.storage
			.exec<{ request_id: string; state: string }>(
				`SELECT request_id, state FROM approval_receipts WHERE resource = ? AND operation = ? AND args_hash = ? AND consumed = 0 ${requestId ? "AND request_id = ?" : ""} ORDER BY decided_at DESC`,
				call.resource,
				call.operation,
				argsHash,
				...(requestId ? [requestId] : []),
			)
			.find(
				(row) =>
					row.state !== "denied" ||
					!holds ||
					this.answersRequest(holds.turnId, row.request_id),
			);
	}

	private async approvalState(
		call: CallDescription,
		holds?: TurnHolds,
	): Promise<{ state: ApprovalState; reason?: string }> {
		const hold = holds ? holdFor(call, holds) : null;
		if (hold === "run") return { state: "not_required" };
		if (hold === "granted")
			return { state: "granted", reason: "approved_for_this_turn" };
		if (hold === "stage") {
			// Accepting a staged change runs its call once with the receipt.
			const receipt = await this.receiptFor(call, holds);
			if (receipt?.state === "approved") return { state: "granted" };
			if (receipt?.state === "denied") return { state: "denied" };
			return { state: "pending", reason: STAGED_REASON };
		}
		if (hold === "refuse") {
			// A decision the person made on a card before still counts.
			const receipt = await this.receiptFor(call, holds);
			return receipt?.state === "approved"
				? { state: "granted" }
				: { state: "denied", reason: READ_ONLY_REASON };
		}
		// The account adapter queues the exact call in the canonical connection
		// approval service. Read only was refused above; no local receipt grants it.
		if (call.resource === "connected_account" && call.operation === "write")
			return { state: "not_required" };
		// A read the mode asks for goes straight to the person's receipt.
		const askedRead =
			hold === "ask" && (!call.riskTier || call.riskTier === "read");
		if (!askedRead) {
			// File tools only stage a proposal, or drop this chat's own. Publishing still requires the draft decision.
			if (
				call.resource === "app_draft" &&
				[
					"editFile",
					"writeFile",
					"restoreVersion",
					"takeOver",
					"discardDraft",
				].includes(call.operation) &&
				call.riskTier === "bounded_write" &&
				!call.destructive
			)
				return { state: "not_required" };
			// These chat methods check the initiating person's current build access.
			// Steering also checks ownership of the run before sending anything.
			if (
				call.resource === "work" &&
				["startRun", "sendRunMessage", "stopRun"].includes(call.operation) &&
				call.riskTier === "bounded_write" &&
				call.blastRadius === "single_resource" &&
				!call.destructive
			)
				return { state: "not_required" };
			if (!call.riskTier || call.riskTier === "read")
				return { state: "not_required" };
			if (!this.policy.writesNeedApproval && !call.destructive)
				return { state: "not_required" };
		}
		const receipt = await this.receiptFor(call, holds);
		if (receipt?.state === "approved") return { state: "granted" };
		if (receipt?.state === "denied") return { state: "denied" };
		const allowed = hold === "ask" && (await holds?.allowedWithoutCard?.(call));
		if (allowed) return { state: "granted", reason: allowed };
		return { state: "pending" };
	}

	/** The same gate, with one turn's approval mode applied to every call. */
	under(holds: TurnHolds): ComplianceAdapter {
		return {
			check: (call) => this.check(call, holds),
			record: (call, decision, outcome) =>
				this.record(call, decision, outcome, holds),
		};
	}

	async check(
		call: CallDescription,
		holds?: TurnHolds,
	): Promise<ComplianceDecision> {
		const approval = await this.approvalState(call, holds);
		return evaluateCall({
			riskTier: call.riskTier,
			blastRadius: call.blastRadius,
			destructive: call.destructive,
			approval: approval.state,
			...(approval.reason ? { approvalReason: approval.reason } : {}),
		});
	}

	async record(
		call: CallDescription,
		decision: ComplianceDecision,
		outcome: CallOutcome,
		holds?: TurnHolds,
	): Promise<void> {
		// A granted receipt is spent by the run it covered, applied or not.
		if (decision.verdict !== "allow" || outcome.status === "not_applied")
			return;
		const receipt = await this.receiptFor(call, holds);
		if (receipt?.state === "approved") this.consumeApproval(receipt.request_id);
	}

	consumeApproval(requestId: string) {
		this.storage.run(
			"UPDATE approval_receipts SET consumed = 1 WHERE request_id = ?",
			requestId,
		);
	}

	recordApproval(
		requestId: string,
		state: "approved" | "denied",
		by: string,
		call: { resource: string; operation: string; argsHash: string },
	) {
		this.storage.run(
			"INSERT OR REPLACE INTO approval_receipts (request_id, state, resource, operation, args_hash, consumed, decided_by, decided_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)",
			requestId,
			state,
			call.resource,
			call.operation,
			call.argsHash,
			by,
			new Date().toISOString(),
		);
	}
}
