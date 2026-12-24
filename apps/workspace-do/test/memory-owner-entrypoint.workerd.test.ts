import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, inject, test } from "vite-plus/test";
import { coreQueryDb, withCoreStore } from "@tedix/db/core-store/scope";
import { sharedTediMemoryStore } from "@tedix/db/queries/tedi-memory-store";
import { TediMemoryAdapter } from "@tedix/db/queries/tedi-memory-adapter";
import { organizations, tedis } from "@tedix/db/schema-pg/core";
import { MemoryOwnerOrganizationRefusal } from "@tedix/db/tenant-store/memory-owner";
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
		).toMatchObject({ content: "Cobalt migration preserves policy" });
	});

	test("denies a foreign organization before touching the namespace", async () => {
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
		).rejects.toThrow(MemoryOwnerOrganizationRefusal);
	});

	test("moves one organization's tedi memory to its owner object and back", async () => {
		const coreEnv = {
			...env,
			CORE_STORE: "postgres",
			CORE_DATABASE_URL: inject("coreDatabaseUrl"),
		} as unknown as WorkspaceEnv;
		const organizationId = "fictional-tedi-memory";
		const scope = { organizationId, tediId: "tedi-a" };
		await withCoreStore(coreEnv, async () => {
			const shared = coreQueryDb(coreEnv);
			await shared
				.insert(organizations)
				.values({ id: organizationId, name: "Memory", slug: organizationId });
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
		});
		const runtime = new InternalEntrypoint(createExecutionContext(), coreEnv);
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
		await runtime.moveTediMemory(organizationId, "import", "operator-a");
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
		).rejects.toThrow(MemoryOwnerOrganizationRefusal);

		expect(
			await runtime.moveTediMemory(organizationId, "restore", "operator-a"),
		).toMatchObject({
			status: "switched",
			plane: "shared",
		});
	});
});
