import { DatabaseSync } from "node:sqlite";
import { configureLogStore } from "@tedix/db/log-stores";
import { postgresClientView } from "@tedix/db/core-store/client";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { createDbQueryClient } from "@tedix/db/query-client";
import { logPartition } from "@tedix/db/schema/logs-db";
import { organizations, osWorkspaces, tedis } from "@tedix/db/schema-pg/core";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
import type { BaseContext } from "../rpc/orpc";
import {
	inventoryOwnerDeletion,
	persistDeletionInventory,
} from "./deletion-inventory";

it("retries failed owner reads without replacing recorded targets or sharing them across tenants or owners", async () => {
	const { db } = await migratedCoreFixture();
	const operationId = "db2a96e0-8fed-4e68-a51e-1923ef5068e6";
	const owner = { kind: "organization", organizationId: "org-a" } as const;
	const logTarget = {
		kind: "logs-partition",
		partitionId: "partition-a",
		owner,
	} as const;
	const workspaces = vi.fn(() => ({
		targets: [{ kind: "workspace-do" as const, workspaceId: "workspace-a" }],
	}));
	const logs = vi
		.fn()
		.mockRejectedValueOnce(new Error("partition unavailable"))
		.mockResolvedValue({
			targets: [logTarget],
		});
	const first = await persistDeletionInventory(db, owner, operationId, {
		workspaces,
		"logs-db": logs,
	});
	expect(first.status).toBe("partial");
	expect(first.sources[1]).toEqual({
		source: "logs-db",
		status: "retryable",
		targets: [],
		unresolved: [
			{
				target: "logs-db",
				reason: "Owner inventory read failed. Retry this operation.",
			},
		],
	});

	const retry = await persistDeletionInventory(db, owner, operationId, {
		workspaces,
		"logs-db": logs,
	});
	expect(workspaces).toHaveBeenCalledOnce();
	expect(logs).toHaveBeenCalledTimes(2);
	expect(retry.status).toBe("recorded");
	expect(retry.sources[0]).toEqual(first.sources[0]);
	expect(retry.sources[1]?.targets).toEqual([logTarget]);

	const otherTenant = await persistDeletionInventory(
		db,
		{ ...owner, organizationId: "org-b" },
		operationId,
		{
			workspaces: () => ({
				targets: [{ kind: "workspace-do", workspaceId: "workspace-b" }],
			}),
		},
	);
	expect(otherTenant.sources[0]?.targets).toEqual([
		{ kind: "workspace-do", workspaceId: "workspace-b" },
	]);

	const tedi = await persistDeletionInventory(
		db,
		{ kind: "tedi", organizationId: owner.organizationId, tediId: "tedi-a" },
		operationId,
		{ "logs-db": () => ({ targets: [] }) },
	);
	expect(tedi.sources[0]?.targets).toEqual([]);
});

it("selects owner namespaces from the workspace, tedi and logs directories", async () => {
	using logs = new DatabaseSync(":memory:");
	logs.exec(schemaDdl(logPartition));
	const LOGS_DB = createD1Facade(logs);
	const { db, url } = await migratedCoreFixture();
	const owner = { kind: "organization", organizationId: "org-a" } as const;
	for (const tenant of ["a", "ab"]) {
		const organizationId = `org-${tenant}`;
		await db.insert(organizations).values({
			id: organizationId,
			name: `Organization ${tenant}`,
			slug: organizationId,
		});
		await db.insert(osWorkspaces).values({
			id: `workspace-${tenant}`,
			organizationId,
			name: "Private workspace",
			visibility: "private",
			createdByKind: "user",
			createdById: "user",
		});
		await db.insert(tedis).values({
			runtimeProfileId: "fixture-runtime",
			id: `tedi-${tenant}`,
			organizationId,
			name: "Retired tedi",
			slug: `retired-${tenant}`,
			retiredAt: "2026-11-30T00:00:00.000Z",
			isolateAgentId: `original-${tenant}`,
		});
	}
	await createDbQueryClient(LOGS_DB).insert(logPartition).values({
		id: "verified-partition",
		state: "active",
		fromTs: "2026-11-01T00:00:00.000Z",
		createdAt: "2026-11-01T00:00:00.000Z",
	});
	configureLogStore(db, { LOGS_DB }, [], postgresClientView(db));
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		TEDI_R2_BUCKET: {
			list: async () => ({
				objects: [
					{ key: "log-deletion-sources/v1/retired-one" },
					{ key: "log-deletion-sources/v1/retired-two" },
				],
				truncated: false,
			}),
		} as unknown as R2Bucket,
	};
	const result = await withCoreStore(env, () =>
		inventoryOwnerDeletion(
			{ db, env } as BaseContext,
			owner,
			"db2a96e0-8fed-4e68-a51e-1923ef5068e6",
		),
	);
	const targets = result.sources.flatMap((source) => source.targets);
	expect(targets).toContainEqual({
		kind: "workspace-do",
		workspaceId: "workspace-a",
	});
	expect(targets).toContainEqual({
		kind: "agent-tedi-do",
		tediId: "tedi-a",
		instanceName: "original-a",
	});
	expect(targets).toContainEqual({
		kind: "agent-memory",
		tediId: "tedi-a",
		profileName: "org-org-a-tedi-tedi-a",
	});
	expect(targets).toContainEqual({
		kind: "logs-partition",
		partitionId: "verified-partition",
		owner,
	});
	for (const id of ["retired-one", "retired-two"]) {
		expect(targets).toContainEqual({
			kind: "logs-partition",
			partitionId: id,
			owner,
		});
		expect(
			result.sources.find((s) => s.source === "logs-db")?.unresolved,
		).toContainEqual(
			expect.objectContaining({ target: `logs-partition:${id}` }),
		);
	}
	expect(targets).toContainEqual({
		kind: "r2-prefix",
		binding: "TEDI_STORAGE",
		tediId: "tedi-a",
		prefix: "orgs/org-a/tedis/tedi-a/",
	});
	expect(JSON.stringify(targets)).not.toMatch(/(?:org|workspace|tedi)-ab/);
	expect(result.status).toBe("partial");
	expect(targets).toContainEqual({
		kind: "identity-routing-kv",
		organizationId: "org-a",
	});
});
