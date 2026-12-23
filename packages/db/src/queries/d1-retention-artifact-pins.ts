import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { anyIds, jsonRead } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { skillRuns as schemaSkillRuns } from "../schema/cognitive";
import { memoryFacts as schemaMemoryFacts } from "../schema/memory-facts";
import { osGadgetExecutions as schemaOsGadgetExecutions } from "../schema/os-gadget-executions";
import { tediArtifacts as schemaTediArtifacts } from "../schema/tedi-artifacts";
import { workEvidence as schemaWorkEvidence } from "../schema/work-evidence";
import { D1_RETENTION_PAGE_ROWS } from "./d1-retention-tables";

/** `/runs/<id>/` segments of a `skill://` URI; the trailing slash is implied. */
function skillUriRunIds(uri: unknown): string[] {
	if (typeof uri !== "string" || !uri.startsWith("skill://")) return [];
	const ids: string[] = [];
	for (const match of `${uri}/`.matchAll(/\/runs\/([^/]+)\//g)) {
		if (match[1]) ids.push(match[1]);
	}
	return ids;
}

function pinKey(organizationId: unknown, id: unknown): string {
	return `${String(organizationId)}\u0000${String(id)}`;
}

/**
 * Everything that currently pins a skill run or one of its artifacts inside
 * its organization: a memory fact whose `skill://` source names the run, Work
 * evidence that cites the artifact directly, and Work evidence that cites a
 * registry artifact produced by the run (by run id, by its governed producer
 * execution, or by a `skill://` URI). The pinned set is small (a few hundred
 * rows live) while the artifact ledger holds hundreds of thousands, so it is
 * read once per page and applied in memory. A correlated `NOT EXISTS` per
 * candidate row scanned every fact of the organization again for each row
 * (millions of rows read per page), which exhausted D1's CPU budget in
 * production.
 */
interface D1ArtifactPins {
	/** `organization\0runId` */
	runs: Set<string>;
	/** `organization\0artifactId` */
	artifacts: Set<string>;
}

async function loadArtifactPins(db: DbQueryClient): Promise<D1ArtifactPins> {
	const osGadgetExecutions = coreTable(db, schemaOsGadgetExecutions);
	const tediArtifacts = coreTable(db, schemaTediArtifacts);
	const workEvidence = coreTable(db, schemaWorkEvidence);
	const memoryFacts = coreTable(db, schemaMemoryFacts);
	const pins: D1ArtifactPins = { runs: new Set(), artifacts: new Set() };
	const facts = await db
		.select({
			organizationId: memoryFacts.organizationId,
			source: memoryFacts.source,
		})
		.from(memoryFacts)
		// A binary prefix range seeks idx_memory_facts_source; substr scanned
		// every organization's facts on each retention page and delete recheck.
		.where(
			sql`${memoryFacts.source} >= 'skill://' AND ${memoryFacts.source} < 'skill:/0'`,
		);
	for (const fact of facts) {
		for (const runId of skillUriRunIds(fact.source))
			pins.runs.add(pinKey(fact.organizationId, runId));
	}
	const evidence = await db
		.select({
			orgId: workEvidence.orgId,
			uri: workEvidence.uri,
			resolvedArtifactId: jsonRead(db, workEvidence.metadata, [
				"_tedixEvidence",
				"artifactId",
			]).mapWith(String),
		})
		.from(workEvidence)
		.where(sql`substr(${workEvidence.uri}, 1, 11) = 'artifact://'`);
	// Registry artifact ids each evidence row may name, by organization.
	const registryCandidates = new Map<string, Set<string>>();
	for (const row of evidence) {
		const direct = row.uri.slice("artifact://".length);
		pins.artifacts.add(pinKey(row.orgId, direct));
		const candidates = registryCandidates.get(direct) ?? new Set<string>();
		candidates.add(row.orgId);
		registryCandidates.set(direct, candidates);
		if (typeof row.resolvedArtifactId === "string" && row.resolvedArtifactId) {
			const resolved =
				registryCandidates.get(row.resolvedArtifactId) ?? new Set<string>();
			resolved.add(row.orgId);
			registryCandidates.set(row.resolvedArtifactId, resolved);
		}
	}
	const producerExecutions = new Map<string, Set<string>>();
	const candidateIds = [...registryCandidates.keys()];
	for (
		let start = 0;
		start < candidateIds.length;
		start += D1_RETENTION_PAGE_ROWS
	) {
		const chunk = candidateIds.slice(start, start + D1_RETENTION_PAGE_ROWS);
		const registered = await db
			.select({
				id: tediArtifacts.id,
				organizationId: tediArtifacts.organizationId,
				runId: tediArtifacts.runId,
				producerExecutionId: tediArtifacts.producerExecutionId,
				uri: tediArtifacts.uri,
			})
			.from(tediArtifacts)
			.where(anyIds(db, tediArtifacts.id, chunk));
		for (const artifact of registered) {
			// Evidence pins a registry artifact only inside its own organization.
			if (!registryCandidates.get(artifact.id)?.has(artifact.organizationId))
				continue;
			if (artifact.runId)
				pins.runs.add(pinKey(artifact.organizationId, artifact.runId));
			for (const runId of skillUriRunIds(artifact.uri))
				pins.runs.add(pinKey(artifact.organizationId, runId));
			if (artifact.producerExecutionId) {
				const orgs =
					producerExecutions.get(artifact.producerExecutionId) ??
					new Set<string>();
				orgs.add(artifact.organizationId);
				producerExecutions.set(artifact.producerExecutionId, orgs);
			}
		}
	}
	const executionIds = [...producerExecutions.keys()];
	for (
		let start = 0;
		start < executionIds.length;
		start += D1_RETENTION_PAGE_ROWS
	) {
		const chunk = executionIds.slice(start, start + D1_RETENTION_PAGE_ROWS);
		const executions = await db
			.select({
				id: osGadgetExecutions.id,
				organizationId: osGadgetExecutions.organizationId,
				runId: osGadgetExecutions.runId,
			})
			.from(osGadgetExecutions)
			.where(anyIds(db, osGadgetExecutions.id, chunk));
		for (const execution of executions) {
			if (
				execution.runId &&
				producerExecutions.get(execution.id)?.has(execution.organizationId)
			)
				pins.runs.add(pinKey(execution.organizationId, execution.runId));
		}
	}
	return pins;
}

/** The columns the reference check needs from an artifact row. */
interface D1ArtifactCandidate {
	id?: JsonValue;
	run_id?: JsonValue;
}

/**
 * IDs of artifact rows that may leave the main database right now: the run
 * exists, is finished and not restarting, and neither the run nor the artifact
 * is pinned. Reads the current pins and the rows' runs, so a reference added
 * after an earlier check is honoured.
 */
export async function movableArtifactIds(
	db: DbQueryClient,
	rows: readonly D1ArtifactCandidate[],
): Promise<Set<string>> {
	const skillRuns = coreTable(db, schemaSkillRuns);
	const movable = new Set<string>();
	if (rows.length === 0) return movable;
	const pins = await loadArtifactPins(db);
	const runIds = [...new Set(rows.map((row) => String(row.run_id)))];
	const runs = new Map<
		string,
		{
			id: string;
			organizationId: string;
			status: string;
			completedAt: unknown;
			restartRequestedAt: unknown;
		}
	>();
	for (let start = 0; start < runIds.length; start += D1_RETENTION_PAGE_ROWS) {
		const chunk = runIds.slice(start, start + D1_RETENTION_PAGE_ROWS);
		const found = await db
			.select({
				id: skillRuns.id,
				organizationId: skillRuns.organizationId,
				status: skillRuns.status,
				completedAt: skillRuns.completedAt,
				restartRequestedAt: skillRuns.restartRequestedAt,
			})
			.from(skillRuns)
			.where(anyIds(db, skillRuns.id, chunk));
		for (const run of found) runs.set(run.id, run);
	}
	for (const row of rows) {
		const run = runs.get(String(row.run_id));
		if (
			!run ||
			!["completed", "failed", "canceled"].includes(run.status) ||
			run.completedAt === null ||
			run.completedAt === undefined ||
			run.restartRequestedAt !== null
		)
			continue;
		if (pins.runs.has(pinKey(run.organizationId, run.id))) continue;
		if (pins.artifacts.has(pinKey(run.organizationId, row.id))) continue;
		movable.add(String(row.id));
	}
	return movable;
}
