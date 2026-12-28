import type {
	AccountabilityAdapter,
	ChangeRecord,
	ChangeRecordInput,
	LedgerQuery,
} from "@tedix/agent-governance/types";
import { CHANGE_RECORD_SCHEMA_VERSION } from "@tedix/agent-governance/types";
import { errorMessage } from "@tedix/worker-kit/error-message";
import type { GatewayLedgerOptions, LedgerContext } from "./gateway-adapters";
import { gatewayChangeContext, sleep, withTimeout } from "./gateway-call-utils";
import { needsChangeRecord } from "./change-record-policy";
import { emitMcpAuditEvent, type McpEvent } from "./utils/analytics";

/** `sequence` of a record not (yet) confirmed stored; stored rows start at 1. */
export const UNSTORED_SEQUENCE = 0;
/** Longest a caller waits for a record write, as for a refusal's record. */
const LEDGER_WRITE_TIMEOUT_MS = 3000;
/**
 * Longest one background try waits. Nobody is waiting on it, and the API
 * has taken 3–6 s to answer an append under load that it then stored.
 */
export const LEDGER_BACKGROUND_WRITE_TIMEOUT_MS = 10_000;
/**
 * Every background try ends by then, so the record is stored or logged as
 * lost before Cloudflare stops waitUntil work 30 s after the response.
 */
export const LEDGER_BACKGROUND_DEADLINE_MS = 25_000;
/**
 * Waits before each retry of a failed record write, in the background. The
 * record keeps its id, and an append of a stored id stores nothing new, so a
 * retry never duplicates.
 */
export const LEDGER_WRITE_RETRY_MS = [1000, 3000, 10_000] as const;

/** One append in flight: `stored` is the API call, `settled` whether it stored. */
interface PendingWrite {
	stored: Promise<ChangeRecord>;
	settled: Promise<boolean>;
}

export class GatewayAccountabilityAdapter implements AccountabilityAdapter {
	constructor(
		private readonly agent: LedgerContext,
		private readonly options: GatewayLedgerOptions = {},
	) {}

	private get client() {
		if (!this.agent.apiClient) {
			throw new Error(
				"Gateway change ledger requires an organization-scoped API client",
			);
		}
		return this.agent.apiClient.audit;
	}

	async append(input: ChangeRecordInput): Promise<ChangeRecord> {
		// The gateway names the record, so a call that ran can be answered
		// before the write lands and telemetry can cite the id either way.
		const subject = input.subject ?? this.options.subject;
		const unstored: ChangeRecord = {
			schemaVersion: CHANGE_RECORD_SCHEMA_VERSION,
			...gatewayChangeContext(
				this.agent,
				this.options.policyDigest,
				this.options.toolGateway,
			),
			...input,
			...(subject ? { subject } : {}),
			id: crypto.randomUUID(),
			sequence: UNSTORED_SEQUENCE,
			recordedAt: new Date().toISOString(),
		};
		const refused =
			input.outcome === "denied" || input.outcome === "needs_approval";
		const context = this.agent.ctx ?? this.options.backgroundContext;
		let record: ChangeRecord;
		if (
			!this.options.recordAllCalls &&
			!needsChangeRecord({
				outcome: input.outcome,
				riskTier: input.decision.riskTier,
				skipAppliedChangeRecord: this.options.skipAppliedChangeRecord === true,
			})
		) {
			record = Object.freeze(unstored);
		} else if (!refused && context) {
			context.waitUntil(this.storeWithRetry(unstored));
			record = Object.freeze(unstored);
		} else {
			const write = this.send(unstored);
			try {
				record = Object.freeze(
					await withTimeout(write.stored, LEDGER_WRITE_TIMEOUT_MS),
				);
			} catch (error) {
				if (context) {
					context.waitUntil(this.storeWithRetry(unstored, write, error));
				} else {
					this.logLost(unstored, [errorMessage(error)]);
				}
				record = Object.freeze(unstored);
			}
		}
		const { agent } = this;
		if (
			(record.outcome === "denied" || record.outcome === "needs_approval") &&
			agent.env &&
			agent.ctx &&
			agent.appId
		) {
			const event: McpEvent = {
				timestamp: record.recordedAt,
				eventType: "access_denied",
				appId: agent.appId,
				appSlug: agent.appSlug,
				organizationId: agent.app?.organizationId,
				toolName: record.operation,
				userId: agent.callerIdentity?.userId,
				clientId: agent.callerIdentity?.clientId,
				authType: agent.callerIdentity?.authType,
				traceId: agent.traceId,
				success: false,
				errorCode: record.decision.reason,
				metadata: {
					changeRecordId: record.id,
					gate: record.decision.gate,
					gateDecision:
						record.decision.verdict === "deny" ? "deny" : "needs_approval",
					gateReason: record.decision.reason,
					riskTier: record.decision.riskTier,
					blastRadius: record.decision.blastRadius,
					argsHash: record.argsHash,
					surface: record.source.surface,
				},
			};
			emitMcpAuditEvent(agent.env, event, agent.ctx.waitUntil.bind(agent.ctx));
		}
		return record;
	}
	/** Send one append. `stored` settles with the write; `settled` never rejects. */
	private send(record: ChangeRecord): PendingWrite {
		const { sequence: _unstored, ...input } = record;
		// A missing client or a synchronous throw becomes a failed write.
		const stored = (async () => this.client.appendChangeRecord(input))();
		return {
			stored,
			settled: stored.then(
				() => true,
				() => false,
			),
		};
	}

	/**
	 * Confirm the record in the background. A try that fails or outlasts
	 * `LEDGER_BACKGROUND_WRITE_TIMEOUT_MS` is retried after the waits in
	 * `LEDGER_WRITE_RETRY_MS`, but an earlier try still in flight keeps
	 * counting: whichever write the API confirms first stores the record. A
	 * busy isolate can hold an append past its timer without the API having
	 * seen it, so a late confirmation is a stored record, not a failure.
	 * Nothing runs past `LEDGER_BACKGROUND_DEADLINE_MS`. A record confirmed
	 * after a failed try is logged as `gateway_change_record_stored_after_retry`;
	 * one never confirmed is logged as `gateway_change_record_lost`.
	 */
	private async storeWithRetry(
		record: ChangeRecord,
		first?: PendingWrite,
		firstError?: unknown,
	): Promise<void> {
		const deadline = Date.now() + LEDGER_BACKGROUND_DEADLINE_MS;
		const errors: string[] = first ? [errorMessage(firstError)] : [];
		let confirmed = false;
		let confirm!: () => void;
		const anyConfirmed = new Promise<void>((resolve) => {
			confirm = resolve;
		});
		const watch = (write: PendingWrite) => {
			void write.settled.then((ok) => {
				if (ok) {
					confirmed = true;
					confirm();
				}
			});
		};
		if (first) watch(first);
		for (let attempt = first ? 1 : 0; !confirmed; attempt++) {
			if (attempt > 0) {
				const wait = LEDGER_WRITE_RETRY_MS[attempt - 1];
				if (wait === undefined || Date.now() + wait >= deadline) break;
				await Promise.race([anyConfirmed, sleep(wait)]);
				if (confirmed) break;
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) break;
			const write = this.send(record);
			watch(write);
			try {
				await Promise.race([
					anyConfirmed,
					withTimeout(
						write.stored,
						Math.min(LEDGER_BACKGROUND_WRITE_TIMEOUT_MS, remaining),
					),
				]);
				confirmed = true;
			} catch (error) {
				errors.push(errorMessage(error));
			}
		}
		if (!confirmed) {
			// A try may still land in the time left before the deadline.
			const remaining = deadline - Date.now();
			if (remaining > 0) await Promise.race([anyConfirmed, sleep(remaining)]);
		}
		if (!confirmed) {
			this.logLost(record, errors);
			return;
		}
		if (errors.length === 0) return;
		console.warn(
			JSON.stringify({
				level: "warn",
				event: "gateway_change_record_stored_after_retry",
				message:
					"A gateway change record was confirmed after a slow or failed write try; the change history is complete.",
				failedTries: errors.length,
				errors,
				...this.recordFields(record),
			}),
		);
	}

	private logLost(record: ChangeRecord, errors: string[]): void {
		console.error(
			JSON.stringify({
				level: "error",
				event: "gateway_change_record_lost",
				message:
					"A gateway tool call has no confirmed change record after every try; the call was not blocked.",
				errors,
				...this.recordFields(record),
			}),
		);
	}

	private recordFields(record: ChangeRecord) {
		return {
			changeRecordId: record.id,
			recordedAt: record.recordedAt,
			organizationId: this.agent.app?.organizationId,
			appId: this.agent.appId,
			traceId: record.source.traceId,
			surface: record.source.surface,
			resource: record.resource,
			operation: record.operation,
			actorId: record.actor.id,
			outcome: record.outcome,
			gate: record.decision.gate,
			reason: record.decision.reason,
			argsHash: record.argsHash,
		};
	}

	async list(query: LedgerQuery = {}): Promise<ChangeRecord[]> {
		const records: ChangeRecord[] = [];
		let afterSequence = query.afterSequence;
		while (query.limit === undefined || records.length < query.limit) {
			const limit = Math.min(
				1000,
				query.limit === undefined ? 1000 : query.limit - records.length,
			);
			const page = await this.client.listChangeRecords({
				...query,
				afterSequence,
				limit,
			});
			for (const record of page) records.push(Object.freeze(record));
			if (page.length < limit) break;
			afterSequence = page[page.length - 1]!.sequence;
		}
		return records;
	}
	async get(id: string): Promise<ChangeRecord | null> {
		const record = await this.client.getChangeRecord({ id });
		return record ? Object.freeze(record) : null;
	}
	async export(): Promise<{ exportedAt: string; records: ChangeRecord[] }> {
		return { exportedAt: new Date().toISOString(), records: await this.list() };
	}
}
