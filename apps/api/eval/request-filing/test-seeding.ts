import { coreTable } from "@tedix/db/core-store/client";
import type { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import type { AgentSessionRequestRow } from "@tedix/db/schema/agent-session-requests";
import { projects } from "@tedix/db/schema/projects";
import { tediObjectives } from "@tedix/db/schema/tedi-objectives";
import { workItems } from "@tedix/db/schema/work-items";
import { workAgentSessions } from "@tedix/db/schema/work-agent-sessions";
import { recordAgentSessionRequests } from "@tedix/db/queries/agent-session-requests";
import {
	FILING_HARNESS,
	FILING_NOW,
	FILING_ORG,
	FILING_OWNER,
	FILING_PORTFOLIO,
	FILING_SESSION_KEY,
	type FilingCase,
} from "./fixtures";

export async function seedFilingCase(
	test: FilingCase,
	{ db, engine }: Awaited<ReturnType<typeof createMigratedPostgres>>,
) {
	await engine.query(
		"INSERT INTO organizations (id, name, slug) VALUES ($1, 'Filing holdout', 'filing-holdout')",
		[FILING_ORG],
	);
	await engine.query(
		"INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi-holdout', $1, 'Holdout', 'holdout')",
		[FILING_ORG],
	);
	for (let i = 0; i < (test.extraProjects ?? 0); i++)
		await db.insert(coreTable(db, projects)).values({
			id: `filler-${i}`,
			orgId: FILING_ORG,
			key: `FIL${i}`,
			name: `Filler portfolio entry ${i} covering unrelated topics`,
			description: "Fictional filler project covering unrelated ledger topics",
			createdAt: FILING_NOW,
		});
	for (const project of FILING_PORTFOLIO)
		await db.insert(coreTable(db, projects)).values({
			id: project.id,
			orgId: FILING_ORG,
			key: project.key,
			name: project.name,
			description: project.description,
			createdAt: FILING_NOW,
		});
	await db.insert(coreTable(db, tediObjectives)).values({
		id: "objective-ops",
		tediId: "tedi-holdout",
		accountableOwnerType: "tedi",
		accountableOwnerId: "tedi-holdout",
		orgId: FILING_ORG,
		title: "Operations",
		description: "Keep recurring operations reliable",
		createdAt: FILING_NOW,
	});
	for (const work of test.work ?? [])
		await db.insert(coreTable(db, workItems)).values({
			id: work.id,
			orgId: FILING_ORG,
			title: work.title,
			projectId: work.projectId,
			disposition: work.disposition ?? "accepted",
			admissionSpecRevision: "filing-eval",
			createdAt: FILING_NOW,
		});
	if (test.session)
		await db.insert(coreTable(db, workAgentSessions)).values({
			id: "session",
			organizationId: FILING_ORG,
			userId: FILING_OWNER,
			harness: FILING_HARNESS,
			sessionKey: FILING_SESSION_KEY,
			projectId: test.session.projectId,
			label: test.session.label,
			summary: test.session.summary ?? "",
			state: "working",
			stateSince: FILING_NOW,
			lastEventAt: FILING_NOW,
		});
	const [row] = await recordAgentSessionRequests(db, {
		organizationId: FILING_ORG,
		userId: FILING_OWNER,
		harness: FILING_HARNESS,
		sessionKey: FILING_SESSION_KEY,
		sourceKey: `holdout-${test.id}`,
		sourceAt: FILING_NOW,
		now: FILING_NOW,
		repository: "example/holdout",
		requests: [{ kind: test.kind, text: test.text }],
	});
	return row as AgentSessionRequestRow;
}
