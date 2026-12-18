import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, test } from "vite-plus/test";
import { createDbQueryClient } from "@tedix/db/query-client";
import { sharedTediMemoryStore } from "@tedix/db/queries/tedi-memory-store";
import { TediMemoryAdapter } from "@tedix/db/queries/tedi-memory-adapter";
import {
	tediMemoryDocuments,
	tediMemoryStoreRoutes,
} from "@tedix/db/schema/tedi-memory";
import { tedis } from "@tedix/db/schema/tedis";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import { InternalEntrypoint } from "../src/index";
import type { WorkspaceEnv } from "../src/env";
import { createTediMemoryOwnerPort } from "../src/tedi-memory-move";

describe("memory through the runtime service entrypoint", () => {
	test("propagates an unrelated failure from the cross-organization move probe", async () => {
		const failure = new Error("Temporary store failure");
		const port = createTediMemoryOwnerPort(
			env as unknown as WorkspaceEnv,
			"fictional-org",
			"operator:a",
			async () => {
				throw failure;
			},
		);

		await expect(port.refusesOtherOrganization()).rejects.toBe(failure);
	});

	test("serves organization memory without requiring a project workspace", async () => {
		const runtime = new InternalEntrypoint(
			createExecutionContext(),
			env as unknown as WorkspaceEnv,
		);
		const owner = {
			kind: "organization",
			organizationId: "fictional-service-memory",
		} as const;
		const access = {
			organizationId: owner.organizationId,
			principalId: "principal-a",
			workspaceIds: [],
		};
		await runtime.ownedMemory(owner, access, {
			operation: "createFact",
			input: {
				id: "org-fact",
				content: "Cobalt migration preserves policy",
				factType: "technical",
				visibility: "org",
				memoryScope: "tedi",
				usePolicy: "can_use_as_evidence",
				reviewStatus: "confirmed",
				tediId: "tedi-a",
			},
		});
		expect(
			await runtime.ownedMemory(
				owner,
				{ ...access, principalId: "principal-b" },
				{
					operation: "getFact",
					input: { factId: "org-fact" },
				},
			),
		).toMatchObject({
			content: "Cobalt migration preserves policy",
			tediId: "tedi-a",
			memoryScope: "tedi",
			usePolicy: "can_use_as_evidence",
		});
		expect(
			await runtime.ownedMemory(owner, access, {
				operation: "browse",
				input: { view: "stale", orderBy: "updated", limit: 20, offset: 0 },
			}),
		).toEqual({ facts: [], nextOffset: null });
		expect(
			await runtime.ownedMemory(owner, access, {
				operation: "lexicalRecall",
				input: { query: "Cobalt migration" },
			}),
		).toEqual([expect.objectContaining({ factId: "org-fact" })]);
	});

	test("denies foreign organization, workspace and personal owners before touching the namespace", async () => {
		const runtime = new InternalEntrypoint(
			createExecutionContext(),
			{} as WorkspaceEnv,
		);
		const access = {
			organizationId: "fictional-org",
			principalId: "principal-a",
			workspaceIds: [],
		};
		const query = {
			operation: "getFact",
			input: { factId: "private-fact" },
		} as const;
		await expect(
			runtime.ownedMemory(
				{ kind: "organization", organizationId: "fictional-other" },
				access,
				query,
			),
		).rejects.toThrow("authenticated organization");
		await expect(
			runtime.ownedMemory(
				{
					kind: "workspace",
					organizationId: access.organizationId,
					workspaceId: "workspace-a",
				},
				access,
				query,
			),
		).rejects.toThrow("requires workspace access");
		await expect(
			runtime.ownedMemory(
				{
					kind: "personal",
					organizationId: access.organizationId,
					principalId: "principal-b",
				},
				access,
				query,
			),
		).rejects.toThrow("another principal");
	});

	test("moves one organization's tedi memory to its owner object and back", async () => {
		for (const table of [tedis, tediMemoryDocuments, tediMemoryStoreRoutes])
			for (const ddl of tableDdl(table, { foreignKeys: false }))
				await env.DB.prepare(ddl).run();
		const organizationId = "fictional-tedi-memory";
		const scope = { organizationId, tediId: "tedi-a" };
		const shared = createDbQueryClient(env.DB);
		await shared
			.insert(tedis)
			.values({ id: "tedi-a", organizationId, name: "A", slug: "tedi-a" });
		await new TediMemoryAdapter(
			sharedTediMemoryStore(shared, scope),
			scope,
		).write({
			key: "deploys",
			value: { description: "Deploys", content: "Staging first." },
			provenance: {
				actor: { id: "tedi-a", kind: "tedi", organizationId },
				source: { surface: "tedi_memory" },
			},
		});
		const runtime = new InternalEntrypoint(
			createExecutionContext(),
			env as unknown as WorkspaceEnv,
		);
		const owner = { kind: "organization", organizationId } as const;
		const access = {
			organizationId,
			principalId: "tedi:tedi-a",
			workspaceIds: [],
		};
		const notes = { operation: "notes", input: {} } as const;
		await expect(
			runtime.moveTediMemory("fictional-unselected", "import", "operator-a"),
		).rejects.toThrow("not selected");
		await expect(
			runtime.ownedTediMemory(owner, access, "tedi-a", notes),
		).rejects.toThrow("moving between stores");

		const imported = await runtime.moveTediMemory(
			organizationId,
			"import",
			"operator-a",
		);
		expect(imported).toMatchObject({
			status: "switched",
			report: {
				ok: true,
				source: { rows: 1 },
				denial: { otherTedi: true, otherOrganization: true },
			},
		});
		expect(
			await runtime.ownedTediMemory(owner, access, "tedi-a", notes),
		).toEqual([
			expect.objectContaining({ name: "deploys", description: "Deploys" }),
		]);
		expect(
			await runtime.ownedTediMemory(owner, access, "tedi-b", notes),
		).toEqual([]);
		await expect(
			runtime.ownedTediMemory(
				owner,
				{ ...access, organizationId: "fictional-other" },
				"tedi-a",
				notes,
			),
		).rejects.toThrow("authenticated organization");

		expect(
			await runtime.moveTediMemory(organizationId, "restore", "operator-a"),
		).toMatchObject({
			status: "switched",
			plane: "shared",
			report: { ok: true },
		});
		await expect(
			runtime.ownedTediMemory(owner, access, "tedi-a", {
				operation: "append",
				input: {
					id: "after-restore",
					kind: "note",
					name: "late",
					baseVersion: 0,
					charCount: 0,
					authorType: "tedi",
					authorId: "tedi-a",
					changeSummary: "Wrote the note",
					createdAt: "2026-12-12T10:00:00.000Z",
					keepVersions: 5,
				},
			}),
		).rejects.toThrow("moving between stores");
	});
});
