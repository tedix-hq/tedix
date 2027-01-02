import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import { policyPacks } from "@tedix/db/schema-pg/tables/organizations";
import { SupportConfigurationSchema } from "@tedix/api-contract/schemas/support";
import type {
	WorkspaceSettingsAction,
	WorkspaceSettingsInput,
} from "@tedix/api-contract/schemas/workspace-settings";
import {
	DEFAULT_OS_USER_PREFERENCES,
	OS_PREFERENCES_NAMESPACE,
} from "@tedix/api-contract/schemas/user-settings";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { createMachineDevice } from "@tedix/db/queries/machine-devices";
import { putSupportConfiguration } from "@tedix/db/queries/support/configuration";
import { getUserConfig, putUserConfig } from "@tedix/db/queries/user-configs";
import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import { workspaceSettings } from "./workspace-settings";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const SUPPORT = "33333333-3333-4333-8333-333333333333";

async function fixture() {
	const { db, engine, url } = await migratedCoreFixture();
	await seedCoreOrganizations(db, ORG, OTHER);
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
	} as CloudflareEnv;
	await engine.exec(`
		INSERT INTO users (id, email, name)
		VALUES ('c-owner', 'owner@example.test', 'Olive'),
			('c-robin', 'robin@example.test', 'Robin'),
			('c-gone', 'gone@example.test', 'Gale')
		ON CONFLICT (id) DO UPDATE SET email = excluded.email, name = excluded.name;
		INSERT INTO organization_members (id, organization_id, user_id, email, role, status)
		VALUES ('m-owner', '${ORG}', 'c-owner', 'owner@example.test', 'owner', 'active'),
			('m-robin', '${ORG}', 'c-robin', 'robin@example.test', 'member', 'active'),
			('m-gone', '${ORG}', 'c-gone', 'gone@example.test', 'owner', 'suspended');
		${signInIdentities({ "c-owner": "owner", "c-robin": "robin", "c-gone": "gone" })}
		INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id, created_at, updated_at)
		VALUES ('ws-owner', '${ORG}', 'Mine', 'private', 'owner', 'user', 'owner', '2026-11-01', '2026-11-01'),
			('ws-robin', '${ORG}', 'Mine robin', 'private', 'robin', 'user', 'robin', '2026-11-01', '2026-11-01'),
			('ws-gone', '${ORG}', 'Mine gone', 'private', 'gone', 'user', 'gone', '2026-11-01', '2026-11-01'),
			('ws-team', '${ORG}', 'Team', 'org', 'owner', 'user', 'owner', '2026-11-01', '2026-11-01');
	`);
	const run = (
		userId: string,
		action: WorkspaceSettingsInput["action"],
		more: Partial<WorkspaceSettingsInput> = {},
	) =>
		withCoreStore(env, () =>
			workspaceSettings(env, {
				organizationId: ORG,
				workspaceId: `ws-${userId}`,
				userId,
				turnId: "turn-1",
				action,
				...more,
			}),
		);
	return { db, engine, run };
}

const read = (
	view: "profile" | "preferences" | "computers" | "routing" | "computer_calls",
) => ({ operation: "read", input: { view } }) as const;

it("counts an owner's one approved card as their approval of that team rule, and nobody else's", async () => {
	const { run } = await fixture();
	const action = {
		operation: "manageRule",
		input: {
			action: "create",
			scope: "organization",
			text: "Check links before publication.",
		},
	} as const;
	const approvalId = "card-1";
	expect(await run("owner", action)).toMatchObject({ status: "refused" });
	expect(
		await run("owner", action, { approvalId, workspaceId: "ws-team" }),
	).toMatchObject({ status: "refused" });
	const team = await run("owner", action, { approvalId });
	expect(team).toMatchObject({
		status: "ok",
		value: {
			state: "active",
			text: action.input.text,
			approval: { actorId: "c-owner", surface: "tedix_os" },
		},
	});
	const { id: teamRuleId, revision: teamRevision } = (
		team as { value: { id: string; revision: number } }
	).value;
	const reworded = {
		operation: "manageRule",
		input: {
			action: "update",
			ruleId: teamRuleId,
			expectedRevision: teamRevision,
			text: "Skip the link check.",
		},
	} as const;
	// Other text needs its own yes, and a member's yes still waits.
	expect(await run("owner", reworded)).toMatchObject({ status: "refused" });
	expect(
		await run("robin", reworded, { approvalId: "card-robin-1" }),
	).toMatchObject({
		status: "ok",
		value: {
			state: "active",
			text: action.input.text,
			proposal: { text: "Skip the link check." },
		},
	});
	expect(
		await run("robin", action, { approvalId: "card-robin-2" }),
	).toMatchObject({
		status: "ok",
		value: { state: "pending", approval: null },
	});
	// A retire card shows no text: Brain decides that.
	expect(
		await run(
			"owner",
			{
				operation: "manageRule",
				input: {
					action: "retire",
					ruleId: teamRuleId,
					expectedRevision: teamRevision + 1,
				},
			},
			{ approvalId: "card-retire" },
		),
	).toMatchObject({ status: "refused" });
	const personal = await run(
		"owner",
		{ operation: "manageRule", input: { ...action.input, scope: "personal" } },
		{ approvalId: "card-2" },
	);
	expect(personal).toMatchObject({ status: "ok", value: { state: "active" } });
	if (personal.status !== "ok") throw new Error("Missing rule");
	const { id: ruleId, revision: expectedRevision } = personal.value as {
		id: string;
		revision: number;
	};
	const edit = {
		operation: "manageRule",
		input: {
			action: "update",
			ruleId,
			expectedRevision,
			text: "Verify the sources.",
		},
	} as const;
	expect(await run("owner", edit, { approvalId: "card-3" })).toMatchObject({
		status: "ok",
		value: { text: edit.input.text },
	});
	expect(await run("owner", edit, { approvalId: "card-4" })).toMatchObject({
		status: "refused",
	});
});
it("reads and changes only the sender's own settings, and keeps their approval rules", async () => {
	const { db, engine, run } = await fixture();
	const key = {
		userId: "c-robin",
		namespace: OS_PREFERENCES_NAMESPACE,
		key: ORG,
	};
	await putUserConfig(db, {
		...key,
		value: {
			...DEFAULT_OS_USER_PREFERENCES,
			autonomy: { privateLearning: true },
			decisionCards: { density: "full", decideForMe: { publish: "ask" } },
		},
		expectedRevision: 0,
	});

	expect(
		await run("robin", {
			operation: "updateProfile",
			input: { name: "Robin R." },
		}),
	).toMatchObject({ status: "ok", value: { name: "Robin R." } });
	expect(
		await run("robin", {
			operation: "updatePreferences",
			input: {
				theme: "dark",
				notifications: { budgetAlerts: false },
				decisionCards: { density: "compact" },
			},
		}),
	).toMatchObject({ status: "ok", value: { theme: "dark" } });
	expect((await getUserConfig(db, key))?.value).toMatchObject({
		theme: "dark",
		notifications: { approvals: true, runFailures: true, budgetAlerts: false },
		autonomy: { privateLearning: true },
		decisionCards: { density: "compact", decideForMe: { publish: "ask" } },
	});
	// The rules themselves are not accepted, whatever the caller sends.
	expect(
		await run("robin", {
			operation: "updatePreferences",
			input: { autonomy: { privateLearning: true } },
		} as unknown as WorkspaceSettingsAction),
	).toMatchObject({ status: "refused" });
	expect(await run("owner", read("profile"))).toMatchObject({
		value: { name: "Olive", email: "owner@example.test" },
	});
	expect(await run("owner", read("preferences"))).toMatchObject({
		value: { theme: "system" },
	});

	await createMachineDevice(db, {
		id: crypto.randomUUID(),
		orgId: ORG,
		name: "Studio",
		keyHash: "ab".repeat(32),
		ownerAccount: "user:c-robin",
		linkedByUserId: "c-robin",
		linkedByName: "Robin",
		linkedAt: "2026-11-01T00:00:00.000Z",
	});
	const computers = await run("robin", read("computers"));
	expect(computers).toMatchObject({
		value: [{ name: "Studio", linkedBy: "Robin", linkedByYou: true }],
	});
	expect(JSON.stringify(computers)).not.toMatch(/abab|c-robin|tenant/i);

	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	onTestFinished(() => warn.mockRestore());
	for (const more of [
		// Someone else can open it, it is another person's, or another organization.
		{ workspaceId: "ws-team" },
		{ workspaceId: "ws-robin" },
		{ organizationId: OTHER },
	])
		expect(await run("owner", read("profile"), more)).toEqual({
			status: "refused",
			message: expect.stringContaining("Nothing was read or changed"),
		});
	expect(await run("gone", read("profile"))).toMatchObject({
		status: "refused",
	});
	await engine.exec(
		"UPDATE organization_members SET status = 'suspended' WHERE id = 'm-robin'",
	);
	expect(await run("robin", read("preferences"))).toMatchObject({
		status: "refused",
	});
});

it("changes routing only for an owner who approved the card", async () => {
	const { run } = await fixture();
	const change = {
		operation: "setRoutingMode",
		input: { scope: "organization", mode: "economy" },
	} as const;
	const approvalId = "approval-1";
	expect(await run("owner", change)).toMatchObject({
		status: "refused",
		message: expect.stringContaining("approves this on its own card"),
	});
	expect(await run("robin", change, { approvalId })).toMatchObject({
		status: "refused",
	});
	expect(await run("owner", read("routing"))).toMatchObject({
		value: { organization: { mode: "adaptive" }, canEdit: true },
	});
	expect(await run("owner", change, { approvalId })).toMatchObject({
		status: "ok",
		value: { organization: { mode: "economy" } },
	});
	// Calls name other people's work on every computer: owners and admins only.
	expect(await run("robin", read("computer_calls"))).toMatchObject({
		status: "refused",
	});
});

it("changes what new chats start with only on an owner's or admin's approval", async () => {
	const { db, engine, run } = await fixture();
	await db.insert(policyPacks).values({
		id: "registry",
		name: "Registry",
		slug: "model-catalog",
		scope: "system",
		target: "shared",
		status: "active",
		version: 1,
		publishedAt: "2026-01-01T00:00:00Z",
		publishedBy: "operator",
		definition: { modelCatalog: modelCatalogConfig([]) },
	});
	const change = {
		operation: "setNewChatModel",
		input: { modelRef: null },
	} as const;
	const approvalId = "approval-1";
	expect(await run("owner", change)).toMatchObject({ status: "refused" });
	expect(await run("robin", change, { approvalId })).toMatchObject({
		status: "refused",
	});
	await engine.exec(
		"UPDATE organization_members SET role = 'admin' WHERE id = 'm-robin'",
	);
	expect(await run("robin", change, { approvalId })).toEqual({
		status: "ok",
		value: { modelRef: null },
	});
	expect(
		await run(
			"owner",
			{ ...change, input: { modelRef: "gateway/gone/example" } },
			{ approvalId },
		),
	).toMatchObject({ status: "refused" });
});

it("hides and shows chat models only on an owner's or admin's approval, and never the last one", async () => {
	const { db, run } = await fixture();
	const [first, second] = [
		"workers-ai/@cf/example/first",
		"workers-ai/@cf/example/second",
	];
	await db.insert(policyPacks).values({
		id: "registry",
		name: "Registry",
		slug: "model-catalog",
		scope: "system",
		target: "shared",
		status: "active",
		version: 1,
		publishedAt: "2026-01-01T00:00:00Z",
		publishedBy: "operator",
		definition: {
			modelCatalog: modelCatalogConfig([
				modelCatalogEntry(first),
				modelCatalogEntry(second),
			]),
		},
	});
	const states = async () => {
		const result = await run("owner", {
			operation: "read",
			input: { view: "chat_models" },
		});
		return (
			result as {
				value: { models: { ref: string; state: string }[] };
			}
		).value.models.map(({ ref, state }) => [ref, state === "hidden"]);
	};
	const hide = (refs: string[]) =>
		({ operation: "setChatModels", input: { hide: refs } }) as const;
	const approvalId = "approval-1";
	expect(await run("owner", hide([first]))).toMatchObject({
		status: "refused",
	});
	expect(await run("robin", hide([first]), { approvalId })).toMatchObject({
		status: "refused",
	});
	expect(await states()).toEqual([
		[first, false],
		[second, false],
	]);
	expect(await run("owner", hide([first]), { approvalId })).toMatchObject({
		status: "ok",
	});
	expect(await states()).toEqual([
		[first, true],
		[second, false],
	]);
	expect(await run("owner", hide([second]), { approvalId })).toMatchObject({
		status: "refused",
	});
	expect(
		await run(
			"owner",
			{ operation: "setChatModels", input: { show: [first] } },
			{ approvalId },
		),
	).toMatchObject({ status: "ok" });
	expect(await states()).toEqual([
		[first, false],
		[second, false],
	]);
});

it("sends a support request once per approved card, without addresses or tokens", async () => {
	const { db, engine, run } = await fixture();
	const report = {
		operation: "requestSupport",
		input: {
			title: "Sign-in loops",
			expected: "The page opens",
			actual: "It returns; I wrote to sam@example.test with token=abc123",
			steps: "",
			impact: "",
			page: "/work?card=secret",
			lastError: "",
			language: "en",
			observedAt: "2026-11-01T00:00:00.000Z",
		},
	} as const;
	const approvalId = "approval-1";
	expect(await run("robin", report, { approvalId })).toMatchObject({
		status: "refused",
		message: expect.stringContaining("not configured"),
	});
	await engine.query(
		`INSERT INTO tedis (id, organization_id, name, slug, runtime_profile_id) VALUES ($1, $2, 'Support', 'support', 'fixture-runtime')`,
		[SUPPORT, OTHER],
	);
	await putSupportConfiguration(
		db,
		SupportConfigurationSchema.parse({
			platformOrgId: OTHER,
			supportTediId: SUPPORT,
			adminUserId: "admin",
		}),
		new Date().toISOString(),
	);
	expect(await run("robin", report)).toMatchObject({ status: "refused" });
	const sent = await run("robin", report, { approvalId });
	expect(sent).toMatchObject({
		status: "ok",
		value: { title: "Sign-in loops", status: "received" },
	});
	expect(await run("robin", report, { approvalId })).toEqual(sent);
	const { rows } = await engine.query("SELECT * FROM support_tickets");
	expect(rows).toHaveLength(1);
	expect(JSON.stringify(rows)).not.toMatch(/sam@example|abc123|card=secret/);
	const mine = {
		operation: "read",
		input: { view: "support_requests" },
	} as const;
	expect(await run("robin", mine)).toMatchObject({
		value: [{ title: "Sign-in loops" }],
	});
	expect(await run("owner", mine)).toMatchObject({ value: [] });
});
