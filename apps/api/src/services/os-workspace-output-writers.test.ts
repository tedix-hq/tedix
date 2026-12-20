import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vite-plus/test";
import { coreTable } from "@tedix/db/core-store/client";
import { osWorkspaces } from "@tedix/db/schema/os-workspaces";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	confirmOsWorkspaceFile,
	instantiateOsBlueprint,
} from "./os-workspace-outputs";
import { hydrateOutputRevision } from "./os-output-revision-body-store";
import { resolveWorkEvidenceReference } from "./work-evidence-resolution";
import type { BaseContext } from "../rpc/orpc";

import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import { createWorkspaceTestCore } from "../../test/workspace-test-core";
import { getOsOutputRevision as readObjectRevision } from "@tedix/db/queries/durable-sqlite/os-output-revisions";

async function fixture() {
	const { db, engine } = await createWorkspaceTestCore("org-1");
	const object = workspaceOutputFixture(db);
	// Evidence resolution reads through the default Worker binding, so the
	// writers under test share the stubbed `cloudflare:workers` bucket.
	const bucket = {
		...env.R2_BUCKET,
		put: vi.fn(env.R2_BUCKET.put),
		get: vi.fn((key: string) => env.R2_BUCKET.get(key)),
	};
	return {
		...object,
		engine,
		db,
		workspaces: coreTable(db, osWorkspaces),
		bucket,
	};
}

const base = {
	organizationId: "org-1",
	createdByKind: "user" as const,
	createdById: "u-1",
	createdAt: "2026-11-04",
};
const content = '\ufeff{"kind":"document","blocks":[]}\r\nGrüße 🌍  ';
const output = {
	...base,
	workspaceId: "ws-1",
	id: "11111111-1111-4111-8111-111111111111",
	kind: "document" as const,
	title: "Test",
	currentRevisionId: "22222222-2222-4222-8222-222222222222",
	updatedAt: base.createdAt,
};
const revision = {
	...base,
	id: output.currentRevisionId,
	outputId: output.id,
	revision: 1,
	content,
};
const workspace = {
	...base,
	id: "ws-1",
	name: "Test",
	updatedAt: base.createdAt,
};

async function write(path: string, f: Awaited<ReturnType<typeof fixture>>) {
	if (path === "file")
		return confirmOsWorkspaceFile(f.db, { output, revision }, f.bucket);
	return instantiateOsBlueprint(
		f.db,
		{
			workspace,
			gadgets: [],
			revisions: [],
			...(path === "blueprint"
				? { outputs: [output], outputRevisions: [revision] }
				: {
						provisioning: {
							projects: [],
							epics: [],
							items: [],
							relations: [],
							epicItems: [],
							outputs: [output],
							outputRevisions: [revision],
							projectLinks: [],
							schedules: [],
						},
					}),
		},
		f.bucket,
	);
}

describe.each(["file", "blueprint", "provisioning"])(
	"%s output writer",
	(path) => {
		it("stores object rows with R2 pointers and hydrates exact evidence bytes", async () => {
			const f = await fixture();
			await write(path, f);
			const row = await readObjectRevision(f.tenant, {
				organizationId: base.organizationId,
				revisionId: revision.id,
			});
			const digest = await sha256Hex(content);
			expect(row).toMatchObject({
				content: "",
				contentSha256: digest,
				contentBytes: new TextEncoder().encode(content).byteLength,
				bodyR2Key: `os-output-revisions/v1/org-1/${digest}.gz`,
			});
			const hydrated = await hydrateOutputRevision(row!, f.bucket);
			expect(hydrated.content).toBe(content);
			expect(await sha256Hex(hydrated.content)).toBe(digest);
			expect(
				(
					await f.engine.query(
						"SELECT to_regclass('os_outputs') AS outputs, to_regclass('os_output_revisions') AS revisions",
					)
				).rows,
			).toEqual([{ outputs: null, revisions: null }]);
			const evidence = await resolveWorkEvidenceReference(
				{
					organizationId: base.organizationId,
					db: f.db,
				} as unknown as BaseContext,
				`output://${output.id}/revisions/${revision.id}`,
			);
			expect(evidence.reference).toMatchObject({
				kind: "output_revision",
				digest,
			});
		});

		it("retains only the retryable directory when R2 fails", async () => {
			const f = await fixture();
			f.bucket.put.mockRejectedValue(new Error("R2 unavailable"));
			await expect(write(path, f)).rejects.toThrow("R2 unavailable");
			expect(
				await f.db.select({ id: f.workspaces.id }).from(f.workspaces),
			).toEqual(path === "file" ? [] : [{ id: workspace.id }]);
			for (const table of ["os_outputs", "os_output_revisions"])
				expect(
					f.objectSql.prepare(`SELECT count(*) AS n FROM ${table}`).get(),
				).toEqual({ n: 0 });
		});
	},
);

describe("uploaded document routing", () => {
	it("keeps repeated and concurrent confirmations idempotent", async () => {
		const f = await fixture();
		await Promise.all([write("file", f), write("file", f)]);
		await write("file", f);
		for (const table of ["os_outputs", "os_output_revisions"])
			expect(
				f.objectSql.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n,
			).toBe(1);
	});
	it("rejects a mismatched output/revision before storing a body", async () => {
		const f = await fixture();
		await expect(
			confirmOsWorkspaceFile(
				f.db,
				{ output, revision: { ...revision, outputId: "wrong" } },
				f.bucket,
			),
		).rejects.toThrow("scope mismatch");
		expect(f.bucket.put).not.toHaveBeenCalled();
	});
});

describe("blueprint document validation", () => {
	it.each(["wrong-workspace", "missing-revision", "orphan-revision"])(
		"rejects %s before storing bodies",
		async (invalid) => {
			const f = await fixture();
			await expect(
				instantiateOsBlueprint(
					f.db,
					{
						workspace,
						gadgets: [],
						revisions: [],
						outputs:
							invalid === "orphan-revision"
								? []
								: [
										{
											...output,
											workspaceId:
												invalid === "wrong-workspace" ? "other" : workspace.id,
										},
									],
						outputRevisions: invalid === "missing-revision" ? [] : [revision],
					},
					f.bucket,
				),
			).rejects.toThrow("scope mismatch");
			expect(f.bucket.put).not.toHaveBeenCalled();
			expect(await f.db.select().from(f.workspaces)).toHaveLength(0);
		},
	);
});
