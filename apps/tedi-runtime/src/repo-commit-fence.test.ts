import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
	REPO_COMMIT_WRITE_KIND,
	type RepoCommitExactTreeValidation,
	type RepoCommitWritePayload,
} from "@tedix/api-contract/schemas/repo-commit-write";
import { createDbClient } from "@tedix/db/client";
import { coreTable } from "@tedix/db/core-store/client";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { tediApprovalRequests } from "@tedix/db/schema/approvals";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import { runtimeCorePostgres } from "../test/core-postgres";
import type { DoSqlRunner } from "./brain-bridge-do";
import {
	buildRepoCommitDeclaration,
	type RepoCommitFenceChange,
	type RepoCommitFenceTarget,
} from "./repo-commit-declaration";
import { authorizeRepoCommitPublish } from "./repo-commit-fence";
import {
	parseRepoCommitFenceDenial,
	type RepoCommitFenceDenialCode,
} from "./repo-commit-fence-denial";
import { RepoCommitFenceStore } from "./repo-commit-fence-store";
import { repoSnapshotManifest } from "./repo-commit-snapshot";
import { RepoCommitStore } from "./repo-commit-store";
import type { RuntimeRepositoryHost } from "./runtime-repository";
import { runtimeRepositoryCommits } from "./runtime-repository-commits";

function makeSqlRunner(db: Database): DoSqlRunner {
	return {
		sql<T>(
			strings: TemplateStringsArray,
			...values: (string | number | boolean | null)[]
		): T[] {
			return db.query(strings.join("?")).all(...values) as T[];
		},
	};
}

const LEDGER_ID = "11111111-1111-4111-8111-111111111111";
const APPROVAL_ID = "approval-1";
const BASE_SHA = "a".repeat(40);
const CONTENT = "export const x = 1;\n";
const CHANGES: RepoCommitFenceChange[] = [
	{ path: "src/index.ts", content: CONTENT },
	{ path: "src/old.ts", content: null },
];
const manifest = await repoSnapshotManifest({
	owner: "acme",
	repo: "app",
	baseSha: BASE_SHA,
	changes: CHANGES,
});
const exactTreeValidation: RepoCommitExactTreeValidation = {
	version: "v1",
	baseSha: BASE_SHA,
	resultTreeSha: "b".repeat(40),
	orderedChangesDigest: manifest.orderedChangesDigest,
	gateRecipeDigest: "c".repeat(64),
	processId: "check-one",
	terminalEvidenceRef: "r2://test/processes/check-one/terminal/evidence.json",
	exitCode: 0,
};
const revisionExpectation = {
	baseSha: BASE_SHA,
	targetSha: null,
	exactTreeValidation,
};
const TARGET = {
	owner: manifest.owner,
	repo: manifest.repo,
	baseRef: BASE_SHA,
	branch: "feat/fence",
	message: "Add the fence\n\nWork-Item: 33333333-3333-4333-8333-333333333333",
	openPr: false,
	prBase: null,
	revisionExpectation,
} satisfies RepoCommitFenceTarget;
const declaration = await buildRepoCommitDeclaration({
	target: TARGET,
	changes: CHANGES,
});
const approval: RepoCommitWritePayload = {
	...TARGET,
	kind: REPO_COMMIT_WRITE_KIND,
	organizationId: "org-1",
	tediId: "tedi-1",
	conversationId: "conv-1",
	homeRunId: null,
	changeFingerprint: declaration.fingerprint,
	changeSummary: {
		fileCount: 2,
		addedOrModified: ["src/index.ts"],
		deleted: ["src/old.ts"],
		totalBytes: CONTENT.length,
	},
	riskTier: "low",
	executionLedgerId: LEDGER_ID,
};
const publish = {
	ledgerId: LEDGER_ID,
	approvalRequestId: APPROVAL_ID,
	approvalPayloadJson: JSON.stringify(approval),
	declarationJson: JSON.stringify(declaration),
	target: TARGET,
	changesJson: JSON.stringify({ changes: CHANGES, revisionExpectation }),
};

const verdict = await authorizeRepoCommitPublish(publish);
assert.ok(verdict.authorized, "the exact approved commit can publish");

const reorderedDeclaration = await buildRepoCommitDeclaration({
	target: TARGET,
	changes: CHANGES.toReversed(),
});
const otherBase = "d".repeat(40);
const refusals: Array<{
	name: string;
	input: Partial<Parameters<typeof authorizeRepoCommitPublish>[0]>;
	code: RepoCommitFenceDenialCode;
}> = [
	{
		name: "unreadable parked changes",
		input: { changesJson: '{"changes":[1]}' },
		code: "fence_unverifiable",
	},
	{
		name: "no declaration",
		input: { declarationJson: null },
		code: "fence_undeclared",
	},
	{
		name: "incomplete declaration",
		input: { declarationJson: '{"version":"v3"}' },
		code: "fence_undeclared",
	},
	{
		name: "stale declaration version",
		input: {
			declarationJson: JSON.stringify({ ...declaration, version: "v0" }),
		},
		code: "fence_version_mismatch",
	},
	{
		name: "no linked approval",
		input: { approvalRequestId: null },
		code: "fence_approval_missing",
	},
	{
		name: "linked approval could not be read",
		input: { approvalPayloadJson: null },
		code: "fence_approval_unreadable",
	},
	{
		name: "approval from a different ledger row",
		input: { ledgerId: "22222222-2222-4222-8222-222222222222" },
		code: "fence_ledger_mismatch",
	},
	{
		name: "changed destination branch",
		input: { target: { ...TARGET, branch: "release" } },
		code: "fence_target_mismatch",
	},
	{
		name: "commit message lost its Work-Item trailer",
		input: { target: { ...TARGET, message: "Add the fence" } },
		code: "fence_target_mismatch",
	},
	{
		name: "proposal without exact tree validation",
		input: {
			target: {
				...TARGET,
				revisionExpectation: { baseSha: BASE_SHA, targetSha: null },
			},
		},
		code: "fence_revision_missing",
	},
	{
		name: "changed source revision",
		input: {
			target: {
				...TARGET,
				revisionExpectation: {
					...revisionExpectation,
					baseSha: otherBase,
					exactTreeValidation: { ...exactTreeValidation, baseSha: otherBase },
				},
			},
		},
		code: "fence_target_mismatch",
	},
	{
		name: "changed destination revision",
		input: {
			target: {
				...TARGET,
				revisionExpectation: { ...revisionExpectation, targetSha: otherBase },
			},
		},
		code: "fence_target_mismatch",
	},
	{
		name: "declaration is for a different change order",
		input: { declarationJson: JSON.stringify(reorderedDeclaration) },
		code: "fence_content_mismatch",
	},
	{
		name: "approved summary disagrees even though the fingerprint matches",
		input: {
			approvalPayloadJson: JSON.stringify({
				...approval,
				changeSummary: { ...approval.changeSummary, deleted: ["src/other.ts"] },
			}),
		},
		code: "fence_content_mismatch",
	},
];
for (const [field, value] of [
	["resultTreeSha", "f".repeat(40)],
	["gateRecipeDigest", "f".repeat(64)],
	["terminalEvidenceRef", "r2://other/check/evidence.json"],
] as const) {
	refusals.push({
		name: `changed validation ${field}`,
		input: {
			target: {
				...TARGET,
				revisionExpectation: {
					...revisionExpectation,
					exactTreeValidation: { ...exactTreeValidation, [field]: value },
				},
			},
		},
		code: "fence_target_mismatch",
	});
}
for (const [changeFingerprint, code] of [
	[null, "fence_approval_unreadable"],
	["not a fingerprint", "fence_approval_unreadable"],
	["f".repeat(64), "fence_content_mismatch"],
] as const) {
	refusals.push({
		name: `approval fingerprint: ${changeFingerprint}`,
		input: {
			approvalPayloadJson: JSON.stringify({ ...approval, changeFingerprint }),
		},
		code,
	});
}
for (const { name, input, code } of refusals) {
	const result = await authorizeRepoCommitPublish({ ...publish, ...input });
	assert.equal(result.authorized ? "authorized" : result.code, code, name);
}

{
	const sqlite = new Database(":memory:");
	const store = new RepoCommitFenceStore(makeSqlRunner(sqlite));
	store.declare(LEDGER_ID, declaration);
	store.declare(LEDGER_ID, reorderedDeclaration);
	assert.equal(
		store.getDeclarationJson(LEDGER_ID),
		publish.declarationJson,
		"declarations are write-once",
	);

	const firstCommit = "c".repeat(40);
	store.recordPublishedCommit(LEDGER_ID, firstCommit);
	store.recordPublishedCommit(LEDGER_ID, "d".repeat(40));
	assert.equal(
		store.get(LEDGER_ID)?.publishedCommitSha,
		firstCommit,
		"published receipts are write-once",
	);
	sqlite.close();
}

// Exercise the actual runtime drain with approved metadata and changed file
// contents. The denial must be durable and occur before credential lookup.
for (const dialect of ["d1", "postgres"] as const) {
	const sqlite = new Database(":memory:");
	await using postgres =
		dialect === "postgres" ? await runtimeCorePostgres() : undefined;
	using approvalsDb = postgres ? undefined : new DatabaseSync(":memory:");
	let credentialLookups = 0;
	const DB =
		approvalsDb &&
		createD1Facade(approvalsDb, {
			onPrepare(query) {
				if (query.includes("tedi_secrets")) credentialLookups++;
			},
		});
	if (postgres) {
		await postgres.engine.query(
			"INSERT INTO organizations (id, name, slug) VALUES ($1, 'Fixture', 'fixture')",
			[approval.organizationId],
		);
		await postgres.engine.query(
			"INSERT INTO tedis (id, organization_id, name, slug) VALUES ($1, $2, 'Fixture', 'fixture')",
			[approval.tediId, approval.organizationId],
		);
	} else {
		for (const ddl of tableDdl(tediApprovalRequests, { foreignKeys: false }))
			approvalsDb!.exec(ddl);
	}
	const db = postgres?.db ?? createDbClient(DB!);
	await db.insert(coreTable(db, tediApprovalRequests)).values({
		id: APPROVAL_ID,
		tediId: approval.tediId,
		orgId: approval.organizationId,
		actionType: approval.kind,
		description: "Publish reviewed commit",
		payload: JSON.parse(publish.approvalPayloadJson),
		status: "approved",
		createdAt: new Date().toISOString(),
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
	});
	const runner = makeSqlRunner(sqlite);
	const store = new RepoCommitStore(runner);
	new RepoCommitFenceStore(runner).declare(LEDGER_ID, declaration);
	store.park({
		...TARGET,
		id: LEDGER_ID,
		approvalRequestId: APPROVAL_ID,
		riskTier: "low",
		changesJson: JSON.stringify({
			revisionExpectation,
			changes: [
				{ path: "src/index.ts", content: "export const x = 2;\n" },
				CHANGES[1],
			],
		}),
	});
	const host = {
		state: { tediId: approval.tediId, orgId: approval.organizationId },
		getSqlRunner: () => runner,
		env: { ...(postgres?.env ?? { DB }), SECRETS_MASTER_KEY: "test-key" },
	} as unknown as RuntimeRepositoryHost;
	await withCoreStore(host.env, () =>
		runtimeRepositoryCommits.drainPendingRepoCommits.call(host),
	);

	const row = store.get(LEDGER_ID);
	assert.equal(row?.status, "error", "the denied commit is terminal");
	assert.equal(row.commitSha, null);
	assert.equal(
		parseRepoCommitFenceDenial(row.error)?.code,
		"fence_content_mismatch",
	);
	if (postgres) {
		const { rows } = await postgres.engine.query<{ resolution: string }>(
			"SELECT resolution FROM tedi_approval_requests WHERE id = $1",
			[APPROVAL_ID],
		);
		assert.match(rows[0]?.resolution ?? "", /repo_commit failed/);
	} else {
		assert.equal(
			credentialLookups,
			0,
			"the denied commit never enters the publish path",
		);
	}
	sqlite.close();
}

assert.equal(parseRepoCommitFenceDenial("github_auth_failed"), null);
assert.equal(
	parseRepoCommitFenceDenial("publish_fence_denied:not_a_real_code"),
	null,
);
