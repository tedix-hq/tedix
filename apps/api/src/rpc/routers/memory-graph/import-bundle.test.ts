import { createRouterClient } from "@orpc/server";
import { InMemoryMemoryAdapter } from "@tedix/agent-governance/in-memory";
import { exportMemory } from "@tedix/agent-governance/memory-transfer";
import { createDbClient } from "@tedix/db/client";
import { TediMemoryAdapter } from "@tedix/db/queries/tedi-memory-adapter";
import { sharedTediMemoryStore } from "@tedix/db/queries/tedi-memory-store";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { expect, test } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { importBundle } from "./import-bundle";

test("only an owner or admin can import, and invalid or conflicting bundles leave history intact", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	try {
		const organizationId = crypto.randomUUID();
		sqlite.exec(`
			INSERT INTO organizations (id, name, slug) VALUES ('${organizationId}', 'Test', 'test');
			INSERT INTO organization_members (id, organization_id, user_id, descope_user_id, email, role, status)
				VALUES ('owner-role', '${organizationId}', 'owner-id', 'owner-sub', 'owner@example.test', 'owner', 'active'),
					('member-role', '${organizationId}', 'member-id', 'member-sub', 'member@example.test', 'member', 'active');
			INSERT INTO tedis (id, organization_id, name, slug, status, scope)
				VALUES ('tedi-id', '${organizationId}', 'Test Tedi', 'test-tedi', 'active', 'organization');`);
		const facade = createD1Facade(sqlite);
		const db = createDbClient(facade);
		const client = (sub: string) =>
			createRouterClient(
				{ importBundle },
				{
					context: {
						db,
						organizationId,
						authType: "user",
						user: { sub },
						headers: new Headers(),
						env: { ENVIRONMENT: "test", DB: facade },
						url: new URL("https://api.example.test/rpc"),
					} as BaseContext,
				},
			);
		const source = new InMemoryMemoryAdapter();
		const provenance = {
			actor: { id: "original-writer", kind: "agent" },
			source: { surface: "test" },
		};
		const note = await source.write({
			key: "notes",
			value: { description: "Test", content: "Original text" },
			provenance,
		});
		const bundle = await exportMemory(source);
		const target = { kind: "tedi" as const, slug: "test-tedi" };
		await expect(
			client("member-sub").importBundle({ target, bundle }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const owner = client("owner-sub");
		const scope = { organizationId, tediId: "tedi-id" };
		const memory = new TediMemoryAdapter(
			sharedTediMemoryStore(db, scope),
			scope,
		);
		await expect(
			owner.importBundle({
				target,
				bundle: bundle.replace("Original text", "Altered text"),
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("hash mismatch"),
		});
		expect(await memory.list()).toEqual([]);
		await expect(owner.importBundle({ target, bundle })).resolves.toEqual({
			imported: 1,
		});
		await source.write({ key: "first", value: null, provenance });
		await expect(
			owner.importBundle({ target, bundle: await exportMemory(source) }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await memory.history("first")).toEqual([]);
		expect(await memory.history("notes")).toMatchObject([
			{
				key: note.key,
				hash: note.hash,
				value: note.value,
				review: "approved",
				reviewedBy: "owner-id",
			},
		]);
	} finally {
		sqlite.close();
	}
});
