import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { createRouterClient } from "@orpc/server";
import { cancelWorkInteraction } from "@tedix/db/queries/work-items/interaction-transitions";
import { expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../../test/core-postgres";
import type { BaseContext } from "../orpc";
import { attentionContractRouter } from "./attention";

it("proves only designated owner cards through the active Check and admission fences", async () => {
	const core = await migratedCoreFixture();
	try {
		const org = crypto.randomUUID();
		const original = crypto.randomUUID();
		const check = crypto.randomUUID();
		const attempt = crypto.randomUUID();
		const deck = crypto.randomUUID();
		const present = crypto.randomUUID();
		const hidden = crypto.randomUUID();
		const otherPersonsCard = crypto.randomUUID();
		const now = new Date().toISOString();
		const expires = new Date(Date.now() + 60_000).toISOString();
		const credentialExpires = new Date(Date.now() + 600_000).toISOString();
		await core.engine.exec(`
			INSERT INTO organizations (id,name,slug) VALUES ('${org}','Test','test');
			INSERT INTO organization_members (id,organization_id,user_id,email,role)
				VALUES ('owner','${org}','owner','owner@example.test','owner'),
					('other','${org}','other','other@example.test','admin');
		${signInIdentities({ owner: "owner-sub", other: "other-sub" })}
			INSERT INTO external_agent_principals (id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
				VALUES ('checker','${org}','checker','Checker','aih_m2m','fixture','platform','fixture');
			INSERT INTO external_agent_sessions (id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at)
				VALUES ('session','${org}','checker','codex:check','codex','1','fixture','fixture','1','explicit','${now}','${now}'),
					('another-session','${org}','checker','codex:other','codex','1','fixture','fixture','1','explicit','${now}','${now}');
			INSERT INTO external_agent_mcp_credentials (id,organization_id,principal_id,session_id,client_record_id,mcp_server_id,mcp_server_url,issued_at,expires_at)
				VALUES ('credential-1','${org}','checker','session','client-session','server','https://mcp.example.test','${now}','${credentialExpires}'),
					('credential-2','${org}','checker','another-session','client-another-session','server','https://mcp.example.test','${now}','${credentialExpires}');
			INSERT INTO work_items (id,org_id,title,disposition,accountable_owner_type,accountable_owner_id,review_work_item_id,review_of_work_item_id,admission_spec_revision,metadata,created_at)
				VALUES ('${original}','${org}','Original','accepted','user','owner','${check}',NULL,'original-spec','{}','${now}'),
					('${check}','${org}','Check','accepted','user','owner',NULL,'${original}','fixture','{"reviewStep":"check"}','${now}');
			INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at)
				VALUES ('admission','${org}','${check}',1,'fixture','external_agent','checker','session','codex:check','admitted','${now}','${expires}','${now}');
			INSERT INTO work_attempts (id,admission_id,org_id,work_item_id,executor_type,executor_id,executor_session_id,external_session_key,attempt_number,started_at,heartbeat_at,expires_at)
				VALUES ('${attempt}','admission','${org}','${check}','external_agent','checker','session','codex:check',1,'${now}','${now}','${expires}');
			INSERT INTO os_workspaces (id,organization_id,name,created_by_kind,created_by_id,visibility,owner_user_id)
				VALUES ('workspace','${org}','Private','user','owner','private','owner-sub');
			INSERT INTO os_gadgets (id,organization_id,workspace_id,name,created_by_kind,created_by_id,has_work_navigation,current_revision_id)
				VALUES ('${deck}','${org}','workspace','Decisions','user','owner',true,'deck-revision');
			INSERT INTO os_gadget_revisions (id,organization_id,gadget_id,revision,manifest,created_by_kind,created_by_id)
				VALUES ('deck-revision','${org}','${deck}',1,'{"entry":"tedix:app/decision-deck","navigation":{"work":"deck"},"config":{"version":1}}','user','owner');
		`);
		const insert = (id: string, target: string, metadata: string) =>
			core.engine.query(
				`INSERT INTO work_interactions (id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
				VALUES ($1,$2,'${original}','question','Choose the topic','Private draft','system','tedix','user',$3,$4,$5)`,
				[id, org, target, now, metadata],
			);
		await insert(present, "owner", "{}");
		await insert(
			hidden,
			"owner",
			'{"followThrough":{"snoozedUntil":"2099-01-01T00:00:00.000Z"}}',
		);
		await insert(otherPersonsCard, "other", "{}");
		const base = {
			db: core.db,
			env: { ENVIRONMENT: "test" } as CloudflareEnv,
			headers: new Headers(),
			organizationId: org,
			url: new URL("https://api.example.test/rpc"),
		};
		const client = (identity: Partial<BaseContext>) =>
			createRouterClient(attentionContractRouter, {
				context: { ...base, ...identity },
			});
		const human = (id: string) =>
			client({
				authType: "user",
				userId: id,
				userRole: id === "owner" ? "owner" : "admin",
				user: {
					sub: `${id}-sub`,
					roles: [],
					permissions: [],
				} as BaseContext["user"],
			});
		const machine = (session: string, scopes = ["mcp:messaging.read"]) =>
			client({
				authType: "apikey",
				apiKey: { id: "checker-key", scopes } as BaseContext["apiKey"],
				externalAgentPrincipalId: "checker",
				externalAgentSessionId: session,
				externalAgentClientRecordId: `client-${session}`,
			});
		const input = { checkWorkItemId: check, attemptId: attempt };
		const designation = {
			...input,
			grant: { gadgetId: deck, cardIds: [present, hidden] },
		};
		const owner = human("owner");
		const checker = machine("session");
		await expect(checker.verifyOwnerDecisionCards(input)).rejects.toMatchObject(
			{ code: "FORBIDDEN" },
		);
		await expect(
			human("other").setOwnerDecisionCheckGrant(designation),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			machine("session", ["mcp:messaging.write"]).setOwnerDecisionCheckGrant(
				designation,
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			owner.setOwnerDecisionCheckGrant({
				...input,
				grant: { gadgetId: deck, cardIds: [otherPersonsCard] },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(await owner.setOwnerDecisionCheckGrant(designation)).toEqual({
			granted: true,
		});
		await expect(
			machine("another-session").verifyOwnerDecisionCards(input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			machine("session", []).verifyOwnerDecisionCards(input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await core.engine.exec("SET default_transaction_read_only = on");
		expect(await checker.verifyOwnerDecisionCards(input)).toEqual({
			gadgetId: deck,
			observedAt: expect.any(String),
			cards: [
				{
					id: present,
					state: "open",
					version: 1,
					inOpenInbox: true,
					inDecisions: true,
				},
				{
					id: hidden,
					state: "open",
					version: 1,
					inOpenInbox: false,
					inDecisions: false,
				},
			],
		});
		await core.engine.exec("SET default_transaction_read_only = off");
		await cancelWorkInteraction(base.db, {
			orgId: org,
			interactionId: present,
			expectedVersion: 1,
			actor: { type: "user", id: "owner" },
			now,
		});
		expect((await checker.verifyOwnerDecisionCards(input)).cards[0]).toEqual({
			id: present,
			state: "cancelled",
			version: 2,
			inOpenInbox: false,
			inDecisions: false,
		});
		expect(
			await owner.setOwnerDecisionCheckGrant({ ...input, grant: null }),
		).toEqual({ granted: false });
		await expect(checker.verifyOwnerDecisionCards(input)).rejects.toMatchObject(
			{ code: "FORBIDDEN" },
		);
		await owner.setOwnerDecisionCheckGrant(designation);
		vi.setSystemTime(new Date(expires));
		await expect(checker.verifyOwnerDecisionCards(input)).rejects.toMatchObject(
			{ code: "FORBIDDEN" },
		);
	} finally {
		vi.useRealTimers();
	}
});
