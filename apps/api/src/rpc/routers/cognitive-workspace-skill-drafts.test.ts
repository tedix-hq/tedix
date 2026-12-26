import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import {
	createWorkspaceTestCore,
	workspaceTestRequest,
} from "../../../test/workspace-test-core";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { skillsRunWorkflow } from "./cognitive-skill-runs/run-start";

const runtime = vi.hoisted(() => vi.fn());
vi.mock("../../services/skill-runtime-client", () => ({
	callSkillRuntime: runtime,
}));
import type { BaseContext } from "../orpc";
import {
	skillsGetWorkspaceDraftGrant,
	skillsProposeWorkspaceRevision,
	skillsSetWorkspaceDraftGrant,
	skillsGetWorkspaceDraftProposal,
	skillsListWorkspaceDraftProposals,
	skillsWithdrawWorkspaceDraftProposal,
} from "./cognitive-workspace-skill-drafts";

const WS = "11111111-1111-4111-8111-111111111111";
const OTHER_WS = "22222222-2222-4222-8222-222222222222";
const RESOURCE = "33333333-3333-4333-8333-333333333333";
const OTHER_RESOURCE = "44444444-4444-4444-8444-444444444444";
const TARGET = { workspaceId: WS, resourceId: RESOURCE };
const OTHER_TARGET = { workspaceId: OTHER_WS, resourceId: OTHER_RESOURCE };
const INPUT = {
	...TARGET,
	requestId: "55555555-5555-4555-8555-555555555555",
	expectedSourceRevision: 4,
	content: "# Research\n\nBetter draft instructions.",
	reason: "Clarify the research review steps.",
};
const EXPIRED = "2000-01-01T00:00:00.000Z";
const grantInput = () => ({
	...TARGET,
	memberId: "m-agent",
	enabled: true,
	expiresAt: new Date(Date.now() + 86400_000).toISOString(),
});

async function fixture() {
	const { db, engine, url } = await createWorkspaceTestCore(
		"org-fixture",
		"another-org",
	);
	await engine.exec(`
		INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('research-tedi','org-fixture','Research helper','research-helper','active');
		INSERT INTO organization_members (id,organization_id,descope_user_id,email,role,kind,status) VALUES
		('m-owner','org-fixture','owner','owner@example.test','owner','human','active'),
		('m-agent','org-fixture','agent','agent@example.test','member','external_agent','active'),
		('m-other','org-fixture','other','other@example.test','member','human','active'),
		('m-agent-admin','org-fixture','agent-admin','agent-admin@example.test','admin','external_agent','active'),
		('m-foreign','another-org','foreign','foreign@example.test','owner','human','active');
		INSERT INTO os_workspaces (id,organization_id,name,created_by_kind,created_by_id,created_at,updated_at) VALUES
		('${WS}','org-fixture','Research','user','owner','2026-01-01','2026-01-01'),('${OTHER_WS}','org-fixture','Other','user','owner','2026-01-01','2026-01-01');
		INSERT INTO skill_entries (id,organization_id,tedi_id,slug,title,content,files,mcp_app_bindings,lifecycle_state,revision,pace_layer) VALUES
		('source','org-fixture','research-tedi','research','Research','# Research','{"scripts/workflow.ts":"export default { async run(event, step) { return 1; } }"}','{}','active',4,'differentiation');
		INSERT INTO os_workspace_resources (id,organization_id,workspace_id,provider_id,connection_scope,resource_type,provider_resource_id,name,created_by_kind,created_by_id,created_at,updated_at) VALUES
		('${RESOURCE}','org-fixture','${WS}','tedix','tenant','skill','source','Research','user','owner','2026-01-01','2026-01-01'),
		('${OTHER_RESOURCE}','org-fixture','${OTHER_WS}','tedix','tenant','skill','source','Research elsewhere','user','owner','2026-01-01','2026-01-01');
	`);
	workspaceOutputFixture(db);
	function client(
		sub = "agent",
		role = "member",
		overrides: Partial<BaseContext> = {},
	) {
		return createRouterClient(
			{
				get: skillsGetWorkspaceDraftGrant,
				set: skillsSetWorkspaceDraftGrant,
				propose: skillsProposeWorkspaceRevision,
				read: skillsGetWorkspaceDraftProposal,
				list: skillsListWorkspaceDraftProposals,
				withdraw: skillsWithdrawWorkspaceDraftProposal,
				run: skillsRunWorkflow,
			},
			{
				interceptors: [workspaceTestRequest],
				context: {
					authType: "user",
					user: { sub, roles: [role] },
					userRole: role,
					organizationId: "org-fixture",
					db,
					env: {
						CORE_STORE: "postgres",
						CORE_DATABASE_URL: url,
						ENVIRONMENT: "test",
					},
					headers: new Headers(),
					url: new URL("https://api.example.test/rpc/skills"),
					...overrides,
				} as BaseContext,
			},
		);
	}
	const owner = client("owner", "owner");
	const agent = client();
	const grant = () => owner.set(grantInput());
	return { engine, client, owner, agent, grant };
}

describe("workspace skill draft grants", () => {
	it("saves edits for human activation without publishing or running the draft", async () => {
		const { agent, owner, grant, engine } = await fixture();
		await grant();
		const files = {
			"scripts/workflow.ts":
				"export default { async run(event, step) { return 2; } }",
		};
		const { proposal } = await agent.propose({ ...INPUT, files });
		expect(
			await owner.read({ ...TARGET, proposalId: proposal.id }),
		).toMatchObject({
			humanActivationRequired: true,
			canWithdraw: false,
			proposal: {
				status: "pending",
				baseContent: "# Research",
				content: INPUT.content,
				files,
			},
		});
		expect(
			(
				await engine.query(
					"SELECT id, revision, content, lifecycle_state FROM skill_entries",
				)
			).rows,
		).toEqual([
			{
				id: "source",
				revision: 4,
				content: "# Research",
				lifecycle_state: "active",
			},
		]);
		await expect(
			owner.run({ tediId: "research-tedi", skillId: proposal.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(runtime).not.toHaveBeenCalled();
	});

	it("replays the same receipt after an uncertain response and conflicts on changed payload", async () => {
		const { agent, owner, grant, engine } = await fixture();
		await grant();
		const first = await agent.propose(INPUT);
		await engine.exec("UPDATE skill_entries SET revision=5 WHERE id='source'");
		expect(await agent.propose(INPUT)).toEqual(first);
		await expect(
			agent.propose({
				...INPUT,
				content: "Changed under the same request key",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect((await owner.list(TARGET)).proposals).toHaveLength(1);
		expect(
			(
				await engine.query(
					"SELECT id FROM audit_delivery_outbox WHERE action='skill.workspace_draft.proposed'",
				)
			).rows,
		).toHaveLength(1);
	});

	it("rejects stale revisions, schedule changes and activation overrides without saving", async () => {
		const { agent, grant } = await fixture();
		await grant();
		await expect(
			agent.propose({ ...INPUT, expectedSourceRevision: 3 }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			agent.propose({
				...INPUT,
				content:
					'---\ncapabilities:\n  schedule:\n    cron: "0 3 * * *"\n---\n# Research',
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			agent.propose({
				...INPUT,
				files: {
					"SKILL.md":
						"---\ncapabilities:\n  schedule:\n    cron: 0 3 * * *\n---\nOverride",
				},
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const activationOverride = { ...INPUT, lifecycleState: "active" };
		await expect(agent.propose(activationOverride)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect((await agent.list(TARGET)).proposals).toEqual([]);
	});

	it("hides proposals from peers and lets only the author withdraw without deleting history", async () => {
		const { client, agent, owner, grant } = await fixture();
		await grant();
		const { proposal } = await agent.propose(INPUT);
		const ref = { ...TARGET, proposalId: proposal.id };
		const peer = client("other");
		expect((await agent.read(ref)).canWithdraw).toBe(true);
		await expect(peer.read(ref)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(owner.withdraw(ref)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect((await peer.list(TARGET)).proposals).toEqual([]);
		const withdrawn = await agent.withdraw(ref);
		expect(await agent.withdraw(ref)).toEqual(withdrawn);
		expect((await owner.list(TARGET)).proposals).toMatchObject([
			{ id: proposal.id, status: "withdrawn" },
		]);
	});

	it("keeps authors' access while requiring a current Tedix OS sign-in to review other members' drafts", async () => {
		const { client, agent, owner, grant } = await fixture();
		await grant();
		await owner.set({ ...grantInput(), memberId: "m-owner" });
		const { proposal: otherDraft } = await agent.propose(INPUT);
		const { proposal: ownDraft } = await owner.propose({
			...INPUT,
			requestId: "66666666-6666-4666-8666-666666666666",
		});

		for (const context of [
			{ ownerHostSessionId: "host-session" },
			{ identityIsRemembered: true },
		]) {
			const caller = client("owner", "owner", context);
			expect(await caller.get(TARGET)).toMatchObject({
				effective: true,
				grant: { memberId: "m-owner" },
			});
			expect(
				await caller.read({ ...TARGET, proposalId: ownDraft.id }),
			).toMatchObject({ canWithdraw: true });
			await expect(
				caller.get({ ...TARGET, memberId: "m-agent" }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				caller.read({ ...TARGET, proposalId: otherDraft.id }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			expect((await caller.list(TARGET)).proposals.map(({ id }) => id)).toEqual(
				[ownDraft.id],
			);
		}
	});

	it("denies expired or malformed grants", async () => {
		const { agent, grant, engine } = await fixture();
		await grant();
		const setExpiry = (expiresAt: string) =>
			engine.exec(
				`UPDATE os_workspace_skill_draft_grants SET expires_at='${expiresAt}'`,
			);
		await setExpiry(EXPIRED);
		expect((await agent.get(TARGET)).effective).toBe(false);
		await expect(agent.propose(INPUT)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await setExpiry("not-a-date");
		await expect(agent.propose(INPUT)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("scopes access to the granted member, workspace and linked resource", async () => {
		const { client, agent, grant } = await fixture();
		await grant();
		const peer = client("other");
		expect((await peer.get(TARGET)).grant).toBeNull();
		await expect(peer.propose(INPUT)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			agent.propose({ ...INPUT, ...OTHER_TARGET }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			agent.propose({ ...INPUT, workspaceId: OTHER_WS }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("hides the workspace and draft from an active administrator in another organization", async () => {
		const { client, agent, grant } = await fixture();
		await grant();
		const { proposal } = await agent.propose(INPUT);
		const foreign = client("foreign", "owner", {
			organizationId: "another-org",
		});
		await expect(foreign.propose(INPUT)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			foreign.read({ ...TARGET, proposalId: proposal.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("rejects inactive membership and removed resources even with a grant", async () => {
		const { agent, owner, grant, engine } = await fixture();
		await grant();
		await engine.exec(
			"UPDATE organization_members SET status='deactivated' WHERE id='m-agent'",
		);
		expect(await owner.get({ ...TARGET, memberId: "m-agent" })).toMatchObject({
			effective: false,
		});
		await expect(agent.propose(INPUT)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await engine.exec(
			"UPDATE organization_members SET status='active' WHERE id='m-agent'",
		);
		await engine.exec("UPDATE os_workspace_resources SET status='removed'");
		await expect(agent.propose(INPUT)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	it("requires actual human administrator membership to manage another member's grant", async () => {
		const { client } = await fixture();
		for (const caller of [
			client("other", "owner"),
			client("agent-admin", "admin"),
			client("owner", "owner", {
				externalAgentPrincipalId: "external-fixture",
			}),
		]) {
			await expect(caller.set(grantInput())).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(
				caller.get({ ...TARGET, memberId: "m-agent" }),
			).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		}
	});

	it("rejects foreign members and grant expiry outside the next thirty days", async () => {
		const { owner } = await fixture();
		const input = grantInput();
		await expect(
			owner.set({ ...input, memberId: "m-foreign" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		for (const expiresAt of [
			EXPIRED,
			new Date(Date.now() + 31 * 86400_000).toISOString(),
		]) {
			await expect(owner.set({ ...input, expiresAt })).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
		}
	});

	it("invalidates access when the resource is retargeted to a different skill", async () => {
		const { agent, grant, engine } = await fixture();
		await grant();
		await engine.exec(
			"INSERT INTO skill_entries (id,organization_id,tedi_id,slug,title,content,lifecycle_state,revision,pace_layer) VALUES ('replacement','org-fixture','research-tedi','replacement','Replacement','# Replacement','active',1,'differentiation')",
		);
		await engine.exec(
			`UPDATE os_workspace_resources SET provider_resource_id='replacement' WHERE id='${RESOURCE}'`,
		);
		expect(await agent.get(TARGET)).toMatchObject({
			effective: false,
			grant: { skillId: "source" },
		});
		await expect(agent.propose(INPUT)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("shows the exact grant to the owner and applies revocation on the next request", async () => {
		const { agent, owner, grant } = await fixture();
		await grant();
		expect(await owner.get({ ...TARGET, memberId: "m-agent" })).toMatchObject({
			effective: true,
			grant: { memberId: "m-agent", skillId: "source" },
		});
		await owner.set({ ...grantInput(), enabled: false });
		expect((await agent.get(TARGET)).effective).toBe(false);
		await expect(agent.propose(INPUT)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
});
