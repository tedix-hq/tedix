import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import { expect, it } from "vite-plus/test";
import { coreTable, createCoreStore } from "../../core-store/client";
import { osWorkspaces } from "../../schema/os-workspaces";
import {
	organizations as pgOrganizations,
	osBlueprintRevisions as pgOsBlueprintRevisions,
	osBlueprints as pgOsBlueprints,
	osGadgetRevisions as pgOsGadgetRevisions,
	osGadgets as pgOsGadgets,
	osWorkspaces as pgOsWorkspaces,
	workspaceActivity as pgWorkspaceActivity,
	workspaceFeedCursors as pgWorkspaceFeedCursors,
	workspaceOutputIndex as pgWorkspaceOutputIndex,
} from "../../schema-pg/core";
import { pgTableDdl } from "../../test/pg-schema-ddl";
import { applyWorkspaceChangeEvents } from "../workspace-feed/projection";
import { importOsBlueprint } from "./blueprints";
import { createOsGadget } from "./gadgets";
import { createOsGadgetRevision } from "./gadget-revisions";

// Opt-in, local loopback PostgreSQL only. PGlite cannot prove protocol exchanges.
const connectionString = process.env.TEST_POSTGRES_URL;

it.skipIf(!connectionString)(
	"sends one protocol round trip per Lane 7 write batch over real PostgreSQL",
	async () => {
		const target = new URL(connectionString!);
		if (!["localhost", "127.0.0.1", "[::1]"].includes(target.hostname))
			throw new Error("TEST_POSTGRES_URL must be loopback");
		const schema = `lane7_wire_${randomUUID().replaceAll("-", "")}`;
		const admin = postgres(target.href, {
			ssl: false,
			max: 1,
			fetch_types: false,
		});
		const frontend: string[] = [];
		const backend: string[] = [];
		const sockets = new Set<Socket>();

		function decoder(types: string[], startup = false) {
			let buffer = Buffer.alloc(0);
			return (chunk: Buffer) => {
				buffer = Buffer.concat([buffer, chunk]);
				while (buffer.length >= (startup ? 4 : 5)) {
					const length =
						buffer.readUInt32BE(startup ? 0 : 1) + (startup ? 0 : 1);
					if (buffer.length < length) break;
					if (startup) startup = false;
					else types.push(String.fromCharCode(buffer[0]!));
					buffer = buffer.subarray(length);
				}
			};
		}

		const proxy = createServer((client) => {
			const upstream = createConnection({
				host: target.hostname.replaceAll(/[\[\]]/g, ""),
				port: Number(target.port || 5432),
			});
			for (const socket of [client, upstream]) {
				sockets.add(socket);
				socket.on("close", () => sockets.delete(socket));
				socket.on("error", () => {
					client.destroy();
					upstream.destroy();
				});
			}
			client.on("data", decoder(frontend, true));
			upstream.on("data", decoder(backend));
			client.pipe(upstream).pipe(client);
		});

		let core: Awaited<ReturnType<typeof createCoreStore>> | undefined;
		try {
			await admin.unsafe(`CREATE SCHEMA "${schema}"`);
			proxy.listen(0, "127.0.0.1");
			await once(proxy, "listening");
			const address = proxy.address();
			if (!address || typeof address === "string")
				throw new Error("Missing proxy port");
			const url = new URL(target);
			url.hostname = "127.0.0.1";
			url.port = String(address.port);
			url.searchParams.set("ssl", "false");
			url.searchParams.set("sslmode", "disable");
			url.searchParams.set("options", `-c search_path=${schema}`);

			core = await createCoreStore({
				CORE_STORE: "postgres",
				DB: undefined as unknown as D1Database,
				CORE_HYPERDRIVE: { connectionString: url.href },
			});
			const db = core.db;

			for (const table of [
				pgOrganizations,
				pgOsWorkspaces,
				pgOsBlueprints,
				pgOsBlueprintRevisions,
				pgOsGadgets,
				pgOsGadgetRevisions,
				pgWorkspaceFeedCursors,
				pgWorkspaceActivity,
				pgWorkspaceOutputIndex,
			]) {
				for (const ddl of pgTableDdl(table)) await db.run(sql.raw(ddl));
			}

			await db.run(
				sql.raw(
					`INSERT INTO organizations(id, name, slug) VALUES ('org-wire', 'Wire Org', 'org-wire')`,
				),
			);
			await db.insert(coreTable(db, osWorkspaces)).values({
				id: "ws-wire",
				organizationId: "org-wire",
				name: "Wire Workspace",
				status: "active",
				visibility: "org",
				ownerUserId: "user-1",
				createdByKind: "user",
				createdById: "user-1",
			});

			// Warm up the lazy batch connection so startup ReadyForQuery is excluded from batch counts.
			await db.batch([db.all(sql`SELECT 1`), db.all(sql`SELECT 1`)]);

			// 1. Blueprint import batch (2 statements -> 1 Sync / 1 ReadyForQuery)
			frontend.length = backend.length = 0;
			const bp = await importOsBlueprint(db, {
				blueprint: {
					id: "bp-wire",
					organizationId: "org-wire",
					name: "Wire Blueprint",
					createdByKind: "user",
					createdById: "user-1",
				},
				revision: {
					id: "bp-rev-1",
					organizationId: "org-wire",
					blueprintId: "bp-wire",
					revision: 1,
					definition: JSON.stringify({ gadgets: [] }),
					createdByKind: "user",
					createdById: "user-1",
				},
			});
			expect(bp.blueprint.id).toBe("bp-wire");
			expect(frontend.filter((t) => t === "E")).toHaveLength(2);
			expect(frontend.filter((t) => t === "S")).toHaveLength(1);
			expect(backend.filter((t) => t === "Z")).toHaveLength(1);

			// 2. Gadget revision batch (FOR UPDATE lock + CTE write -> 1 Sync / 1 ReadyForQuery)
			await createOsGadget(db, {
				id: "gad-wire",
				organizationId: "org-wire",
				workspaceId: "ws-wire",
				name: "Wire Gadget",
				createdByKind: "user",
				createdById: "user-1",
			});
			frontend.length = backend.length = 0;
			const rev = await createOsGadgetRevision(db, {
				organizationId: "org-wire",
				gadgetId: "gad-wire",
				id: "gad-rev-1",
				expectedRevision: 0,
				manifest: JSON.stringify({ entry: "tedix:runtime/v1", config: {} }),
				createdByKind: "user",
				createdById: "user-1",
			});
			expect(rev.ok).toBe(true);
			expect(frontend.filter((t) => t === "E")).toHaveLength(2);
			expect(frontend.filter((t) => t === "S")).toHaveLength(1);
			expect(backend.filter((t) => t === "Z")).toHaveLength(1);

			// 3. Workspace feed projection batch (cursor read + 4-statement write batch = 2 Sync / 2 ReadyForQuery)
			frontend.length = backend.length = 0;
			const applied = await applyWorkspaceChangeEvents(
				db,
				[
					{
						organizationId: "org-wire",
						workspaceId: "ws-wire",
						seq: 1,
						kind: "output",
						id: "out-wire",
						revision: 1,
						actor: { kind: "user", id: "user-1" },
						changeRecordId: "out-rev-1",
						at: "2026-11-28T18:00:00.000Z",
						summary: {
							title: "Wire Doc",
							outputKind: "document",
							status: "active",
							createdBy: { kind: "user", id: "user-1" },
							createdAt: "2026-11-28T18:00:00.000Z",
						},
					},
				],
				{ appliedAt: "2026-11-28T18:00:01.000Z" },
			);
			expect(applied.applied).toBe(1);
			expect(frontend.filter((t) => t === "S")).toHaveLength(2);
			expect(backend.filter((t) => t === "Z")).toHaveLength(2);
			expect(frontend.filter((t) => t === "E").length).toBeGreaterThanOrEqual(
				4,
			);
		} finally {
			await core?.close();
			for (const socket of sockets) socket.destroy();
			if (proxy.listening)
				await new Promise<void>((resolve, reject) =>
					proxy.close((error) => (error ? reject(error) : resolve())),
				);
			try {
				await admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
			} finally {
				await admin.end();
			}
		}
	},
	30000,
);
