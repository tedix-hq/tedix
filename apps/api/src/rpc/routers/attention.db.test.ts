import { createRouterClient } from "@orpc/server";
import * as coreStore from "@tedix/db/core-store/client";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { attentionContractRouter } from "./attention";
import {
	storeOutputRevisionBody,
	type OutputBodyBucket,
} from "../../services/os-output-revision-body-store";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import {
	createWorkspaceTestCore,
	workspaceTestRequest,
} from "../../../test/workspace-test-core";

it("bounds the full forwarded Deck read independently of inbox row count", async () => {
	const orgId = "00000000-0000-4000-8000-000000000001";
	const workspaceId = "00000000-0000-4000-8000-000000000002";
	const gadgetId = "00000000-0000-4000-8000-000000000003";
	const revisionId = "00000000-0000-4000-8000-000000000004";
	const {
		db,
		engine,
		queries: statements,
		url,
	} = await createWorkspaceTestCore();
	// Reuse the traced Postgres client when entering the request's real core scope.
	const open = vi.spyOn(coreStore, "createCoreStore").mockResolvedValue({
		db,
		close: async () => {},
	});
	onTestFinished(() => open.mockRestore());
	await engine.query(
		"INSERT INTO organizations(id,name,slug) VALUES ($1,'Example','deck-example')",
		[orgId],
	);
	await engine.exec(
		"INSERT INTO principal_identities(id,principal_type,principal_id,provider,issuer,subject) VALUES ('reader-identity','user','reader','descope','https://auth.tedix.dev/P2fictional','reader')",
	);
	// Seen within the hour, so the hourly activity write is not due and cannot
	// hide one extra read in the counts below.
	await engine.query(
		"INSERT INTO organization_members(id,organization_id,user_id,email,role,status,kind,last_active_at) VALUES ('member',$1,'reader','reader@example.test','owner','active','human',$2)",
		[orgId, new Date().toISOString()],
	);
	await engine.query(
		"INSERT INTO os_workspaces(id,organization_id,name,created_by_kind,created_by_id) VALUES ($1,$2,'Work','user','reader')",
		[workspaceId, orgId],
	);
	await engine.query(
		"INSERT INTO os_gadgets(id,organization_id,workspace_id,name,has_work_navigation,current_revision_id,created_by_kind,created_by_id) VALUES ($1,$2,$3,'Decisions',true,$4,'user','reader')",
		[gadgetId, orgId, workspaceId, revisionId],
	);
	await engine.query(
		"INSERT INTO os_gadget_revisions(id,organization_id,gadget_id,revision,manifest,created_by_kind,created_by_id) VALUES ($1,$2,$3,1,$4,'user','reader')",
		[
			revisionId,
			orgId,
			gadgetId,
			JSON.stringify({
				version: 1,
				entry: "tedix:app/decision-deck",
				navigation: { work: "deck" },
				config: {
					version: 1,
					factorySources: [
						{
							label: "Inbox",
							workspaceId,
							cardSheetPrefix: "Cards",
							maxRuns: 3,
							doIt: "approve",
							columns: {
								type: "Type",
								source: "Source",
								why: "Why",
								useful: "Useful",
								reason: "Reason",
								done: "Done",
							},
						},
					],
				},
			}),
		],
	);
	await engine.query(
		"INSERT INTO projects(id,org_id,name,key,created_at) VALUES ('00000000-0000-4000-8000-000000000005',$1,'Reviews','REV','2026-01-01')",
		[orgId],
	);
	const sourceWorkId = "00000000-0000-4000-8000-000000000006";
	await engine.query(
		"INSERT INTO work_items(id,org_id,title,disposition,version,admission_spec_revision,created_at) VALUES ($1,$2,'Source','accepted',1,'revision','2025-01-01')",
		[sourceWorkId, orgId],
	);
	await engine.query(
		"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,author_id,body,created_at) VALUES ('new-facts',$1,$2,'user','reader','New facts to review','2026-02-01')",
		[orgId, sourceWorkId],
	);
	const store = workspaceOutputFixture(db);
	const objects = new Map<string, ArrayBuffer>();
	const r2Bucket: OutputBodyBucket = {
		async get(key) {
			const value = objects.get(key);
			return value
				? {
						async arrayBuffer() {
							return value;
						},
					}
				: null;
		},
		async put(key, value) {
			objects.set(key, value);
		},
	};
	const factoryIds = Array.from({ length: 3 }, () => crypto.randomUUID());
	for (const id of factoryIds) {
		const revision = crypto.randomUUID();
		const body = await storeOutputRevisionBody(
			r2Bucket,
			orgId,
			JSON.stringify(
				canonicalizeOutputContent({
					kind: "sheet",
					columns: ["Type", "Source", "Why", "Useful", "Reason", "Done"],
					rows: [
						["opportunity", "A conversation", "Worth reviewing", "", "", ""],
					],
				}),
			),
		);
		store.objectSql
			.prepare(
				"INSERT INTO os_outputs(id,organization_id,workspace_id,kind,title,current_revision_id,created_by_kind,created_by_id,created_at,updated_at) VALUES (?,?,?,'sheet',?,?, 'user','reader','2026-01-01','2026-01-01')",
			)
			.run(id, orgId, workspaceId, `Cards ${id}`, revision);
		store.objectSql
			.prepare(
				"INSERT INTO os_output_revisions(id,organization_id,output_id,revision,content,body_r2_key,content_sha256,content_bytes,access_envelope,created_by_kind,created_by_id,created_at) VALUES (?,?,?,1,'',?,?,?,?,'user','reader','2026-01-01')",
			)
			.run(
				revision,
				orgId,
				id,
				body.bodyR2Key,
				body.contentSha256,
				body.contentBytes,
				'{"version":1,"sources":[]}',
			);
		await store.runtime.refreshOutputProjection(
			{ organizationId: orgId, workspaceId },
			id,
		);
	}
	const outputQuery = vi.spyOn(store.runtime, "outputQuery");
	const refresh = vi.spyOn(store.runtime, "refreshOutputProjection");
	const insert = (subject: string, createdAt: string) =>
		engine.query(
			`INSERT INTO work_interactions(id,org_id,project_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,status,created_at,metadata) VALUES ($1,$2,'00000000-0000-4000-8000-000000000005','question',$3,'Choose a topic','user','reader','user','reader','open',$4,'{"decisionSources":[{"kind":"work","id":"00000000-0000-4000-8000-000000000006","version":1,"commentCount":0}]}')`,
			[crypto.randomUUID(), orgId, subject, createdAt],
		);
	const read = async () => {
		const token = `e30.${btoa(JSON.stringify({ iss: "https://auth.tedix.dev/P2fictional", sub: "reader", email: "reader@example.test", exp: 4_000_000_000 }))}.signature`;
		return createRouterClient(attentionContractRouter, {
			interceptors: [workspaceTestRequest],
			context: {
				db,
				env: {
					CORE_STORE: "postgres",
					CORE_DATABASE_URL: url,
					R2_BUCKET: r2Bucket,
					ENVIRONMENT: "production",
					DESCOPE_PROJECT_ID: "P2fictional",
					AGENT_REVIEW_PROJECT_ID: "00000000-0000-4000-8000-000000000005",
				},
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Caller-Type": "mcp-edge-user",
					"X-Forwarded-Authorization": `Bearer ${token}`,
					"X-Tedix-Org-Id": orgId,
				}),
				serviceBindingPrincipal: "mcp-edge",
				url: new URL("https://api/rpc/attention/listDeckCards"),
			} as BaseContext,
		}).listDeckCards({ limit: 100, presentation: "stored" });
	};
	await insert("Choose topic 0", "2026-01-01T00:00:00.000Z");
	statements.length = 0;
	const first = await read();
	expect(first.complete).toBe(true);
	expect(first.cards).toHaveLength(4);
	const singleReadCount = statements.length;
	// A duplicate lookup on every request would pass the scaling check below.
	expect(singleReadCount).toBeLessThanOrEqual(25);
	for (let i = 1; i < 60; i++)
		await insert(
			`Choose topic ${i}`,
			new Date(Date.parse("2026-01-01T00:00:00.000Z") + i).toISOString(),
		);
	statements.length = 0;
	const many = await read();
	expect(many.complete).toBe(true);
	expect(many.cards).toHaveLength(63);
	expect(statements.length).toBeLessThanOrEqual(singleReadCount);
	expect(
		many.cards
			.filter((card) => card.factory)
			.map((card) => card.factory?.outputId)
			.sort(),
	).toEqual(factoryIds.sort());
	// The Deck read passes on the lead policy it loaded; the owner must still see
	// questions routed to that lead, for one more read of the lead's status.
	const lead = "00000000-0000-4000-8000-000000000007";
	await engine.query(
		"UPDATE organizations SET metadata=$2::jsonb WHERE id=$1",
		[
			orgId,
			JSON.stringify({
				delegatedApprovals: { enabled: false, leadAgents: { reader: lead } },
			}),
		],
	);
	await engine.query(
		"INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES ($1,$2,'lead','Lead','api_key','lead-key','user','reader')",
		[lead, orgId],
	);
	const routedId = crypto.randomUUID();
	await engine.query(
		`INSERT INTO work_interactions(id,org_id,project_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,status,created_at,metadata) VALUES ($1,$2,'00000000-0000-4000-8000-000000000005','question','Choose a venue','Choose a venue','user','reader','external_agent',$3,'open','2026-01-02T00:00:00.000Z','{"leadQuestionOwner":"reader","riskLevel":"critical"}')`,
		[routedId, orgId, lead],
	);
	statements.length = 0;
	const routed = await read();
	expect(routed.cards.map((card) => card.id)).toContain(routedId);
	expect(statements.length).toBeLessThanOrEqual(singleReadCount + 1);
	expect(refresh).not.toHaveBeenCalled();
	expect(outputQuery).not.toHaveBeenCalled();
	await engine.exec("UPDATE workspace_output_index SET access_envelope=NULL");
	await expect(read()).rejects.toMatchObject({ code: "FORBIDDEN" });
	await engine.exec(
		`UPDATE workspace_output_index SET access_envelope='{"version":1,"sources":[]}'`,
	);
	await engine.exec("UPDATE organization_members SET status='deactivated'");
	await expect(read()).rejects.toMatchObject({ code: "FORBIDDEN" });
});
