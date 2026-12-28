import { tediRationaleRecords } from "../schema-pg/tables/tedis";
import { createMigratedPostgres } from "../test/test-postgres";
import { SkillWorkshopProposeInputSchema } from "@tedix/api-contract/schemas/cognitive-skills";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	mineToolSequencePatterns,
	type MinedToolSequencePattern,
} from "./trajectory-mining/patterns";
import {
	bindNativeTelemetryIdentities,
	composeTrajectorySkillProposal,
	filterNovelPatterns,
	filterPatternsWithCanonicalToolIds,
} from "./trajectory-mining/proposals";
import { listLinkedSuccessfulEpisodes } from "./trajectory-mining/reads";
import {
	extractRunToolSequences,
	parseToolCallRef,
	type RunToolSequence,
} from "./trajectory-mining/refs";

describe("tool-call refs", () => {
	it("parses a cron run ID containing colons", () => {
		expect(
			parseToolCallRef("tedi-1:cron:job-9:1752600000:step:3:1:list_skills"),
		).toEqual({
			runId: "tedi-1:cron:job-9:1752600000",
			stepNumber: 3,
			index: 1,
			toolName: "list_skills",
		});
	});

	it("rejects malformed refs", () => {
		expect(parseToolCallRef("run-1:directives:3")).toBeNull();
		expect(parseToolCallRef("run-1:step:2")).toBeNull();
		expect(parseToolCallRef("run-1:step:x:0:tool")).toBeNull();
		expect(parseToolCallRef(":step:1:0:tool")).toBeNull();
	});

	it("merges and orders refs by embedded run ID, step and index", () => {
		expect(
			extractRunToolSequences([
				{
					runId: "run-1",
					toolCallRefs: [
						"run-1:step:2:0:get_skill",
						"run-1:step:1:1:read_file",
						"garbage",
					],
				},
				{
					runId: "run-1",
					toolCallRefs: [
						"run-1:step:2:0:get_skill",
						"run-1:step:1:0:list_skills",
						"run-2:step:1:0:code",
					],
				},
				{ runId: "run-3", toolCallRefs: null },
			]),
		).toEqual([
			{ runId: "run-1", tools: ["list_skills", "read_file", "get_skill"] },
			{ runId: "run-2", tools: ["code"] },
		]);
	});
});

function recurringRuns(
	prefix: string,
	count: number,
	tools: string[],
): RunToolSequence[] {
	return Array.from({ length: count }, (_, i) => ({
		runId: `${prefix}-${i + 1}`,
		tools,
	}));
}

describe("mineToolSequencePatterns", () => {
	const pair = ["list_skills", "get_skill"];
	const routine = [...pair, "improve_skill"];

	it("keeps only the full routine when its shorter windows have equal support", () => {
		expect(mineToolSequencePatterns(recurringRuns("run", 3, routine))).toEqual([
			{
				tools: routine,
				key: "list_skills > get_skill > improve_skill",
				support: 3,
				supportRunIds: ["run-1", "run-2", "run-3"],
			},
		]);
	});

	it("requires three distinct runs and excludes single-tool repetition", () => {
		expect(
			mineToolSequencePatterns([
				{ runId: "repeat", tools: [...pair, ...pair, ...pair] },
				{ runId: "once", tools: pair },
				...recurringRuns("single-tool", 3, ["code", "code", "code"]),
			]),
		).toEqual([]);
	});

	it("keeps the more common short routine and orders equally supported routines", () => {
		const patterns = mineToolSequencePatterns([
			...recurringRuns("partial", 2, pair),
			...recurringRuns("short-z", 3, ["write_file", "read_file"]),
			...recurringRuns("short-a", 3, ["archive_file", "read_file"]),
			...recurringRuns("full", 3, routine),
		]);
		expect(patterns.map(({ key, support }) => [key, support])).toEqual([
			["list_skills > get_skill", 5],
			["list_skills > get_skill > improve_skill", 3],
			["archive_file > read_file", 3],
			["write_file > read_file", 3],
		]);
	});
});

const pattern: MinedToolSequencePattern = {
	key: "list_skills > get_skill",
	tools: ["list_skills", "get_skill"],
	support: 3,
	supportRunIds: ["run-1", "run-2", "run-3"],
};
const listSkillId = "11111111-1111-8111-8111-111111111111";
const getSkillId = "22222222-2222-8222-8222-222222222222";
const toolIdByName = new Map([
	["list_skills", listSkillId],
	["get_skill", getSkillId],
]);

describe("trajectory proposals", () => {
	it("produces a Workshop payload with ordered bindings and supporting run citations", () => {
		const draft = composeTrajectorySkillProposal(pattern, { toolIdByName });
		const parsed = SkillWorkshopProposeInputSchema.parse({
			...draft,
			tediId: "tedi-1",
		});
		expect(parsed.toolIds).toEqual([listSkillId, getSkillId]);
		for (const runId of pattern.supportRunIds) {
			expect(parsed.content).toContain(runId);
		}
	});

	it("does not re-propose a previously archived trajectory", () => {
		const { tags } = composeTrajectorySkillProposal(pattern, { toolIdByName });
		expect(
			filterNovelPatterns(
				[pattern],
				[
					{
						id: "rejected",
						title: null,
						toolIds: null,
						tags,
						lifecycleState: "archived",
					},
				],
			),
		).toEqual({
			novel: [],
			skipped: [
				{
					key: pattern.key,
					reason: "existing_trajectory_proposal",
					skillId: "rejected",
				},
			],
		});
	});

	it.each([
		["runtime names", ["list_skills", "get_skill"]],
		["canonical IDs", [listSkillId, getSkillId]],
	])("deduplicates an active skill using %s", (_, toolIds) => {
		expect(
			filterNovelPatterns(
				[pattern],
				[
					{
						id: "existing",
						title: null,
						toolIds,
						tags: null,
						lifecycleState: "active",
					},
				],
				toolIdByName,
			),
		).toEqual({
			novel: [],
			skipped: [
				{
					key: pattern.key,
					reason: "existing_skill_tool_sequence",
					skillId: "existing",
				},
			],
		});
	});

	it("allows untagged archived matches and active skills with a different order", () => {
		expect(
			filterNovelPatterns(
				[pattern],
				[
					{
						id: "archived",
						title: null,
						toolIds: pattern.tools,
						tags: null,
						lifecycleState: "archived",
					},
					{
						id: "reversed",
						title: null,
						toolIds: [getSkillId, listSkillId],
						tags: null,
						lifecycleState: "active",
					},
				],
				toolIdByName,
			),
		).toEqual({ novel: [pattern], skipped: [] });
	});

	it("refuses direct composition with a missing binding", () => {
		expect(() =>
			composeTrajectorySkillProposal(pattern, {
				toolIdByName: new Map([["list_skills", listSkillId]]),
			}),
		).toThrow(/UNRESOLVED_TRAJECTORY_TOOLS: get_skill/);
	});
});

describe("trajectory tool bindings", () => {
	const nativePattern = {
		...pattern,
		key: "list_skills > request_workstation",
		tools: ["list_skills", "request_workstation"],
	};
	const ambiguousPattern = {
		...pattern,
		key: "list_skills > send",
		tools: ["list_skills", "send"],
	};
	const resolution = {
		toolIdByName,
		unresolved: ["request_workstation"],
		ambiguous: ["send"],
	};

	it("keeps complete routines and reports missing bindings", () => {
		expect(
			filterPatternsWithCanonicalToolIds([pattern, nativePattern], resolution),
		).toEqual({
			resolved: [pattern],
			skipped: [
				{
					key: nativePattern.key,
					reason: "unresolved_tool_identity",
					toolNames: ["request_workstation"],
				},
			],
		});
	});

	it("binds native telemetry without accepting ambiguous tool names", () => {
		const bound = bindNativeTelemetryIdentities(resolution);
		const { resolved, skipped } = filterPatternsWithCanonicalToolIds(
			[nativePattern, ambiguousPattern],
			bound,
		);
		expect(resolved).toEqual([nativePattern]);
		expect(skipped).toEqual([
			{
				key: ambiguousPattern.key,
				reason: "ambiguous_tool_identity",
				toolNames: ["send"],
			},
		]);
		expect(composeTrajectorySkillProposal(resolved[0]!, bound).toolIds).toEqual(
			[listSkillId, "native:request_workstation"],
		);
	});
});

it("only reads episodes corroborated by execution in the same organization and tedi", async () => {
	const { db, pg, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug)
			VALUES ('org-1', 'Example', 'example'), ('org-2', 'Other', 'other');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES
			('tedi-1', 'org-1', 'Example', 'example'), ('tedi-9', 'org-1', 'Peer', 'peer');
		INSERT INTO skill_entries (id, organization_id, title, content)
			VALUES ('skill-1', 'org-1', 'Example', 'Example'), ('skill-2', 'org-2', 'Other', 'Other');
		INSERT INTO skill_runs (skill_revision, id, organization_id, status, tedi_id, skill_id, workflow_instance_id, runtime_environment) VALUES
			(1, 'completed-workflow', 'org-1', 'completed', 'tedi-1', 'skill-1', 'workflow-1', 'test'),
			(1, 'failed-workflow', 'org-1', 'failed', 'tedi-1', 'skill-1', 'workflow-2', 'test'),
			(1, 'foreign-workflow', 'org-2', 'completed', 'tedi-1', 'skill-2', 'workflow-3', 'test'),
			(1, 'foreign-episode', 'org-2', 'completed', 'tedi-1', 'skill-2', 'workflow-4', 'test');
		INSERT INTO tedi_runtime_events (id, organization_id, tedi_id, run_id, kind, runtime_backend) VALUES
			('event-1', 'org-1', 'tedi-1', 'chat', 'message', 'test'),
			('event-2', 'org-1', 'tedi-1', 'failed-workflow', 'message', 'test'),
			('event-3', 'org-1', 'tedi-9', 'other-tedi-chat', 'message', 'test'),
			('event-4', 'org-2', 'tedi-1', 'foreign-chat', 'message', 'test');
	`);
	for (const [runId, orgId] of [
		["completed-workflow", "org-1"],
		["failed-workflow", "org-1"],
		["chat", "org-1"],
		["fabricated-run", "org-1"],
		["other-tedi-chat", "org-1"],
		["foreign-chat", "org-1"],
		["foreign-workflow", "org-1"],
		["foreign-episode", "org-2"],
	] as const) {
		await pg.insert(tediRationaleRecords).values({
			id: `record-${runId}`,
			tediId: "tedi-1",
			orgId,
			runId,
			outcomeStatus: "success",
			toolCallRefs: [
				`${runId}:step:1:0:list_skills`,
				`${runId}:step:2:0:get_skill`,
			],
			proofRef: { kind: "run", ref: runId },
			action: "Fixture action",
			rationale: "Fixture rationale",
			createdAt: "2026-07-16T00:00:00.000Z",
		});
	}

	const episodes = await listLinkedSuccessfulEpisodes(db, {
		orgId: "org-1",
		since: "2026-07-01T00:00:00.000Z",
	});
	expect(episodes).toHaveLength(2);
	expect(episodes).toEqual(
		expect.arrayContaining([
			{
				runId: "chat",
				toolCallRefs: ["chat:step:1:0:list_skills", "chat:step:2:0:get_skill"],
			},
			{
				runId: "completed-workflow",
				toolCallRefs: [
					"completed-workflow:step:1:0:list_skills",
					"completed-workflow:step:2:0:get_skill",
				],
			},
		]),
	);
});
