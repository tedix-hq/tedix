import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { sweepElapsedWorkAttempts } from "@tedix/db/queries/work-items/attempt-expiry";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../../../test/core-postgres";
import type { BaseContext } from "../../orpc";
import { createDelegationWorkItem } from "./delegation-work-item";
import { reconcileHomeRunRowsFromChildStatus } from "./run-store-reconciliation";
import { childRunStatusKey } from "./runtime-shared";

// Authorities the organization's checks keep for the owner to complete.
const kept = vi.hoisted(() => ({ ownerOnly: [] as string[] }));
vi.mock("@tedix/db/queries/runner-policy", async (original) => {
	const real =
		await original<typeof import("@tedix/db/queries/runner-policy")>();
	return {
		...real,
		getRunnerChecks: async (
			...args: Parameters<typeof real.getRunnerChecks>
		) => ({
			...(await real.getRunnerChecks(...args)),
			ownerOnly: kept.ownerOnly,
		}),
	};
});

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const NOW = "2026-11-16T08:00:00.000Z";

async function fixture() {
	const { db, engine } = await migratedCoreFixture();
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('${ORG_ID}','Org','org');
		INSERT INTO tedis(id,organization_id,name,slug,status,mcp_capability_profile)
		VALUES('tedi-cfo','${ORG_ID}','CFO','cfo','active','standard');
	`);
	const context = {
		db,
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		userId: "fictional-requester",
	} as BaseContext;
	const addProject = (id: string, leadTediId: string | null) =>
		engine.query(
			"INSERT INTO projects(id,org_id,key,name,status,lead_tedi_id,created_at) VALUES($1,$2,$3,$4,'active',$5,$6)",
			[id, ORG_ID, id, id, leadTediId, NOW],
		);
	const delegate = (
		childRunId: string,
		content = "Draft the fictional budget summary",
		riskApprovedBy?: { type: "user"; id: string },
	) =>
		createDelegationWorkItem(context, {
			assigneeTediId: "tedi-cfo",
			childRunId,
			content,
			...(riskApprovedBy ? { riskApprovedBy } : {}),
			conversationId: "home:os:conv",
			createdAt: NOW,
			executionRequirement: {
				surface: "native",
				requiredCapabilities: [],
				fallbackSurface: null,
				prohibitedSurfaces: [],
				satisfiable: true,
				reason: "test",
			},
			homeRunId: "home-run",
			organizationId: ORG_ID,
		});
	const work = async () =>
		(
			await engine.query(
				`SELECT disposition, project_id, accountable_owner_type, accountable_owner_id, metadata->'needsProject' AS "needsProject" FROM work_items ORDER BY created_at, id`,
			)
		).rows;
	const attempts = async () =>
		(
			await engine.query<{ n: number }>(
				"SELECT count(*)::int AS n FROM work_attempts",
			)
		).rows[0]!.n;
	return { context, engine, addProject, delegate, work, attempts };
}

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
	kept.ownerOnly = [];
	f = await fixture();
});

describe("Home delegation and the project a request points at", () => {
	it("still starts a delegation when no project is known, and marks the task for sorting", async () => {
		await f.addProject("finance", null);
		await f.addProject("growth", null);
		await f.delegate("child-run-1");
		expect(await f.work()).toEqual([
			{
				disposition: "accepted",
				project_id: (
					await f.engine.query("SELECT id FROM projects WHERE key='INBOX'")
				).rows[0]!.id,
				accountable_owner_type: "tedi",
				accountable_owner_id: "tedi-cfo",
				needsProject: true,
			},
		]);
		expect(await f.attempts()).toBe(1);
		expect(
			(await f.engine.query("SELECT body FROM work_item_comments")).rows.map(
				(row) => String(row.body),
			),
		).toEqual(
			expect.arrayContaining([
				expect.stringContaining("pointed at no project"),
			]),
		);
	});

	it("files the delegation under the project the tedi leads and starts it", async () => {
		await f.addProject("finance", "tedi-cfo");
		await f.addProject("growth", null);
		await f.delegate(
			"child-run-1",
			"[[tedix-context:workspace:5eed0014-0000-4000-8000-000000000014:Finance]]\n\nPlease draft the fictional budget summary: use the sample prices.",
		);
		expect(
			(await f.engine.query("SELECT title FROM work_items")).rows[0],
		).toMatchObject({
			title: "Draft the fictional budget summary",
		});
		expect(await f.work()).toEqual([
			{
				disposition: "accepted",
				project_id: "finance",
				accountable_owner_type: "tedi",
				accountable_owner_id: "tedi-cfo",
				needsProject: null,
			},
		]);
		expect(await f.attempts()).toBe(1);
	});

	it("starts Work rated high risk by its wording with the approval of the person who sent it", async () => {
		await f.engine.exec(`
			INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role,status,kind)
			VALUES('member','${ORG_ID}','fictional-requester','fictional-sub','requester@example.test','member','active','human');
		`);
		await expect(
			f.delegate("child-run-unapproved", "Draft the fictional invoice"),
		).rejects.toThrow("Approval risk:high is missing");
		await f.delegate("child-run-1", "Draft the fictional invoice", {
			type: "user",
			id: "fictional-requester",
		});
		expect(
			(
				await f.engine.query(
					"SELECT w.risk_level, (SELECT count(*)::int FROM work_attempts a WHERE a.work_item_id=w.id) AS attempts, (SELECT d.decider_id FROM work_approval_proposals p JOIN work_approval_decisions d ON d.proposal_id=p.id WHERE p.work_item_id=w.id AND p.authority_key='risk:high' AND d.decision='approved') AS approver FROM work_items w WHERE w.source_intent_id='child-run-1'",
				)
			).rows[0],
		).toEqual({
			risk_level: "high",
			attempts: 1,
			approver: "fictional-requester",
		});
	});

	it("starts high-risk Work without an approval only while the organization's auto mode is on", async () => {
		await f.engine.exec(`
			INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role,status,kind)
			VALUES('owner','${ORG_ID}','fictional-owner','fictional-sub','owner@example.test','owner','active','human');
			INSERT INTO policy_packs(id,organization_id,name,slug,status,published_at,published_by,definition)
			VALUES('pack','${ORG_ID}','Pack','pack','active','${NOW}','fictional-sub','{"governancePolicy":{"autonomy":{"version":1,"maxRisk":"medium"}}}');
		`);
		await expect(
			f.delegate("child-run-medium", "Draft the fictional invoice"),
		).rejects.toThrow("Approval risk:high is missing");
		await f.engine.exec(
			`UPDATE policy_packs SET definition='{"governancePolicy":{"autonomy":{"version":1,"maxRisk":"high"}}}'`,
		);
		// Auto mode never approves Work that names a human-reserved action.
		await expect(
			f.delegate(
				"child-run-reserved",
				"Send an email to the customer about the sample order",
			),
		).rejects.toThrow("needs a person's approval");
		await f.delegate("child-run-auto", "Draft the fictional invoice");
		expect(await f.attempts()).toBe(1);
		expect(
			(
				await f.engine.query(
					"SELECT p.proposal->>'source' AS source, d.decider_id FROM work_approval_proposals p JOIN work_approval_decisions d ON d.proposal_id=p.id",
				)
			).rows,
		).toEqual([
			{ source: "organization_auto_mode", decider_id: "fictional-owner" },
		]);
	});

	it.each([
		{ risk: "high", lease: "live" },
		{ risk: "high", lease: "expired" },
		{ risk: "medium", lease: "live" },
		{ risk: "medium", lease: "expired" },
		{ risk: "medium", lease: "live", ownerOnly: true },
		{ risk: "medium", lease: "expired", ownerOnly: true },
	])(
		"shows the tedi's answer at once and reviews $risk-risk Work whose lease is $lease by its risk (kept for its owner: $ownerOnly)",
		async ({ risk, lease, ownerOnly }) => {
			const expired = lease === "expired";
			const settledAt = expired
				? "2026-11-16T10:00:00.000Z"
				: "2026-11-16T08:02:00.000Z";
			await f.engine.exec(`
			INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role,status,kind)
			VALUES('member','${ORG_ID}','fictional-requester','fictional-sub','requester@example.test','member','active','human');
		`);
			const workItemId = await f.delegate(
				"child-run-1",
				risk === "high" ? "Draft the fictional invoice" : undefined,
				{ type: "user", id: "fictional-requester" },
			);
			if (ownerOnly) {
				kept.ownerOnly = ["billing"];
				await f.engine.query(
					`UPDATE work_items SET required_authorities='["billing"]', admission_spec_revision='kept-for-owner', version=version+1 WHERE id=$1`,
					[workItemId],
				);
			}
			if (expired)
				expect(
					await sweepElapsedWorkAttempts(f.context.db, { now: settledAt }),
				).toMatchObject({ expired: 1 });
			await f.engine.query(
				`INSERT INTO kernel_runtime_runs(id,organization_id,conversation_id,status,delegated_tedi_id,child_run_id,metadata,started_at,created_at,updated_at)
			VALUES('home-run',$1,'home:os:conv','running','tedi-cfo','child-run-1',$2,$3,$3,$3)`,
				[ORG_ID, JSON.stringify({ workItemId }), NOW],
			);
			await f.engine.query(
				`INSERT INTO tedi_runtime_events(id,tedi_id,run_id,organization_id,conversation_id,kind,runtime_backend,payload,created_at)
			VALUES('child-answer','tedi-cfo','child-run-1',$1,'home:os:conv','message.completed','custom',$2,$3)`,
				[
					ORG_ID,
					JSON.stringify({
						role: "assistant",
						content: "The fictional invoice totals 40 euros.",
					}),
					settledAt,
				],
			);
			const row = await getKernelRuntimeRun(f.context.db, {
				id: "home-run",
				organizationId: ORG_ID,
			});
			await reconcileHomeRunRowsFromChildStatus(f.context, {
				rows: [row!],
				childRunStatuses: new Map([
					[
						childRunStatusKey("tedi-cfo", "child-run-1"),
						{
							childRunStatus: "completed",
							childRunLatestEventAt: settledAt,
							childRunTerminalAt: settledAt,
						},
					],
				]),
			});

			const replies = await f.engine.query(
				"SELECT payload->>'content' AS content, payload->'metadata'->'pendingWorkReview' AS review FROM kernel_runtime_events WHERE run_id='home-run' AND kind='message.completed'",
			);
			expect(replies.rows).toEqual([
				{
					content: "The fictional invoice totals 40 euros.",
					review: risk === "high" ? { kind: "check", workItemId } : null,
				},
			]);
			const work = await f.engine.query(
				"SELECT w.risk_level, w.disposition, w.handed_in_at IS NOT NULL AS handed_in, c.disposition AS check_disposition FROM work_items w LEFT JOIN work_items c ON c.id=w.review_work_item_id WHERE w.id=$1",
				[workItemId],
			);
			expect(work.rows).toEqual([
				{
					risk_level: risk,
					disposition: risk === "high" || ownerOnly ? "accepted" : "completed",
					handed_in: !ownerOnly,
					check_disposition: risk === "high" ? "accepted" : null,
				},
			]);
		},
	);
});
