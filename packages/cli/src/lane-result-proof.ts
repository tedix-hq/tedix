import type { DispatcherCall } from "./lane-dispatch-gateway";
import type { RunnerLog } from "./runner-log";
import { type WorkEventSchema } from "@tedix/api-contract/schemas/work-activity";
import { parseSkillRevisionEvidenceUri } from "@tedix/api-contract/schemas/work-attempts";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import * as z from "zod";
import { LaneOutcomeReadError } from "./lane-result";
import { UUID_RE } from "./work-identity";
import {
	type WorkAttempt,
	type SkillRevisionProof,
	type Receipt,
} from "./lane-receipts";
import type { AttemptPage, DispatchItem } from "./lane-dispatch-projection";

import {
	admittedLaneFence,
	LaneResultRefusedError,
	LaneResultRevisionError,
	LaneSkillProofReadError,
	permanentSkillProofFailure,
} from "./lane-result-proof-helpers";

export {
	admittedLaneFence,
	LaneResultRefusedError,
	LaneResultRevisionError,
	LaneSkillProofReadError,
} from "./lane-result-proof-helpers";

export class LaneResultProof {
	constructor(
		private readonly call: DispatcherCall,
		private readonly log: RunnerLog["log"],
	) {}
	async skillRevisionProof(
		receipt: Receipt,
		evidenceId?: string,
	): Promise<SkillRevisionProof | undefined> {
		const expected = receipt.skillRevisionArtifact;
		if (!expected && receipt.laneResult?.outcome !== "completed")
			return undefined;
		let ledger: {
			data?: Array<Record<string, unknown>>;
			nextCursor?: unknown;
		};
		try {
			ledger = await this.call(
				["work", "evidence", receipt.itemId, "--limit", "100"],
				receipt.session,
				receipt.executorKey,
			);
		} catch (error) {
			throw new LaneSkillProofReadError(String(error));
		}
		if (!Array.isArray(ledger.data))
			throw new LaneSkillProofReadError("Skill evidence ledger is unavailable");
		const candidates = ledger.data.filter(
			(row) =>
				row.kind === "skill_revision" &&
				row.attemptId === receipt.attemptId &&
				(evidenceId === undefined || row.id === evidenceId),
		);
		for (const evidence of candidates) {
			const uri = typeof evidence.uri === "string" ? evidence.uri : "";
			// This form may name a skill in an organization this runner cannot
			// read; the server checks the run and the live revision at settlement.
			const target = parseSkillRevisionEvidenceUri(uri);
			if (target) {
				if (
					receipt.laneResult?.outcome !== "completed" ||
					(expected &&
						(target.skillId !== expected.skillId ||
							target.skillRevision !== expected.skillRevision))
				)
					continue;
				return {
					evidenceId: String(evidence.id),
					evidenceUri: uri,
					...target,
				};
			}
			if (!expected) continue;
			const runId = uri.startsWith("skill://runs/")
				? uri.slice("skill://runs/".length)
				: "";
			if (!UUID_RE.test(runId)) continue;
			let run: Record<string, unknown>;
			try {
				run = await this.call(
					["skill", "status", runId],
					receipt.session,
					receipt.executorKey,
				);
			} catch (error) {
				if (permanentSkillProofFailure(error)) continue;
				throw new LaneSkillProofReadError(String(error));
			}
			if (
				run.runId !== runId ||
				run.status !== "completed" ||
				typeof run.skillId !== "string" ||
				!UUID_RE.test(run.skillId) ||
				!Number.isInteger(run.skillRevision) ||
				Number(run.skillRevision) < 1 ||
				run.skillId !== expected.skillId ||
				run.skillRevision !== expected.skillRevision ||
				(typeof run.workItemId === "string" &&
					run.workItemId !== receipt.itemId)
			)
				continue;
			let skill: Record<string, unknown>;
			try {
				skill = await this.call(
					["skill", "show", run.skillId],
					receipt.session,
					receipt.executorKey,
				);
			} catch (error) {
				if (permanentSkillProofFailure(error)) continue;
				throw new LaneSkillProofReadError(String(error));
			}
			if (
				skill.id !== run.skillId ||
				skill.lifecycleState !== "active" ||
				skill.tediId !== null
			)
				continue;
			return {
				evidenceId: String(evidence.id),
				evidenceUri: uri,
				skillId: run.skillId,
				skillRevision: Number(run.skillRevision),
				skillRunId: runId,
			};
		}
		if (expected && ledger.nextCursor !== null)
			throw new LaneSkillProofReadError(
				"Complete skill evidence ledger is unavailable",
			);
		return undefined;
	}
	async checkCommitCustody(
		receipt: Receipt,
		session: string,
		commitSha: string,
		committedAt: number,
		options?: { alreadyLanded: true },
	) {
		if (
			receipt.admissionState !== "admitted" ||
			!receipt.session ||
			!receipt.executorKey ||
			!receipt.attemptId
		)
			throw new LaneOutcomeReadError(
				"Original admitted receipt is unavailable",
			);
		// Attempt pages are newest first. The same fresh read verifies the
		// live Attempt and supplies the intervals needed for commit custody.
		const { history } = await this.readFencedWork(
			receipt,
			"all",
			options?.alreadyLanded,
		);
		// A native session can have several Attempts. Bind the commit to the
		// unique admitted interval, rather than picking its latest Attempt.
		const originals = history.data.filter(
			(row) =>
				row.externalSessionKey === session &&
				Date.parse(row.startedAt) <= committedAt &&
				committedAt <=
					Math.min(
						Date.parse(row.expiresAt ?? ""),
						row.finishedAt ? Date.parse(row.finishedAt) : Infinity,
					),
		);
		const original = originals[0];
		// Any admitted Attempt on this Work whose interval covers the commit
		// vouches for it: a lane of an earlier dispatch, or an interactive
		// session that pushed the fix before this lane was dispatched. A peer
		// still running keeps custody of its own commit. Requiring the lane's
		// own dispatchVersion and a failed or expired original left every such
		// Work open until an owner completed it (6-7 Nov 2026).
		if (originals.length === 0)
			return this.rejectCommitCustody(
				receipt,
				session,
				commitSha,
				"no admitted Attempt of that session covers the commit time",
			);
		if (originals.length !== 1)
			return this.rejectCommitCustody(
				receipt,
				session,
				commitSha,
				"several Attempts of that session cover the commit time",
			);
		if (!original)
			return this.rejectCommitCustody(
				receipt,
				session,
				commitSha,
				"no original Attempt",
			);
		if (original.workItemId !== receipt.itemId)
			return this.rejectCommitCustody(
				receipt,
				session,
				commitSha,
				"the original Attempt belongs to another Work Item",
			);
		if (!original.admissionId)
			return this.rejectCommitCustody(
				receipt,
				session,
				commitSha,
				"the original Attempt was never admitted",
			);
		if (
			original.id !== receipt.attemptId &&
			original.outcome !== "failed" &&
			original.outcome !== "expired" &&
			original.outcome !== "succeeded" &&
			original.outcome !== "cancelled"
		)
			return this.rejectCommitCustody(
				receipt,
				session,
				commitSha,
				"the original Attempt has not reached a terminal outcome",
			);
		receipt.recoveredCommits = [
			...(receipt.recoveredCommits ?? []).filter(
				(row) => row.commitSha !== commitSha,
			),
			{ commitSha, attemptId: original.id, session },
		];
		return true;
	}
	private rejectCommitCustody(
		receipt: Receipt,
		session: string,
		commitSha: string,
		reason: string,
	) {
		this.log(
			"custody-rejected",
			receipt.itemId,
			`${commitSha.slice(0, 12)} from ${session}: ${reason}`,
		);
		return false;
	}
	async checkResultFence(receipt: Receipt) {
		return (await this.readFencedWork(receipt, "latest")).work;
	}
	private async readFencedWork(
		receipt: Receipt,
		attempts: "latest" | "all",
		alreadyLanded = false,
	) {
		// A run that cited an earlier commit without declaring a result has no
		// declaration to compare; the Work and its live Attempt are still checked.
		const result = receipt.laneResult;
		let detail: { workItem: DispatchItem & { orgId: string } };
		let history: { data: WorkAttempt[] };
		try {
			detail = await this.call(
				["work", "get", receipt.itemId, "--input", '{"detail":"full"}'],
				receipt.session,
				receipt.executorKey,
			);
			history =
				attempts === "all"
					? await this.admissionHistory(
							receipt.itemId,
							receipt.session,
							receipt.executorKey,
						)
					: await this.call<{ data: WorkAttempt[] }>(
							["work", "attempts", receipt.itemId, "--input", '{"limit":1}'],
							receipt.session,
							receipt.executorKey,
						);
		} catch (error) {
			throw new LaneOutcomeReadError(String(error));
		}
		const work = detail.workItem;
		const latest = history.data?.[0];
		if (
			!work ||
			work.id !== receipt.itemId ||
			(!alreadyLanded && work.disposition !== "accepted") ||
			work.version < receipt.version ||
			!latest ||
			latest.id !== receipt.attemptId ||
			latest.externalSessionKey !== receipt.session ||
			latest.metadata?.dispatchVersion !== receipt.version ||
			latest.outcome ||
			!latest.expiresAt ||
			!(Date.parse(latest.expiresAt) > Date.now()) ||
			(result?.outcome === "waiting_on_user" && work.orgId !== result.orgId)
		)
			throw new LaneOutcomeReadError(
				"Structured result retained: current Work or original live Attempt fence is unavailable",
			);
		// Custody of a landed commit belongs to the original Attempt. Only
		// settlement may decide whether its result applies to the edited Work.
		if (alreadyLanded && work.version > receipt.version)
			return { work, history };
		const live =
			result && admittedLaneFence({ ...work, version: receipt.version });
		const drifted =
			result && live
				? (Object.keys(live) as (keyof typeof live)[]).filter(
						(field) => result[field] !== live[field],
					)
				: [];
		if (drifted.length) {
			// The same revision gives the same answer on every retry; retaining
			// the result only lets the lease lapse and relaunch the run.
			if (work.version === receipt.version)
				throw new LaneResultRefusedError(
					`Work contract does not match the recorded revision (${drifted
						.map(
							(field) =>
								`${field} live ${String(JSON.stringify(live![field])).slice(0, 120)}, result ${String(JSON.stringify(result![field])).slice(0, 120)}`,
						)
						.join("; ")})`,
				);
			throw new LaneResultRevisionError(
				"The accepted Work contract changed before settlement",
			);
		}
		if (work.version > receipt.version) {
			const versions = new Set<number>();
			let afterSequence: number | null = null;
			do {
				let page: {
					events: Partial<z.infer<typeof WorkEventSchema>>[];
					nextSequence: number | null;
				};
				try {
					page = await this.call(
						[
							"work",
							"events",
							receipt.itemId,
							"--input",
							JSON.stringify({
								limit: 100,
								// The default compact rows leave out payload, actor and session.
								detail: "full",
								...(afterSequence === null ? {} : { afterSequence }),
							}),
						],
						receipt.session,
						receipt.executorKey,
					);
					if (
						!Array.isArray(page.events) ||
						(page.nextSequence !== null &&
							!(page.nextSequence > (afterSequence ?? 0)))
					)
						throw new Error("Work edit history is unavailable");
				} catch (error) {
					throw new LaneOutcomeReadError(String(error));
				}
				for (const event of page.events) {
					const version = event.payload?.workItemVersion;
					if (
						event.eventType === "work.specification_updated" &&
						event.workItemId === receipt.itemId &&
						event.actorType === "external_agent" &&
						event.actorId === latest.executorId &&
						latest.executorSessionId &&
						event.actorSessionId === latest.executorSessionId &&
						typeof version === "number" &&
						version > receipt.version &&
						version <= work.version
					)
						versions.add(version);
				}
				afterSequence = page.nextSequence;
			} while (
				afterSequence !== null &&
				versions.size < work.version - receipt.version
			);
			if (versions.size !== work.version - receipt.version)
				throw new LaneResultRevisionError(
					"Work was revised outside this Attempt's session before settlement",
				);
		}
		receipt.settlementWorkVersion = work.version;
		return { work, history };
	}
	async admissionHistory(
		itemId: string,
		session?: string,
		executorKey?: string,
		firstPage?: (id: string) => Promise<AttemptPage>,
	) {
		const data: WorkAttempt[] = [];
		let cursor: { at: string; id: string } | undefined;
		const seen = new Set<string>();
		do {
			const page: AttemptPage = firstPage
				? await firstPage(itemId)
				: await this.call<AttemptPage>(
						[
							"work",
							"attempts",
							itemId,
							"--input",
							JSON.stringify({ limit: 100, cursor }),
						],
						session,
						executorKey,
					);
			firstPage = undefined;
			if (
				!Array.isArray(page.data) ||
				(page.nextCursor !== null &&
					(!isRecord(page.nextCursor) ||
						typeof page.nextCursor.at !== "string" ||
						typeof page.nextCursor.id !== "string" ||
						!page.data.length ||
						seen.has(JSON.stringify(page.nextCursor))))
			)
				throw new Error(
					"Complete Attempt history is unavailable; admission remains held",
				);
			data.push(...page.data);
			cursor = page.nextCursor ?? undefined;
			if (cursor) seen.add(JSON.stringify(cursor));
		} while (cursor);
		return { data, nextCursor: null };
	}
}
