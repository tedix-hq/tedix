import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import {
	mintAppCallGrant,
	mintWorkspaceAppSession,
	verifyWorkspaceAppSession,
} from "@tedix/auth/workspace-app-session";
import { appRuntimeCodeDigest } from "@tedix/api-contract/utils/app-runtime";
import { osWorkspaceResources } from "@tedix/db/schema/os-workspaces";
import { readMarks } from "@tedix/db/schema/read-marks";
import { tableDdl } from "@tedix/db/test/schema-ddl";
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

const output = {
	id: outputId,
	organizationId,
	workspaceId,
	kind: "document" as const,
	title: "Brief",
	status: "active" as const,
	folderPath: null,
	pinnedAt: null,
	currentRevisionId: outputRevisionId,
	createdByKind: "user" as const,
	createdById: "fictional-member",
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
};
const revision = (content: unknown, accessEnvelope: string | null) => ({
	id: outputRevisionId,
	organizationId,
	outputId,
	revision: 1,
	content: typeof content === "string" ? content : JSON.stringify(content),
	note: null,
	createdByKind: "user" as const,
	createdById: "fictional-member",
	createdAt: "2026-01-01T00:00:00.000Z",
	skillRunId: null,
	skillId: null,
	agentTurnId: null,
	accessEnvelope,
	bodyR2Key: `os-output-revisions/v1/${organizationId}/${"a".repeat(64)}.gz`,
	contentSha256: "a".repeat(64),
	contentBytes: 42,
});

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

async function session(
	options: {
		callGrant?: boolean;
		grantRole?: "build" | "use" | "viewer";
		grantRevisionId?: string;
		slot?: string;
		proposalId?: string;
		previewId?: string;
		principalKind?: string;
		actorUserId?: string;
	} = {},
) {
	const slot = options.slot ?? "doc";
	const minted = await mintWorkspaceAppSession(KEY, {
		organizationId,
		workspaceId,
		gadgetId,
		revisionId,
		revision: 1,
		role: "use",
		principal: {
			kind: options.principalKind ?? "user",
			id:
				options.principalKind === "share_session"
					? "guest"
					: "fictional-member",
		},
		grants: [{ slot, operations: ["outputs.read"] }],
		actorUserId: options.actorUserId ?? "fictional-member",
		previewId: options.previewId,
		codeDigest: await appRuntimeCodeDigest(files),
	});
	const verified = await verifyWorkspaceAppSession(KEY, minted.token);
	const callGrant =
		options.callGrant === false
			? undefined
			: await mintAppCallGrant(KEY, {
					sessionId: verified.sessionId,
					role: options.grantRole ?? "use",
					revisionId: options.grantRevisionId ?? revisionId,
				});
	return { ...verified, callGrant };
}

function hostEnv(
	binding?: WorkspaceOutputRead,
): Parameters<typeof readWorkspaceAppOutput>[0] {
	return {
		DB,
		SECRETS_MASTER_KEY: KEY,
		...(binding ? { WORKSPACE_OUTPUT_READ: binding } : {}),
	};
}

describe("host-side app output read", () => {
	beforeAll(seed);
	it("serves a source-free current revision under a valid call grant", async () => {
		const binding: WorkspaceOutputRead = {
			readCurrentOutput: async (scope, id) => {
				expect(scope).toEqual({ organizationId, workspaceId });
				expect(id).toBe(outputId);
				return {
					output,
					revision: revision(
						{ kind: "document", blocks: [{ type: "paragraph" }] },
						JSON.stringify({ version: 1, sources: [] }),
					),
				};
			},
		};
		const result = await readWorkspaceAppOutput(
			hostEnv(binding),
			await session(),
			"doc",
		);
		expect(result?.output.id).toBe(outputId);
		expect(result?.revision.content).toEqual({
			kind: "document",
			blocks: [{ type: "paragraph" }],
		});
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
			envelope: JSON.stringify({
				version: 1,
				sources: [
					{
						workspaceResourceId: "r",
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
		},
		{ name: "a malformed envelope", envelope: "not json" },
		{ name: "no envelope", envelope: null },
	])("defers %s to the API path", async ({ envelope }) => {
		const binding: WorkspaceOutputRead = {
			readCurrentOutput: async () => ({
				output,
				revision: revision({ kind: "document" }, envelope),
			}),
		};
		expect(
			await readWorkspaceAppOutput(hostEnv(binding), await session(), "doc"),
		).toBeUndefined();
	});
	it("defers when the call grant is missing, foreign or stale", async () => {
		const binding: WorkspaceOutputRead = {
			readCurrentOutput: async () => {
				throw new Error("binding must not be reached");
			},
		};
		for (const candidate of [
			await session({ callGrant: false }),
			await session({ grantRevisionId: crypto.randomUUID() }),
			{ ...(await session()), callGrant: "forged" },
		])
			expect(
				await readWorkspaceAppOutput(hostEnv(binding), candidate, "doc"),
			).toBeUndefined();
	});
	it("defers guest, draft and unbound sessions and slots the grant does not cover", async () => {
		const binding: WorkspaceOutputRead = {
			readCurrentOutput: async () => ({
				output,
				revision: revision(
					{ kind: "document" },
					JSON.stringify({ version: 1, sources: [] }),
				),
			}),
		};
		expect(
			await readWorkspaceAppOutput(
				hostEnv(binding),
				await session({ principalKind: "share_session" }),
				"doc",
			),
		).toBeUndefined();
		expect(
			await readWorkspaceAppOutput(hostEnv(binding), await session(), "other"),
		).toBeUndefined();
		expect(
			await readWorkspaceAppOutput(
				hostEnv(binding),
				await session({ grantRole: "viewer" }),
				"doc",
			),
		).toBeUndefined();
		expect(
			await readWorkspaceAppOutput(hostEnv(), await session(), "doc"),
		).toBeUndefined();
	});
	it("defers archived and cross-workspace objects the binding returns", async () => {
		for (const foreign of [
			{ ...output, status: "archived" as const },
			{ ...output, workspaceId: crypto.randomUUID() },
			{ ...output, currentRevisionId: null },
		]) {
			const binding: WorkspaceOutputRead = {
				readCurrentOutput: async () => ({
					output: foreign,
					revision: revision(
						{ kind: "document" },
						JSON.stringify({ version: 1, sources: [] }),
					),
				}),
			};
			expect(
				await readWorkspaceAppOutput(hostEnv(binding), await session(), "doc"),
			).toBeUndefined();
		}
	});
});
