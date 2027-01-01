import { runLocalPostgresSql } from "@tedix/db/test/local-postgres";
import { uid } from "../apps/os/dev/demo-pack";
import { LOCAL_DEMO_USER_ID } from "../packages/auth/src/local-demo";
import {
	LOCAL_CORE_DATABASE_URL_ENV,
	localCoreDatabaseUrl,
} from "./lib/local-core-postgres";
import {
	demoPackWorkspaceFiles,
	inlineRevisionBody,
} from "./local-demo-pack-workspace-files";
import { ORG, REVENUE_OPS, SHARED_DRAFT, TEDI } from "./local-demo-pack-ids";

type Row = Record<string, string | number | null>;
const owner = { created_by_kind: "user", created_by_id: "local-demo-owner" };

/** Every seeded workspace with the files and resources its own store starts with. */
export function localWorkspaceFiles(nowMs: number = Date.now()) {
	const seeded = "2026-08-10T00:00:00.000Z";
	return [
		{
			workspaceId: REVENUE_OPS,
			tables: {
				os_outputs: [
					{
						id: SHARED_DRAFT,
						organization_id: ORG,
						workspace_id: REVENUE_OPS,
						kind: "document",
						title: "Local Shared Draft",
						status: "active",
						current_revision_id: "00000000-0000-4000-8000-000000000009",
						...owner,
						created_at: seeded,
						updated_at: seeded,
					},
				],
				os_output_revisions: [
					{
						id: "00000000-0000-4000-8000-000000000009",
						organization_id: ORG,
						output_id: SHARED_DRAFT,
						revision: 1,
						...inlineRevisionBody({
							kind: "document",
							blocks: [{ type: "paragraph", text: "Shared local draft" }],
						}),
						access_envelope: JSON.stringify({ version: 1, sources: [] }),
						note: "Credential-free collaboration seed",
						...owner,
						created_at: seeded,
					},
				],
			} as Record<string, Row[]>,
		},
		...demoPackWorkspaceFiles(nowMs),
	];
}

/** Two results that differ by one row each way, then a run that failed. */
function weeklyPriceCheck(daysAgo: (days: number) => string) {
	const id = uid(179, 1);
	const task = "Check this week’s supplier prices.";
	const run = (days: number, reply: string, failed?: true) => ({
		id: `chat-schedule:${id}:${Date.parse(daysAgo(days))}`,
		at: daysAgo(days),
		question: `Scheduled task: ${task}`,
		reply,
		...(failed ? { failed } : {}),
	});
	const prices = (...rows: string[]) =>
		["| Item | Price | In stock |", "| --- | --- | --- |", ...rows].join("\n");
	return {
		id: uid(176, 4),
		title: "Weekly price check",
		task: { id, text: task },
		turns: [
			{
				id: uid(177, 7),
				at: daysAgo(16),
				question:
					"Every week, check our supplier prices and tell me only about changes.",
				reply:
					"I will check once a week and post the prices here. You hear from me when something changes.",
			},
			run(
				15,
				prices(
					"| Espresso beans 1 kg | €18.50 | Yes |",
					"| Oat milk 6-pack | €11.20 | Yes |",
					"| Paper cups 500 | €24.00 | Yes |",
				),
			),
			run(
				8,
				prices(
					"| Espresso beans 1 kg | €19.90 | Yes |",
					"| Oat milk 6-pack | €11.20 | Yes |",
					"| Cup lids 500 | €9.80 | Yes |",
				),
			),
			run(1, "The supplier page did not answer.", true),
		],
	};
}

function weekAwayChats(nowMs: number) {
	const daysAgo = (days: number) =>
		new Date(nowMs - days * 86_400_000).toISOString();
	return {
		personId: LOCAL_DEMO_USER_ID,
		tediId: TEDI,
		reminder: {
			id: uid(178, 1),
			conversationId: uid(176, 1),
			text: "Check whether the Lindenquay credit note arrived.",
		},
		conversations: [
			{
				id: uid(176, 1),
				title: "Lindenquay invoice follow-up",
				turns: [
					{
						id: uid(177, 1),
						at: daysAgo(7),
						question: "Which invoice should I look at first when I get back?",
						reply:
							"Start with F-241. The warehouse received 480 of the 500 units invoiced, a difference of €840.",
					},
					{
						id: uid(177, 2),
						at: daysAgo(3),
						question: "Did the delivery receipt clear up the difference?",
						reply:
							"It confirms the short delivery. The draft credit-note request still needs review; no supplier message was sent.",
					},
				],
			},
			weeklyPriceCheck(daysAgo),
			{
				id: uid(176, 2),
				title: "Morrowcart checkout recovery",
				turns: [
					{
						id: uid(177, 3),
						at: daysAgo(6),
						question: "What can the on-call team safely retry?",
						reply:
							"The rollback brought errors back to normal. The payment replay is still paused until the processor report arrives.",
					},
					{
						id: uid(177, 4),
						at: daysAgo(2),
						question: "Did the processor report arrive?",
						reply:
							"No. The replay check stopped before touching any orders. The task lists what we need from the processor.",
					},
				],
			},
			{
				id: uid(180, 20),
				title: "Harbor & Pine delivery",
				turns: [
					{
						id: uid(180, 21),
						at: daysAgo(2),
						question: "What did we tell Harbor & Pine Cafe about the cups?",
						reply:
							"Harbor & Pine Cafe was told the twelve late cups ship this week.",
					},
				],
			},
			{
				id: uid(176, 3),
				title: "Reddit review while I’m away",
				turns: [
					{
						id: uid(177, 5),
						at: daysAgo(5),
						question: "Can I catch up on the buying questions later?",
						reply:
							"Yes. The review is saved in Decisions. Two quiet threads needed no reply, and nothing was published.",
					},
					{
						id: uid(177, 6),
						at: daysAgo(1),
						question: "Which drafts should I open first?",
						reply:
							"Start with the espresso machine and office monitor questions. Both have a budget and a clear deadline.",
					},
				],
			},
		],
	};
}

if (import.meta.main) {
	const port = process.env.TEDIX_LOCAL_WORKSPACE_PORT;
	const token = process.env.TEDIX_LOCAL_WORKSPACE_SEED_TOKEN;
	if (!port || !token || process.env.TEDIX_LOCAL_RUN_MODE !== "demo")
		throw new Error("Workspace seeding requires the local demo launcher");
	const coreUrl = localCoreDatabaseUrl();
	if (!coreUrl)
		throw new Error(`Local seeding needs ${LOCAL_CORE_DATABASE_URL_ENV}`);
	// A store seeds once; a restart keeps edits made in the demo.
	for (const { workspaceId, tables } of localWorkspaceFiles()) {
		const chats =
			workspaceId === REVENUE_OPS ? weekAwayChats(Date.now()) : undefined;
		const response = await fetch(
			`http://localhost:${port}/local-demo/workspaces/${ORG}/${workspaceId}`,
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ tables, chats }),
			},
		);
		if (!response.ok)
			throw new Error(
				`Seeding workspace ${workspaceId} failed: ${response.status} ${await response.text()}`,
			);
		const { purged } = (await response.json()) as { purged: boolean };
		if (!purged) continue;
		// Deleted for good in an earlier start. The SQL seeds inserted its row
		// again before storage could say so; its apps and resources cascade.
		const [removed] = await runLocalPostgresSql(
			coreUrl,
			"DELETE FROM os_workspaces WHERE organization_id = $1 AND id = $2 RETURNING name",
			[ORG, workspaceId],
		);
		if (removed)
			console.log(
				`  Sample workspace "${removed.name}" was permanently deleted; it stays deleted`,
			);
	}
}
