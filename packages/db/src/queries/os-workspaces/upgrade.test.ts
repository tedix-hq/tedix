import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../../test/test-postgres";
import {
	applyOsBlueprintUpgrade,
	recordOsWorkspaceBlueprintDecision,
	type ApplyOsBlueprintUpgradeParams,
} from "./upgrade";

const NOW = "2026-08-17T12:00:00.000Z";
const SEEDED_AT = "2026-08-01T00:00:00.000Z";
const PINNED_REVISION = "bprev-1";
const CANDIDATE_REVISION = "bprev-2";

/** Stand-in preflight envelopes; this module stores them as opaque JSON text. */
const OLD_PREFLIGHT = '{"revision":1,"status":"ready"}';
const NEW_PREFLIGHT = '{"revision":2,"status":"ready"}';
const DECISION = '{"version":1,"decision":"applied"}';
const RUNTIME_MANIFEST =
	'{"entry":"tedix:runtime/v1","config":{"triggers":[]}}';

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'Org 1', 'org-1'), ('org-2', 'Org 2', 'org-2');
		INSERT INTO os_workspaces (
			id, organization_id, name, status,
			source_blueprint_id, source_blueprint_revision_id,
			source_blueprint_revision_number, instantiation_preflight,
			created_by_kind, created_by_id, created_at, updated_at
		) VALUES (
			'ws-1', 'org-1', 'Sales Pod', 'active',
			'bp-1', '${PINNED_REVISION}', 1, '${OLD_PREFLIGHT}',
			'user', 'u-0', '${SEEDED_AT}', '${SEEDED_AT}'
		);
		INSERT INTO os_gadgets (
			id, organization_id, workspace_id, name, status, current_revision_id,
			source_blueprint_revision_id, created_by_kind, created_by_id,
			created_at, updated_at
		) VALUES
			('gd-keep', 'org-1', 'ws-1', 'Keep', 'active', 'gdrev-keep-1',
				'${PINNED_REVISION}', 'user', 'u-0', '${SEEDED_AT}', '${SEEDED_AT}'),
			('gd-unchanged', 'org-1', 'ws-1', 'Unchanged', 'active', 'gdrev-unchanged-1',
				'${PINNED_REVISION}', 'user', 'u-0', '${SEEDED_AT}', '${SEEDED_AT}'),
			('gd-drop', 'org-1', 'ws-1', 'Drop', 'active', 'gdrev-drop-1',
				'${PINNED_REVISION}', 'user', 'u-0', '${SEEDED_AT}', '${SEEDED_AT}');
		INSERT INTO os_gadget_revisions (
			id, organization_id, gadget_id, revision, manifest,
			created_by_kind, created_by_id, created_at
		) VALUES
			('gdrev-keep-1', 'org-1', 'gd-keep', 1, '{"entry":"keep.ts"}',
				'user', 'u-0', '${SEEDED_AT}'),
			('gdrev-unchanged-1', 'org-1', 'gd-unchanged', 1, '{"entry":"unchanged.ts"}',
				'user', 'u-0', '${SEEDED_AT}'),
			('gdrev-drop-1', 'org-1', 'gd-drop', 1, '{"entry":"drop.ts"}',
				'user', 'u-0', '${SEEDED_AT}');
	`);
	return { db, engine };
}

const ACCOUNTABILITY = {
	organizationId: "org-1",
	createdByKind: "user" as const,
	createdById: "u-1",
	createdAt: NOW,
};

function plan(
	overrides: Partial<ApplyOsBlueprintUpgradeParams> = {},
): ApplyOsBlueprintUpgradeParams {
	return {
		organizationId: "org-1",
		workspaceId: "ws-1",
		expectedRevisionId: PINNED_REVISION,
		expectedRevisionNumber: 1,
		expectedInstantiationPreflight: OLD_PREFLIGHT,
		nextRevisionId: CANDIDATE_REVISION,
		nextRevisionNumber: 2,
		nextInstantiationPreflight: NEW_PREFLIGHT,
		blueprintDecision: DECISION,
		added: [
			{
				gadget: {
					...ACCOUNTABILITY,
					id: "gd-new",
					workspaceId: "ws-1",
					name: "New",
					description: null,
					status: "active",
					currentRevisionId: "gdrev-new-1",
					sourceBlueprintRevisionId: CANDIDATE_REVISION,
					updatedAt: NOW,
				},
				revision: {
					...ACCOUNTABILITY,
					id: "gdrev-new-1",
					gadgetId: "gd-new",
					revision: 1,
					manifest: RUNTIME_MANIFEST,
					sourceArtifactRef: null,
				},
			},
		],
		synced: [
			{ gadgetId: "gd-unchanged", append: null },
			{
				gadgetId: "gd-keep",
				append: {
					revisionId: "gdrev-keep-upgrade",
					manifest: RUNTIME_MANIFEST,
					createdByKind: "user",
					createdById: "u-1",
				},
			},
		],
		archivedGadgetIds: ["gd-drop"],
		now: NOW,
		...overrides,
	};
}

async function snapshot(engine: PostgresTestEngine) {
	return {
		workspace: (await engine.query("SELECT * FROM os_workspaces")).rows[0],
		gadgets: (await engine.query("SELECT * FROM os_gadgets ORDER BY id")).rows,
		revisions: (
			await engine.query(
				"SELECT * FROM os_gadget_revisions ORDER BY gadget_id, revision",
			)
		).rows,
	};
}

describe("os blueprint upgrade application", () => {
	it("reconciles gadgets, preserves revision history, and retains the previous pin", async () => {
		const { db, engine } = await fixture();
		const input = plan();
		// An ordinary gadget edit took revision 2 after the plan was prepared.
		await engine.exec(`
			INSERT INTO os_gadget_revisions (
				id, organization_id, gadget_id, revision, manifest,
				created_by_kind, created_by_id, created_at
			) VALUES ('gdrev-keep-2', 'org-1', 'gd-keep', 2, '{"entry":"hand.ts"}',
				'user', 'u-9', '${SEEDED_AT}');
			UPDATE os_gadgets SET current_revision_id = 'gdrev-keep-2' WHERE id = 'gd-keep';
		`);
		const { revisions: previousRevisions } = await snapshot(engine);
		await expect(applyOsBlueprintUpgrade(db, input)).resolves.toMatchObject({
			ok: true,
		});

		const { workspace, gadgets, revisions } = await snapshot(engine);
		expect(workspace).toMatchObject({
			source_blueprint_revision_id: CANDIDATE_REVISION,
			source_blueprint_revision_number: 2,
			instantiation_preflight: NEW_PREFLIGHT,
			previous_blueprint_revision_id: PINNED_REVISION,
			previous_blueprint_revision_number: 1,
			previous_instantiation_preflight: OLD_PREFLIGHT,
			blueprint_decision: DECISION,
		});
		expect(gadgets).toMatchObject([
			{
				id: "gd-drop",
				status: "archived",
				source_blueprint_revision_id: PINNED_REVISION,
			},
			{
				id: "gd-keep",
				current_revision_id: "gdrev-keep-upgrade",
				has_runtime_triggers: true,
				source_blueprint_revision_id: CANDIDATE_REVISION,
			},
			{
				id: "gd-new",
				current_revision_id: "gdrev-new-1",
				has_runtime_triggers: true,
				source_blueprint_revision_id: CANDIDATE_REVISION,
				status: "active",
			},
			{
				id: "gd-unchanged",
				current_revision_id: "gdrev-unchanged-1",
				source_blueprint_revision_id: CANDIDATE_REVISION,
			},
		]);
		expect(revisions).toHaveLength(previousRevisions.length + 2);
		expect(revisions).toEqual(
			expect.arrayContaining([
				...previousRevisions,
				expect.objectContaining({
					id: "gdrev-keep-upgrade",
					gadget_id: "gd-keep",
					revision: 3,
					manifest: RUNTIME_MANIFEST,
				}),
				expect.objectContaining({
					id: "gdrev-new-1",
					gadget_id: "gd-new",
					revision: 1,
					manifest: RUNTIME_MANIFEST,
				}),
			]),
		);
	});

	it("rolls back gadget writes when the workspace pin update fails", async () => {
		const { db, engine } = await fixture();
		const before = await snapshot(engine);
		await engine.exec(`
			CREATE FUNCTION refuse_pin() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'pin update refused'; END $$;
			CREATE TRIGGER refuse_pin BEFORE UPDATE OF source_blueprint_revision_id ON os_workspaces
			FOR EACH ROW EXECUTE FUNCTION refuse_pin();
		`);

		await expect(applyOsBlueprintUpgrade(db, plan())).rejects.toThrow();
		expect(await snapshot(engine)).toEqual(before);
	});

	it.each([
		["a stale pin", { expectedRevisionId: CANDIDATE_REVISION }],
		["another organization", { organizationId: "org-2" }],
	] as const)(
		"leaves all rows unchanged when applying with %s",
		async (_case, overrides) => {
			const { db, engine } = await fixture();
			const before = await snapshot(engine);
			await expect(
				applyOsBlueprintUpgrade(db, plan(overrides)),
			).resolves.toEqual({
				ok: false,
				reason: "pin_moved",
			});
			expect(await snapshot(engine)).toEqual(before);
		},
	);
});

describe("os workspace blueprint decision", () => {
	const decision = {
		organizationId: "org-1",
		workspaceId: "ws-1",
		expectedRevisionId: PINNED_REVISION,
		blueprintDecision: '{"version":1,"decision":"stay_pinned"}',
		now: NOW,
	};

	it("changes only the decision and timestamp when staying pinned", async () => {
		const { db, engine } = await fixture();
		const before = await snapshot(engine);
		await expect(
			recordOsWorkspaceBlueprintDecision(db, decision),
		).resolves.toBeDefined();
		expect(await snapshot(engine)).toEqual({
			...before,
			workspace: {
				...before.workspace,
				blueprint_decision: decision.blueprintDecision,
				updated_at: NOW,
			},
		});
	});

	it.each([
		["a stale pin", { expectedRevisionId: CANDIDATE_REVISION }],
		["another organization", { organizationId: "org-2" }],
	] as const)(
		"leaves all rows unchanged when recording a decision with %s",
		async (_case, overrides) => {
			const { db, engine } = await fixture();
			const before = await snapshot(engine);
			await expect(
				recordOsWorkspaceBlueprintDecision(db, { ...decision, ...overrides }),
			).resolves.toBeUndefined();
			expect(await snapshot(engine)).toEqual(before);
		},
	);
});
