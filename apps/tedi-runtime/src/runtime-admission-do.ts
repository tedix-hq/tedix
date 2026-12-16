import { createHash } from "node:crypto";
import {
	findRuntimeAdmissionEvidence,
	findRuntimeAdmissionIdentity,
	findRuntimeAdmissionReceipt,
	hasRuntimeAdmissionEvidence,
	insertRuntimeAdmissionEvidence,
	insertRuntimeAdmissionIdentity,
	insertRuntimeAdmissionReceipt,
	readRuntimeAdmissionRecord,
	runtimeAdmissionTableExists,
} from "@tedix/db/queries/durable-sqlite/runtime-admission";
import {
	ensureRuntimeAdmissionTables,
	runtimeAdmissionWasInitialized,
	openRuntimeAdmissionStore,
	type RuntimeAdmissionDb,
} from "@tedix/db/runtime-admission-store/store";
import {
	canonical,
	digest,
	fail,
	parse,
	record,
	text,
} from "./runtime-admission-codec";
import {
	assertTerminalCustody,
	hasAdmissionTable,
	readIdentity,
	receiptSnapshot,
} from "./runtime-admission-custody";
import { nativeSnapshot } from "./runtime-admission-snapshot";
import type {
	AcceptedRuntimeTurn,
	AdmissionCtx,
	FacetAdmissionCustody,
} from "./runtime-admission-types";
import {
	RuntimeAdmission,
	type AdmissionOwner,
	type AdmissionEvidence,
	type VerificationAction,
	type TurnClaim,
	type AdmissionSnapshot,
} from "./runtime-admission";
/** Read-only constructor guard. Existence/state is not proof of tenant activation authority. */
export function readStoredRuntimeAdmission(
	storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
	objectId: string,
): AdmissionSnapshot | null {
	text(objectId);
	const db = openRuntimeAdmissionStore(storage);
	const stored = runtimeAdmissionTableExists(db, "runtime_admission")
		? readRuntimeAdmissionRecord(db)
		: undefined;
	if (stored === undefined) {
		// Another admission write's migration may create the tables before
		// `initialize`; only an object that was initialized fails closed.
		if (runtimeAdmissionWasInitialized(storage))
			fail("missing persisted admission");
		return null;
	}
	const state = parse(stored),
		storedOwner = record(state.owner);
	if (storedOwner.objectId !== objectId)
		fail("physical object custody mismatch");
	const canonicalOwner = {
		tediId: storedOwner.tediId as string | null,
		orgId: storedOwner.orgId as string | null,
		objectId,
	};
	return new RuntimeAdmission(storage, canonicalOwner, () =>
		fail("guard cannot verify transitions"),
	).read();
}
/** Storage adapter for permanent admission. Does not activate a runtime on construction. */
export class RuntimeAdmissionDO {
	readonly gate: RuntimeAdmission;
	private readonly db: RuntimeAdmissionDb;
	private readonly ctx: AdmissionCtx;
	constructor(
		private readonly storage: DurableObjectStorage,
		readonly owner: AdmissionOwner,
		facetCustody?: FacetAdmissionCustody,
	) {
		this.owner = Object.freeze({ ...owner });
		this.db = openRuntimeAdmissionStore(storage);
		this.gate = new RuntimeAdmission(storage, this.owner, (action, input) =>
			this.verify(action, input),
		);
		this.ctx = {
			storage,
			db: this.db,
			owner: this.owner,
			facetCustody,
			gate: this.gate,
		};
	}
	read() {
		return this.gate.read();
	}
	/** Explicit operator cutover; never called by runtime startup or turn recovery. */
	migrateLegacyAccounting(input: {
		operationId: string;
		expectedGeneration: number;
	}): AdmissionSnapshot {
		return this.storage.transactionSync(() => {
			const current = this.read();
			if (
				!current ||
				current.state !== "held" ||
				current.generation !== input.expectedGeneration
			)
				fail("accounting migration requires current held generation");
			// Validate the old journals before removing them from the hashed facts.
			nativeSnapshot(this.ctx);
			for (const [key, value] of this.storage.kv.list()) {
				if (!key.startsWith("think-accounting:")) continue;
				const archive = `runtime-retired-accounting:${key}`;
				if (this.storage.kv.get(archive) !== undefined)
					fail("retired accounting archive already exists");
				this.storage.kv.put(archive, value);
				this.storage.kv.delete(key);
			}
			const snapshot = nativeSnapshot(this.ctx);
			const evidence = createHash("sha256")
				.update(
					canonical({
						action: "release",
						owner: this.owner,
						snapshot,
						claim: null,
					}),
				)
				.digest("hex");
			if (!findRuntimeAdmissionEvidence(this.db, evidence))
				insertRuntimeAdmissionEvidence(this.db, {
					digest: evidence,
					action: "release",
					snapshot,
					claim: null,
				});
			// Release rechecks owner, idle claims and the new baseline in this transaction.
			return this.gate.release({ ...input, evidence });
		});
	}
	/** Evidence is content addressed, then reread inside the admission transaction. No boolean trust shortcut. */
	async prepareEvidence(
		action: VerificationAction,
		claim?: {
			turnId: string;
			requestHash: string;
			generation: number;
			submissionId: string;
		},
	): Promise<string> {
		if (action === "complete") {
			if (!claim) fail("missing original terminal ownership");
			const verified = await this.lookupAcceptedTurn(claim.turnId);
			if (
				canonical(readIdentity(this.ctx, claim.turnId)) !==
					canonical(verified) ||
				verified.requestHash !== claim.requestHash ||
				verified.generation !== claim.generation
			)
				fail("original receipt identity changed");
		}
		const snapshot =
			action === "complete"
				? receiptSnapshot(this.ctx, claim)
				: nativeSnapshot(this.ctx);
		const hash = await digest(
			canonical({ action, owner: this.owner, snapshot, claim: claim ?? null }),
		);
		this.storage.transactionSync(() => {
			if (
				(action === "complete"
					? receiptSnapshot(this.ctx, claim)
					: nativeSnapshot(this.ctx)) !== snapshot
			)
				fail("baseline changed while hashing");
			if (action === "complete") assertTerminalCustody(this.ctx, claim);
			ensureRuntimeAdmissionTables(this.storage);
			const existing = findRuntimeAdmissionEvidence(this.db, hash);
			const claimText = claim ? canonical(claim) : null;
			if (
				existing &&
				(existing.snapshot !== snapshot ||
					existing.action !== action ||
					existing.claim !== claimText)
			)
				fail("evidence identity conflict");
			if (!existing)
				insertRuntimeAdmissionEvidence(this.db, {
					digest: hash,
					action,
					snapshot,
					claim: claimText,
				});
		});
		return hash;
	}
	private verify(
		action: VerificationAction,
		input: Readonly<Record<string, unknown>>,
	): AdmissionEvidence {
		// No evidence ever recorded. Before the migration chain this was a
		// missing table; another admission write may now have created it empty.
		if (
			!hasAdmissionTable(this.ctx, "runtime_admission_evidence") ||
			!hasRuntimeAdmissionEvidence(this.db) ||
			typeof input.evidence !== "string"
		)
			fail("missing explicit baseline evidence");
		const e = findRuntimeAdmissionEvidence(this.db, input.evidence);
		if (!e || e.action !== action) fail("stale baseline evidence");
		let original: AdmissionEvidence["claim"];
		if (action === "complete") {
			const c = e.claim ? parse(e.claim) : fail("missing terminal evidence");
			const claim = {
				turnId: text(c.turnId),
				requestHash: text(c.requestHash),
				generation: c.generation as number,
				submissionId: text(c.submissionId),
			};
			if (
				claim.turnId !== input.turnId ||
				claim.requestHash !== input.requestHash ||
				claim.generation !== input.generation
			)
				fail("original receipt identity changed");
			assertTerminalCustody(this.ctx, claim);
			original = {
				turnId: claim.turnId,
				requestHash: claim.requestHash,
				generation: claim.generation,
			};
		}
		if (
			e.snapshot !==
			(action === "complete"
				? receiptSnapshot(
						this.ctx,
						e.claim
							? (parse(e.claim) as unknown as {
									turnId: string;
									requestHash: string;
									generation: number;
									submissionId: string;
								})
							: undefined,
					)
				: nativeSnapshot(this.ctx))
		)
			fail("stale baseline evidence");
		return {
			owner: this.owner,
			digest: input.evidence,
			complete: true,
			unknown: 0,
			nonterminal: 0,
			...(original ? { claim: original, terminal: true } : {}),
		};
	}
	/** Parent supplies its verified principal; never take principalId from an untrusted turn payload. */
	async beginAcceptedTurn(input: {
		runId: string;
		sessionKey: string;
		principalId: string;
		input: unknown;
		expectedGeneration: number;
	}): Promise<{
		newlyAccepted: boolean;
		claim: TurnClaim;
		accepted: AcceptedRuntimeTurn;
	}> {
		const fullInput = canonical(input.input),
			inputHash = await digest(fullInput);
		const fields = {
			owner: this.owner,
			runId: text(input.runId),
			sessionKey: text(input.sessionKey),
			principalId: text(input.principalId),
			inputHash,
			generation: input.expectedGeneration,
		};
		const accepted = {
			...fields,
			requestHash: await digest(canonical(fields)),
		};
		return this.storage.transactionSync(() => {
			ensureRuntimeAdmissionTables(this.storage);
			const previous = findRuntimeAdmissionIdentity(this.db, accepted.runId);
			if (
				previous &&
				(previous.record !== canonical(accepted) ||
					previous.input !== fullInput)
			)
				fail("accepted input identity changed");
			const result = this.gate.beginTurn({
				turnId: accepted.runId,
				requestHash: accepted.requestHash,
				expectedGeneration: accepted.generation,
			});
			if (!previous)
				insertRuntimeAdmissionIdentity(this.db, {
					runId: accepted.runId,
					record: canonical(accepted),
					input: fullInput,
				});
			return { ...result, accepted };
		});
	}
	async lookupAcceptedTurn(runId: string): Promise<AcceptedRuntimeTurn> {
		const a = readIdentity(this.ctx, runId),
			{ requestHash, ...fields } = a;
		if ((await digest(canonical(fields))) !== requestHash)
			fail("accepted identity hash mismatch");
		const row = findRuntimeAdmissionIdentity(this.db, runId);
		if (!row || (await digest(row.input)) !== a.inputHash)
			fail("accepted input hash mismatch");
		const c = this.gate.claim(runId);
		if (
			!c ||
			c.requestHash !== a.requestHash ||
			c.generation !== a.generation ||
			canonical(readIdentity(this.ctx, runId)) !== canonical(a)
		)
			fail("accepted claim changed");
		return a;
	}
	async assertOriginalClaim(input: {
		runId: string;
		sessionKey?: string;
		principalId?: string;
		inputHash?: string;
		input?: unknown;
	}): Promise<AcceptedRuntimeTurn> {
		const a = await this.lookupAcceptedTurn(input.runId);
		if (
			(input.sessionKey !== undefined && input.sessionKey !== a.sessionKey) ||
			(input.principalId !== undefined &&
				input.principalId !== a.principalId) ||
			(input.inputHash !== undefined && input.inputHash !== a.inputHash) ||
			(Object.hasOwn(input, "input") &&
				(await digest(canonical(input.input))) !== a.inputHash)
		)
			fail("original accepted identity changed");
		return a;
	}
	/** Trusted parent calls only after owned answer, actual accounting, outbox and ledger settlement. */
	async recordTerminalReceipt(
		runId: string,
		input: { sourceId: string; receipt: unknown },
	): Promise<AcceptedRuntimeTurn> {
		const accepted = await this.lookupAcceptedTurn(runId),
			payload = canonical({
				accepted,
				sourceId: text(input.sourceId),
				receipt: input.receipt,
			});
		this.storage.transactionSync(() => {
			if (canonical(readIdentity(this.ctx, runId)) !== canonical(accepted))
				fail("original accepted identity changed");
			ensureRuntimeAdmissionTables(this.storage);
			const prior = findRuntimeAdmissionReceipt(this.db, runId);
			if (prior !== undefined && prior !== payload)
				fail("terminal receipt conflict");
			if (prior === undefined)
				insertRuntimeAdmissionReceipt(this.db, { runId, record: payload });
		});
		return accepted;
	}
	/** Run only after replay has verified the accepted input. */
	completedFacetResult<Result>(runId: string): Result | undefined {
		const claim = this.gate.claim(runId);
		if (claim?.status !== "completed") return undefined;
		const stored = findRuntimeAdmissionReceipt(this.db, runId);
		if (stored === undefined) fail("missing terminal receipt");
		const terminal = parse(stored);
		if (
			terminal.sourceId !== runId ||
			canonical(terminal.accepted) !== canonical(readIdentity(this.ctx, runId))
		)
			fail("terminal receipt identity changed");
		return record(record(terminal.receipt).result) as Result;
	}
	/** Final local wire check: no awaits, initialization, or authority inferred from metadata. */
	assertAcceptedTurnSync(input: {
		runId: string;
		expected?: AcceptedRuntimeTurn;
	}): AcceptedRuntimeTurn {
		const a = readIdentity(this.ctx, input.runId),
			{ requestHash, ...fields } = a;
		const row = findRuntimeAdmissionIdentity(this.db, input.runId);
		if (
			createHash("sha256").update(canonical(fields)).digest("hex") !==
			requestHash
		)
			fail("accepted identity hash mismatch");
		if (
			!row ||
			createHash("sha256").update(row.input).digest("hex") !== a.inputHash
		)
			fail("accepted input hash mismatch");
		if (input.expected && canonical(a) !== canonical(input.expected))
			fail("accepted identity changed");
		this.gate.assertTurn({
			turnId: a.runId,
			requestHash: a.requestHash,
			generation: a.generation,
		});
		return a;
	}
	async assertAcceptedTurn(input: {
		runId: string;
		sessionKey?: string;
		principalId?: string;
		inputHash?: string;
		input?: unknown;
	}): Promise<AcceptedRuntimeTurn> {
		const a = await this.lookupAcceptedTurn(input.runId);
		if (
			(input.sessionKey !== undefined && input.sessionKey !== a.sessionKey) ||
			(input.principalId !== undefined &&
				input.principalId !== a.principalId) ||
			(input.inputHash !== undefined && input.inputHash !== a.inputHash) ||
			(Object.hasOwn(input, "input") &&
				(await digest(canonical(input.input))) !== a.inputHash)
		)
			fail("accepted identity changed");
		this.gate.assertTurn({
			turnId: a.runId,
			requestHash: a.requestHash,
			generation: a.generation,
		});
		return a;
	}
}
