import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "@tedix/db/query-client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { decisionEdges } from "@tedix/db/schema/decision-graph";
import { learningInteractionEvents } from "@tedix/db/schema/learning-feedback";
import { workItems } from "@tedix/db/schema/work-items";
import { setDecisionLearningConfig } from "@tedix/db/queries/decision-learning-config";
import { DecisionLearningConfigSchema } from "@tedix/api-contract/schemas/decision-learning";
import {
	RecordAgentDecisionInputSchema,
	type RecordAgentDecisionInput,
} from "@tedix/api-contract/schemas/agent-decisions";
import type { BaseContext } from "../rpc/orpc";
import { agentDecisionFeed } from "./agent-decision-journal-reads";
import { recordAgentDecision } from "./agent-decision-journal-writes";

const ORG = "00000000-0000-4000-8000-0000000000aa";
const WORK = "00000000-0000-4000-8000-0000000000bb";
const NOW = new Date("2026-10-22T07:20:00.000Z");

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare("INSERT INTO organizations(id,name,slug) VALUES (?,?,?)")
		.run(ORG, "Harbor", "harbor");
	const db = createDbQueryClient(createD1Facade(sqlite));
	const context = {
		db,
		authType: "user",
		user: { sub: "river-sub" },
	} as unknown as BaseContext;
	return { sqlite, db, context };
}

async function seed(f: ReturnType<typeof fixture>) {
	await f.db.insert(organizationMembers).values({
		id: "member",
		organizationId: ORG,
		userId: "river",
		descopeUserId: "river-sub",
		email: "river@harbor.test",
		role: "owner",
		status: "active",
	});
	await f.db.insert(workItems).values({
		id: WORK,
		orgId: ORG,
		title: "Fictional release train",
		admissionSpecRevision: "test",
		createdAt: NOW.toISOString(),
	});
}

function decisionInput(
	overrides: Partial<RecordAgentDecisionInput> = {},
): RecordAgentDecisionInput {
	return RecordAgentDecisionInputSchema.parse({
		agentSession: "claude-code:11111111-2222-4333-8444-555566667777",
		agentName: "Lead",
		decisionClass: "lane.pause",
		question: "Pause the idle review lane?",
		options: [
			{ id: "pause", label: "Pause it" },
			{ id: "keep", label: "Keep it running" },
		],
		chosen: "pause",
		reason: "Idle for an hour while holding two slots.",
		reversibility: "two_way",
		confidence: 0.85,
		workItemId: WORK,
		commitShas: ["abc1234def"],
		occurredAt: "2026-10-22T02:00:00.000Z",
		...overrides,
	});
}

describe("agent decision journal", () => {
	it("records a decision as a learning event and graph links, idempotently", async () => {
		const f = fixture();
		await seed(f);
		const first = await recordAgentDecision(
			f.context,
			ORG,
			decisionInput(),
			NOW,
		);
		expect(first).toMatchObject({
			duplicate: false,
			classId: "agent:lead:lane.pause",
			needsPerson: false,
			askable: false,
			edgesWritten: 3,
			notice: null,
		});
		const again = await recordAgentDecision(
			f.context,
			ORG,
			decisionInput(),
			NOW,
		);
		expect(again).toMatchObject({
			decisionId: first.decisionId,
			duplicate: true,
		});

		const [event] = await f.db.select().from(learningInteractionEvents);
		expect(event).toMatchObject({
			id: first.decisionId,
			eventKind: "decided",
			surface: "agent_decision",
			issueKey: "agent:lead:lane.pause",
			actorType: "user",
			actorId: "river-sub",
			threadId: "claude-code:11111111-2222-4333-8444-555566667777",
			scopeKind: "organization",
		});
		expect(event?.metadata).toMatchObject({
			decision: { kind: "decision", recommendation: "Chose: Pause it" },
		});
		const edges = await f.db.select().from(decisionEdges);
		expect(
			edges.map((edge) => `${edge.kind}:${edge.toKind}:${edge.toId}`).sort(),
		).toEqual([
			"about:work_item:" + WORK,
			"decided_by:agent:lead",
			"evidence:commit:abc1234def",
		]);
		expect(edges.every((edge) => edge.fromId === first.decisionId)).toBe(true);
	});

	it("rejects unknown Work, foreign earlier decisions and far backdates", async () => {
		const f = fixture();
		await seed(f);
		await expect(
			recordAgentDecision(
				f.context,
				ORG,
				decisionInput({ workItemId: "00000000-0000-4000-8000-0000000000cc" }),
				NOW,
			),
		).rejects.toThrow(/Work item not found/);
		await expect(
			recordAgentDecision(
				f.context,
				ORG,
				decisionInput({
					priorDecisionId: "00000000-0000-4000-8000-0000000000dd",
				}),
				NOW,
			),
		).rejects.toThrow(/Earlier decision not found/);
		await expect(
			recordAgentDecision(
				f.context,
				ORG,
				decisionInput({ occurredAt: "2026-08-01T00:00:00.000Z" }),
				NOW,
			),
		).rejects.toThrow(/last 30 days/);
	});

	it("rate-limits one Agent-Session per hour by the organization's config", async () => {
		const f = fixture();
		await seed(f);
		await setDecisionLearningConfig(
			f.db,
			ORG,
			DecisionLearningConfigSchema.parse({
				agentDecisions: { perSessionHourlyLimit: 2 },
			}),
		);
		const now = new Date();
		for (const question of ["One?", "Two?"])
			await recordAgentDecision(
				f.context,
				ORG,
				decisionInput({ question, occurredAt: undefined }),
				now,
			);
		await expect(
			recordAgentDecision(
				f.context,
				ORG,
				decisionInput({ question: "Three?", occurredAt: undefined }),
				now,
			),
		).rejects.toThrow(/last hour/);
		await recordAgentDecision(
			f.context,
			ORG,
			decisionInput({
				question: "Other session?",
				occurredAt: undefined,
				agentSession: "codex:other-session",
			}),
			now,
		);
	});

	it("puts the viewer's own agents' decisions in their Feed", async () => {
		const f = fixture();
		await seed(f);
		await recordAgentDecision(f.context, ORG, decisionInput(), NOW);
		const items = await agentDecisionFeed(f.context, ORG, NOW);
		expect(items).toEqual([
			expect.objectContaining({
				kind: "result",
				needsAction: false,
				sentence: expect.stringContaining("Decided by Lead"),
			}),
		]);
		const other = {
			...f.context,
			user: { sub: "someone-else" },
		} as unknown as BaseContext;
		expect(await agentDecisionFeed(other, ORG, NOW)).toEqual([]);
	});
});
