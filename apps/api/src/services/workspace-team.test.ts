import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import type { WorkspaceTeamInput } from "@tedix/api-contract/schemas/workspace-team";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { expect, it } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import { workspaceTeam } from "./workspace-team";

type Request = WorkspaceTeamInput["request"];

it("acts within the sender's own role, organization and private workspace", async () => {
	const { db, engine, url } = await migratedCoreFixture();
	const org = "11111111-1111-4111-8111-111111111111";
	const otherOrg = "22222222-2222-4222-8222-222222222222";
	const member = (n: number) => `33333333-3333-4333-8333-33333333333${n}`;
	await seedCoreOrganizations(db, org, otherOrg);
	const runtimeCalls: string[] = [];
	const tediScheduleWrites: unknown[] = [];
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		TEDIX_FLEET_AUTHORITY_MODE: "co-located",
		ENVIRONMENT: "development",
		SECRETS_MASTER_KEY: "test-admin-token",
		WORKSPACE_RUNTIME: { listPersonChatWorkspaces: async () => [] },
		TEDI_SERVICE: {
			fetch: async (url: string, init: RequestInit) => {
				const path = new URL(url).pathname;
				if (path === "/__admin/schedules" && init.method === "GET")
					return Response.json({ ok: true, schedules: [] });
				const body = JSON.parse(String(init.body));
				tediScheduleWrites.push([path, body]);
				if (body.ownsTedi === false)
					return Response.json({ removed: false }, { status: 404 });
				if (path === "/__admin/schedules/cancel")
					return Response.json({ removed: true });
				return Response.json({
					ok: true,
					job: {
						id: "weekly",
						kind: "cron",
						expiresAt: "2027-02-28T12:00:00Z",
						stopNotice: "Stops on 28 February",
					},
				});
			},
		},
		SKILL_RUNTIME: {
			fetch: async (url: string, init: RequestInit) => {
				const { runId } = JSON.parse(String(init.body));
				runtimeCalls.push(`${new URL(url).pathname} ${runId}`);
				return Response.json({ runId, status: "canceled" });
			},
		},
	} as unknown as CloudflareEnv;
	await engine.exec(`
		INSERT INTO organization_members (id, organization_id, user_id, email, role, status)
		VALUES ('${member(1)}', '${org}', 'canonical-admin', 'admin@example.test', 'admin', 'active'),
			('${member(2)}', '${org}', 'canonical-robin', 'robin@example.test', 'member', 'active'),
			('${member(3)}', '${org}', 'canonical-owner', 'owner@example.test', 'owner', 'active'),
			('${member(4)}', '${org}', 'canonical-gone', 'gone@example.test', 'admin', 'deactivated'),
			('${member(5)}', '${otherOrg}', 'canonical-other', 'other@example.test', 'member', 'active');
		${signInIdentities({ "canonical-admin": "admin", "canonical-robin": "robin", "canonical-owner": "owner", "canonical-gone": "gone", "canonical-other": "other" })}
		INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id, created_at, updated_at)
		VALUES ('ws-admin', '${org}', 'Mine', 'private', 'admin', 'user', 'admin', '2026-11-01', '2026-11-01'),
			('ws-robin', '${org}', 'Robin', 'private', 'robin', 'user', 'robin', '2026-11-01', '2026-11-01'),
			('ws-gone', '${org}', 'Gone', 'private', 'gone', 'user', 'gone', '2026-11-01', '2026-11-01'),
			('ws-shared', '${org}', 'Team', 'org', 'admin', 'user', 'admin', '2026-11-01', '2026-11-01');
	`);
	const tedi = "44444444-4444-4444-8444-444444444441";
	const otherTedi = "44444444-4444-4444-8444-444444444442";
	const thread = "55555555-5555-4555-8555-555555555551";
	await engine.exec(`
		INSERT INTO tedis (id, organization_id, name, slug, status)
		VALUES ('${tedi}', '${org}', 'Support', 'support', 'active'),
			('${otherTedi}', '${otherOrg}', 'Other', 'other', 'active');
		INSERT INTO tedi_email_threads (id, organization_id, tedi_id, subject_norm, last_message_at, unread_count, sender_trust)
		VALUES ('${thread}', '${org}', '${tedi}', 'invoice', '2026-11-02', 1, 'untrusted');
		INSERT INTO tedi_email_messages (id, thread_id, organization_id, tedi_id, direction, from_addr, from_json, to_json, subject, text_body, status)
		VALUES ('55555555-5555-4555-8555-555555555552', '${thread}', '${org}', '${tedi}', 'inbound', 'sam@example.test',
			'{"email":"sam@example.test"}', '[{"email":"support@tedix.tech"}]', 'Invoice', 'Please pay invoice 7.', 'received');
	`);
	// Reading a tedi needs the published models.
	await engine.query(
		"INSERT INTO policy_packs(id,name,slug,scope,target,status,version,published_at,published_by,definition) VALUES ('registry','Registry','model-catalog','system','shared','active',1,'2026-01-01T00:00:00Z','operator',$1)",
		[
			JSON.stringify({
				modelCatalog: modelCatalogConfig([
					modelCatalogEntry("cloudflare/auto"),
				]),
			}),
		],
	);
	const skill = "66666666-6666-4666-8666-666666666661";
	await engine.query(
		`INSERT INTO skill_entries (id, organization_id, tedi_id, title, slug, content, files, lifecycle_state, visibility)
		VALUES ($1, $2, $3, 'Nightly ingest', 'nightly-ingest', $4, $5, 'active', 'org')`,
		[
			skill,
			org,
			tedi,
			"---\nname: nightly-ingest\ndescription: Ingest every night.\n---\n# Nightly ingest",
			JSON.stringify({
				"scripts/workflow.ts":
					"export default { async run(event, step) { return { ok: true }; } };",
			}),
		],
	);
	await engine.exec(`
		INSERT INTO skill_entries (id, organization_id, tedi_id, title, slug, content)
		VALUES ('other-skill', '${otherOrg}', '${otherTedi}', 'Other', 'other', '# Other');
		INSERT INTO skill_runs (id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status, skill_revision)
		VALUES ('run-1', '${org}', '${skill}', '${tedi}', 'run-1', 'development', 'running', 1),
			('run-other', '${otherOrg}', 'other-skill', '${otherTedi}', 'run-other', 'development', 'running', 1);
	`);
	const ask = (userId: string, workspaceId: string, request: Request) =>
		withCoreStore(env, () =>
			workspaceTeam(env, {
				organizationId: org,
				workspaceId,
				userId,
				turnId: "turn-1",
				request,
			}),
		);
	const setRole = (
		memberId: string,
		memberEmail: string,
		role: "owner" | "admin" | "member" | "viewer",
	): Request => ({
		kind: "access",
		input: { action: "changeMemberRole", memberId, memberEmail, role },
	});
	const roles = async () =>
		Object.fromEntries(
			(
				await engine.query<{ email: string; role: string }>(
					"SELECT email, role FROM organization_members",
				)
			).rows.map((row) => [row.email.split("@")[0], row.role]),
		);
	const before = await roles();
	const members: Request = { kind: "read", input: { what: "members" } };
	const createdGoal = await ask("admin", "ws-admin", {
		kind: "change",
		input: { action: "createGoal", title: "Quarterly support goal" },
	});
	expect(createdGoal).toMatchObject({
		status: "ok",
		result: {
			accountableOwnerType: "user",
			accountableOwnerId: "canonical-admin",
		},
	});
	const { id: goalId } = (createdGoal as { result: { id: string } }).result;
	const reassignGoal: Request = {
		kind: "change",
		input: {
			action: "updateGoal",
			goalId,
			accountableOwnerType: "user",
			accountableOwnerId: "canonical-robin",
		},
	};
	await expect(ask("robin", "ws-robin", reassignGoal)).resolves.toMatchObject({
		status: "refused",
	});
	await expect(ask("admin", "ws-shared", reassignGoal)).resolves.toMatchObject({
		status: "refused",
	});
	const newOwner = {
		accountableOwnerType: "user",
		accountableOwnerId: "canonical-robin",
	};
	await expect(ask("admin", "ws-admin", reassignGoal)).resolves.toMatchObject({
		status: "ok",
		result: newOwner,
	});
	await expect(
		ask("admin", "ws-admin", { kind: "read", input: { what: "goals" } }),
	).resolves.toMatchObject({ status: "ok", result: { goals: [newOwner] } });
	const renew: Request = {
		kind: "change",
		input: { action: "renewTediSchedule", tediId: tedi, id: "weekly" },
	};
	await expect(ask("robin", "ws-robin", renew)).resolves.toMatchObject({
		status: "refused",
	});
	expect(tediScheduleWrites).toEqual([]);
	await expect(ask("admin", "ws-admin", renew)).resolves.toMatchObject({
		status: "ok",
		result: { schedule: { id: "weekly", stopNotice: "Stops on 28 February" } },
	});
	expect(tediScheduleWrites).toEqual([
		[
			"/__admin/schedules/update",
			{ id: "weekly", keepGoing: true, scheduledBy: "admin" },
		],
	]);

	const changeSchedule = (
		input: Extract<Request, { kind: "change" }>["input"],
	) => ask("admin", "ws-admin", { kind: "change", input });
	const target = { tediId: tedi, id: "weekly" };
	const pause: Request = {
		kind: "change",
		input: { action: "controlTediSchedule", operation: "pause", ...target },
	};
	await expect(ask("admin", "ws-shared", pause)).resolves.toMatchObject({
		status: "refused",
	});
	expect(tediScheduleWrites).toHaveLength(1);
	await expect(ask("robin", "ws-robin", pause)).resolves.toMatchObject({
		status: "refused",
	});
	expect(tediScheduleWrites.at(-1)).toEqual([
		"/__admin/schedules/control",
		{ id: "weekly", action: "pause", userId: "robin", ownsTedi: false },
	]);
	for (const operation of ["pause", "resume", "run_now"] as const) {
		await expect(
			changeSchedule({ action: "controlTediSchedule", operation, ...target }),
		).resolves.toEqual({ status: "ok", result: { updated: true } });
		expect(tediScheduleWrites.at(-1)).toEqual([
			"/__admin/schedules/control",
			{ id: "weekly", action: operation, userId: "admin", ownsTedi: true },
		]);
	}
	await expect(
		changeSchedule({
			action: "updateTediSchedule",
			message: "New prompt",
			...target,
		}),
	).resolves.toMatchObject({
		status: "ok",
		result: { schedule: { id: "weekly" } },
	});
	expect(tediScheduleWrites.at(-1)).toEqual([
		"/__admin/schedules/update",
		{ id: "weekly", job: { message: "New prompt" }, scheduledBy: "admin" },
	]);
	await expect(
		changeSchedule({ action: "cancelTediSchedule", ...target }),
	).resolves.toEqual({ status: "ok", result: { removed: true } });
	expect(tediScheduleWrites.at(-1)).toEqual([
		"/__admin/schedules/cancel",
		{ id: "weekly", userId: "admin", ownsTedi: true },
	]);

	// A person finds colleagues in their own organization only.
	const found = await ask("robin", "ws-robin", members);
	expect(found.status).toBe("ok");
	expect(JSON.stringify(found)).toContain("owner@example.test");
	expect(JSON.stringify(found)).not.toContain("other@example.test");

	const refusals: Array<[string, string, Request]> = [
		// A workspace other people can open, someone else's, a deactivated sender.
		["admin", "ws-shared", members],
		["admin", "ws-robin", members],
		["gone", "ws-gone", members],
		// A member manages nobody.
		["robin", "ws-robin", setRole(member(2), "robin@example.test", "admin")],
		[
			"robin",
			"ws-robin",
			{
				kind: "access",
				input: {
					action: "inviteMember",
					email: "new@example.test",
					role: "member",
				},
			},
		],
		// An admin neither makes owners nor touches one.
		["admin", "ws-admin", setRole(member(2), "robin@example.test", "owner")],
		["admin", "ws-admin", setRole(member(3), "owner@example.test", "member")],
		// The card named someone else, or the person is in another organization.
		["admin", "ws-admin", setRole(member(2), "admin@example.test", "viewer")],
		["admin", "ws-admin", setRole(member(5), "other@example.test", "viewer")],
	];
	const inbox = (tediId: string): Request => ({
		kind: "read",
		input: { what: "tediInbox", tediId },
	});
	const addEmail = (tediId: string, tediName: string): Request => ({
		kind: "access",
		input: {
			action: "addTediEmail",
			tediId,
			tediName,
			address: "support@tedix.tech",
		},
	});
	refusals.push(
		// A shared workspace, and a tedi of another organization.
		["admin", "ws-shared", inbox(tedi)],
		["admin", "ws-admin", inbox(otherTedi)],
		["admin", "ws-admin", addEmail(otherTedi, "Other")],
		// The card named another tedi; a member manages no mailbox.
		["admin", "ws-admin", addEmail(tedi, "Finance")],
		["robin", "ws-robin", addEmail(tedi, "Support")],
	);
	const stopRun = (runId: string): Request => ({
		kind: "change",
		input: { action: "cancelSkillRun", runId, reason: "Not needed today" },
	});
	const setSchedule = (skillTitle = "Nightly ingest"): Request => ({
		kind: "access",
		input: {
			action: "setSkillSchedule",
			skillId: skill,
			skillTitle,
			cron: "0 2 * * *",
		},
	});
	const removeSchedule: Request = {
		kind: "access",
		input: {
			action: "removeSkillSchedule",
			skillId: skill,
			skillTitle: "Nightly ingest",
		},
	};
	const schedules = async () =>
		(await engine.query("SELECT skill_id, cron, enabled FROM skill_schedules"))
			.rows;
	refusals.push(
		["robin", "ws-robin", stopRun("run-1")],
		["admin", "ws-shared", stopRun("run-1")],
		["admin", "ws-admin", stopRun("run-other")],
		["robin", "ws-robin", setSchedule()],
		["robin", "ws-robin", removeSchedule],
		// The card named another skill.
		["admin", "ws-admin", setSchedule("Weekly report")],
		[
			"admin",
			"ws-admin",
			{
				kind: "change",
				input: {
					action: "archiveSkill",
					skillId: skill,
					skillTitle: "Weekly report",
				},
			},
		],
	);
	for (const [userId, workspaceId, request] of refusals)
		expect(
			await ask(userId, workspaceId, request),
			`${userId} ${workspaceId} ${JSON.stringify(request)}`,
		).toMatchObject({ status: "refused" });
	expect(await roles()).toEqual(before);
	expect(runtimeCalls).toEqual([]);
	expect(await schedules()).toEqual([]);

	expect(
		await ask(
			"admin",
			"ws-admin",
			setRole(member(2), "robin@example.test", "viewer"),
		),
	).toMatchObject({ status: "ok", result: { role: "viewer" } });
	expect(await roles()).toEqual({ ...before, robin: "viewer" });
	const audit = await engine.query<{ actor_id: string }>(
		"SELECT actor_id FROM audit_delivery_outbox WHERE action = 'member.role_changed'",
	);
	expect(audit.rows).toEqual([{ actor_id: "admin" }]);

	// The sender manages a mailbox by its address, and reading marks nothing read.
	expect(
		await ask("admin", "ws-admin", addEmail(tedi, "Support")),
	).toMatchObject({ status: "ok", result: { status: "active" } });
	expect(
		await ask("admin", "ws-admin", {
			kind: "access",
			input: {
				action: "setTediEmailStatus",
				tediId: tedi,
				tediName: "Support",
				address: "support@tedix.tech",
				status: "paused",
			},
		}),
	).toMatchObject({ status: "ok", result: { status: "paused" } });
	const read = await ask("admin", "ws-admin", {
		kind: "read",
		input: { what: "tediEmailThread", tediId: tedi, threadId: thread },
	});
	expect(read.status).toBe("ok");
	expect(JSON.stringify(read)).toContain("Please pay invoice 7.");
	expect(await ask("admin", "ws-admin", inbox(tedi))).toMatchObject({
		status: "ok",
		result: { threads: [{ id: thread, unread: 1 }] },
	});

	// Stopping reaches the one run that was named.
	expect(await ask("admin", "ws-admin", stopRun("run-1"))).toMatchObject({
		status: "ok",
		result: { runId: "run-1", stopping: false },
	});
	expect(runtimeCalls).toEqual(["/cancel run-1"]);

	// A schedule is stored, someone without the role cannot remove it, an admin can.
	expect(await ask("admin", "ws-admin", setSchedule())).toMatchObject({
		status: "ok",
	});
	const stored = [{ skill_id: skill, cron: "0 2 * * *", enabled: true }];
	expect(await schedules()).toEqual(stored);
	expect(await ask("robin", "ws-robin", removeSchedule)).toMatchObject({
		status: "refused",
	});
	expect(await schedules()).toEqual(stored);
	expect(await ask("admin", "ws-admin", removeSchedule)).toMatchObject({
		status: "ok",
		result: { removed: true },
	});
	expect(await schedules()).toEqual([]);

	const removal: Request = {
		kind: "read",
		input: { what: "memberRemoval", memberId: member(2) },
	};
	expect(await ask("robin", "ws-robin", removal)).toMatchObject({
		status: "refused",
	});
	const preview = await ask("admin", "ws-admin", removal);
	expect(preview).toMatchObject({
		status: "ok",
		result: { counts: { privateWorkspaces: 1 } },
	});
	if (preview.status !== "ok") throw new Error("The inventory was refused");
	const { reviewedInventory } = preview.result as { reviewedInventory: string };
	const remove = (newOwnerEmail: string): Request => ({
		kind: "access",
		input: {
			action: "removeMember",
			memberId: member(2),
			memberEmail: "robin@example.test",
			transfer: {
				newOwnerMemberId: member(3),
				newOwnerEmail,
				reviewedInventory,
			},
		},
	});
	expect(
		await ask("admin", "ws-admin", remove("admin@example.test")),
	).toMatchObject({ status: "refused" });
	expect(
		await ask("admin", "ws-admin", remove("owner@example.test")),
	).toMatchObject({
		status: "ok",
		result: { success: true },
	});
	const removals = await ask("admin", "ws-admin", {
		kind: "read",
		input: { what: "memberRemovals" },
	});
	if (removals.status !== "ok") throw new Error("Removal records were refused");
	const { data } = removals.result as { data: { id: string }[] };
	const removalId = data[0]!.id;
	const recordCheck: Request = {
		kind: "change",
		input: {
			action: "recordRemovalCheck",
			removalId,
			result: {
				check: "departedAccess",
				status: "passed",
				source:
					"Local workspace chat returned a refusal for Robin after removal.",
			},
		},
	};
	expect(await ask("robin", "ws-robin", recordCheck)).toMatchObject({
		status: "refused",
	});
	expect(await ask("admin", "ws-admin", recordCheck)).toMatchObject({
		status: "ok",
	});
	expect(
		await ask("admin", "ws-admin", {
			kind: "read",
			input: { what: "memberHandover", removalId },
		}),
	).toMatchObject({
		status: "ok",
		result: {
			checks: [
				{
					check: "departedAccess",
					status: "passed",
					source: expect.stringContaining("Local workspace chat"),
				},
			],
		},
	});
	const { rows } = await engine.query(
		"SELECT owner_user_id, visibility FROM os_workspaces WHERE id = 'ws-robin'",
	);
	expect(rows).toEqual([{ owner_user_id: "owner", visibility: "private" }]);
}, 60_000);
