import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import {
	mintAppCallGrant,
	mintWorkspaceAppSession,
	verifyWorkspaceAppSession,
} from "@tedix/auth/workspace-app-session";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { appRuntimeCodeDigest } from "@tedix/api-contract/utils/app-runtime";
import { osWorkspaceResources } from "@tedix/db/schema/os-workspaces";
import { readMarks } from "@tedix/db/schema/read-marks";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import type {
	OsOutputRevisionRow,
	OsOutputRow,
} from "@tedix/db/tenant-store/outputs-schema";
import {
	readWorkspaceAppOutput,
	type WorkspaceOutputRead,
} from "../../src/workspace-app-output-read";

const KEY = "fictional-app-test-key";
const organizationId = "fictional-org";
const workspaceId = crypto.randomUUID();
const gadgetId = "22222222-2222-4222-8222-222222222222";
const revisionId = "33333333-3333-4333-8333-333333333333";
const outputId = "44444444-4444-4444-8444-444444444444";
const outputRevisionId = "55555555-5555-4555-8555-555555555555";

const files = { "client.js": "", "server.js": "export class App {}" };

const output: OsOutputRow = {
	id: outputId,
	organizationId,
	workspaceId,
	kind: "document",
	title: "Brief",
	status: "active",
	folderPath: null,
	pinnedAt: null,
	currentRevisionId: outputRevisionId,
	createdByKind: "user",
	createdById: "fictional-member",
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
};
const revision: OsOutputRevisionRow = {
	id: outputRevisionId,
	organizationId,
	outputId,
	revision: 1,
	content: JSON.stringify({ kind: "document", blocks: [] }),
	note: null,
	createdByKind: "user",
	createdById: "fictional-member",
	createdAt: "2026-01-01T00:00:00.000Z",
	skillRunId: null,
	skillId: null,
	agentTurnId: null,
	accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
	bodyR2Key: `os-output-revisions/v1/${organizationId}/${"a".repeat(64)}.gz`,
	contentSha256: "a".repeat(64),
	contentBytes: 42,
};

async function seed() {
	for (const ddl of [osWorkspaceResources, readMarks].flatMap((table) =>
		tableDdl(table, { foreignKeys: false }),
	))
		await DB.prepare(
			ddl
				.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ")
				.replace(/CREATE INDEX /g, "CREATE INDEX IF NOT EXISTS "),
		).run();
	await DB.prepare(
		`INSERT INTO os_workspace_resources (
			id, organization_id, workspace_id, slot, provider_id, connection_scope,
			resource_type, provider_resource_id, name, status,
			created_by_kind, created_by_id, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	)
		.bind(
			"66666666-6666-4666-8666-666666666666",
			organizationId,
			workspaceId,
			"doc",
			"tedix",
			"tenant",
			"output",
			outputId,
			"Brief",
			"active",
			"user",
			"fictional-member",
			"2026-01-01T00:00:00.000Z",
			"2026-01-01T00:00:00.000Z",
		)
		.run();
}
const DB = (env as unknown as { DB: D1Database }).DB;

type Grant = Parameters<typeof mintAppCallGrant>[1];

async function session({
	guest = false,
	grant = {},
}: { guest?: boolean; grant?: Partial<Grant> | null } = {}) {
	const minted = await mintWorkspaceAppSession(KEY, {
		organizationId,
		workspaceId,
		gadgetId,
		revisionId,
		revision: 1,
		role: "use",
		principal: {
			kind: guest ? "share_session" : "user",
			id: guest ? "guest" : "fictional-member",
		},
		grants: [{ slot: "doc", operations: ["outputs.read"] }],
		actorUserId: "fictional-member",
		codeDigest: await appRuntimeCodeDigest(files),
	});
	const verified = await verifyWorkspaceAppSession(KEY, minted.token);
	if (!grant) return verified;
	const callGrant = await mintAppCallGrant(KEY, {
		sessionId: verified.sessionId,
		role: "use",
		revisionId,
		...grant,
	});
	return { ...verified, callGrant };
}

function hostEnv(
	current = { output, revision },
): Parameters<typeof readWorkspaceAppOutput>[0] & { DB: D1Database } {
	const binding: WorkspaceOutputRead = {
		readCurrentOutput: async (scope, id) =>
			scope.organizationId === organizationId &&
			scope.workspaceId === workspaceId &&
			id === outputId
				? current
				: undefined,
	};
	return {
		DB,
		SECRETS_MASTER_KEY: KEY,
		WORKSPACE_OUTPUT_READ: binding,
	};
}

describe("host-side app output read", () => {
	beforeAll(seed);
	it("serves and records a source-free read under a valid call grant", async () => {
		expect(
			await readWorkspaceAppOutput(hostEnv(), await session(), "doc"),
		).toBeDefined();
		const marked = await DB.prepare(
			"SELECT row_id FROM read_marks WHERE organization_id = ? AND kind = ? AND row_id = ?",
		)
			.bind(organizationId, "output", outputId)
			.all();
		expect(marked.results).toHaveLength(1);
	});
	it.each([
		{
			name: "an envelope still naming sources",
			envelope: JSON.stringify(
				OsDerivedAccessEnvelopeSchema.parse({
					version: 1,
					sources: [
						{
							workspaceResourceId: crypto.randomUUID(),
							workspaceId,
							providerId: "github",
							resourceType: "repository",
							providerResourceId: "org/repo",
							connectionScope: "tenant",
							requiredScopes: [],
							operations: ["outputs.read"],
						},
					],
				}),
			),
		},
		{ name: "no envelope", envelope: null },
	])("defers %s to the API path", async ({ envelope }) => {
		expect(
			await readWorkspaceAppOutput(
				hostEnv({
					output,
					revision: { ...revision, accessEnvelope: envelope },
				}),
				await session(),
				"doc",
			),
		).toBeUndefined();
	});
	it.each([
		{ name: "a missing grant", candidate: { grant: null } },
		{
			name: "a grant for another session",
			candidate: { grant: { sessionId: crypto.randomUUID() } },
		},
		{
			name: "a grant for a stale app revision",
			candidate: { grant: { revisionId: crypto.randomUUID() } },
		},
		{
			name: "a viewer grant",
			candidate: { grant: { role: "viewer" as const } },
		},
		{ name: "a share session", candidate: { guest: true } },
	])("defers %s to the API path", async ({ candidate }) => {
		expect(
			await readWorkspaceAppOutput(hostEnv(), await session(candidate), "doc"),
		).toBeUndefined();
	});
	it.each([
		{ name: "an archived output", overrides: { status: "archived" as const } },
		{
			name: "a foreign workspace output",
			overrides: { workspaceId: crypto.randomUUID() },
		},
	])("defers %s to the API path", async ({ overrides }) => {
		expect(
			await readWorkspaceAppOutput(
				hostEnv({ output: { ...output, ...overrides }, revision }),
				await session(),
				"doc",
			),
		).toBeUndefined();
	});
});
