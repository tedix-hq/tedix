/**
 * A tedi's core memory through the API, called the way the tedi runtime
 * calls it (trusted service binding with exactly
 * `TEDI_RUNTIME_SERVICE_BINDING_SCOPES`) and the way a signed-in person does.
 */

import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import {
	TEDI_CORE_MEMORY_LIMIT,
	TEDI_MEMORY_SCOPE,
} from "@tedix/api-contract/schemas/tedi-memory";
import { createDbClient } from "@tedix/db/client";
import { listTediMemoryDocumentPage } from "@tedix/db/queries/tedi-memory/transfer";
import {
	executeOwnedTediMemory,
	executeTediMemoryMove,
} from "@tedix/db/queries/tedi-memory-owner";
import { tenantStoreMigrations } from "@tedix/db/tenant-store/migrations";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { describe, expect, it } from "vite-plus/test";
import { migratedCoreFixture } from "../../../test/core-postgres";
import { installOrganizationLogFixture } from "../../../test/organization-log-fixture";
import { TEDI_RUNTIME_SERVICE_BINDING_SCOPES } from "../../../../tedi-runtime/src/platform-client-factory";
import { getChangeRecord } from "../../services/organization-log";
import type { BaseContext } from "../orpc";
import { tediMemoryContractRouter } from "./tedi-memory";

const ORG = "00000000-0000-4000-8000-000000000401";
const OTHER_ORG = "00000000-0000-4000-8000-000000000402";
const core = { tediId: "mine" };

async function fixture(env: Partial<CloudflareEnv> = {}) {
	const core = await migratedCoreFixture();
	await core.engine
		.exec(`INSERT INTO organizations(id,name,slug) VALUES('${ORG}','Example','example'),('${OTHER_ORG}','Other','other');
		INSERT INTO tedis(id,organization_id,name,slug,status,mcp_capability_profile) VALUES
			('mine','${ORG}','Mine','my-tedi','active','standard'),
			('colleague','${ORG}','Colleague','colleague','active','standard'),
			('elsewhere','${OTHER_ORG}','Elsewhere','elsewhere','active','standard');`);
	installOrganizationLogFixture();
	const base = {
		db: core.db,
		env: { ENVIRONMENT: "test", ...env } as CloudflareEnv,
		url: new URL("https://api.tedix.test/rpc/tediMemory"),
	};
	const runtime = (
		tediId: string,
		organizationId = ORG,
		scopes: readonly string[] = TEDI_RUNTIME_SERVICE_BINDING_SCOPES,
		chat?: string,
	) =>
		createRouterClient(tediMemoryContractRouter, {
			context: {
				...base,
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": organizationId,
					"X-Tedix-Tedi-Id": tediId,
					"X-Tedix-Caller": "brain-bridge",
					"X-Tedix-Caller-Source": "http-platform-client",
					"X-Tedix-Tedi-Scopes": scopes.join(" "),
					...(chat ? { "X-Tedix-Chat-Session": chat } : {}),
				}),
			} as BaseContext,
		});
	const person = (userRole: string, organizationId = ORG) =>
		createRouterClient(tediMemoryContractRouter, {
			context: {
				...base,
				headers: new Headers(),
				organizationId,
				authType: "user",
				userId: `${userRole}-user`,
				userRole,
				user: { sub: `${userRole}-sub` },
			} as BaseContext,
		});
	return {
		engine: core.engine,
		db: base.db,
		runtime,
		person,
		mine: runtime("mine"),
		owner: person("owner"),
	};
}

const edit = (text: string, mode: "replace" | "append" = "replace") => ({
	...core,
	section: "project" as const,
	mode,
	text,
});

describe("tedi memory", () => {
	it("lets a tedi read, replace and add to its own memory, one version per change", async () => {
		const { mine, owner } = await fixture();

		await mine.editCore(edit("Ships on Fridays."));
		await mine.editCore({
			...edit("Reviews go to the reviewer first.", "append"),
			origin: "reflection",
		});
		const text = "Ships on Fridays.\nReviews go to the reviewer first.";
		expect(
			(await mine.readCore(core)).sections.find(({ key }) => key === "project")
				?.text,
		).toBe(text);
		await expect(mine.editCore(edit(text))).resolves.toMatchObject({
			status: "unchanged",
		});

		await expect(owner.listCoreVersions(core)).resolves.toMatchObject({
			versions: [
				{ version: 2, changedBy: { type: "reflection", id: "mine" } },
				{ version: 1, changedBy: { type: "tedi", id: "mine" } },
			],
		});
	});

	it("refuses an edit over the limit, a secret and pasted output, and changes nothing", async () => {
		const { mine } = await fixture();
		const text = "a".repeat(TEDI_CORE_MEMORY_LIMIT - 10);
		await mine.editCore(edit(text));
		const before = await mine.readCore(core);

		for (const rejectedText of [
			"b".repeat(11),
			"password = hunter2hunter2hunter2",
			"The log said:\n```\n$ bun test\n3 failed\n```",
		])
			await expect(
				mine.editCore({ ...edit(rejectedText), section: "lessons" }),
			).resolves.toMatchObject({ status: "refused" });

		await expect(mine.readCore(core)).resolves.toEqual(before);
	});

	it("keeps a chat's text out of the memory every conversation reads", async () => {
		const { engine, runtime } = await fixture();
		const scopes = TEDI_RUNTIME_SERVICE_BINDING_SCOPES;
		const inChat = runtime("mine", ORG, scopes, "agent:main:chat-0f");
		await expect(inChat.editCore(edit("x"))).resolves.toMatchObject({
			status: "refused",
			memory: { version: 0 },
		});
		await expect(
			inChat.writeNote({ ...core, name: "n", description: "", content: "x" }),
		).resolves.toMatchObject({ status: "refused" });
		// A personal tedi talks to its owner alone.
		await engine.exec(
			"UPDATE tedis SET scope = 'personal', owner_user_id = 'ana' WHERE id = 'mine'",
		);
		await expect(inChat.editCore(edit("x"))).resolves.toMatchObject({
			status: "saved",
		});
	});

	it("limits core reads and writes to the calling tedi and organization", async () => {
		const { mine, runtime } = await fixture();
		const colleague = { tediId: "colleague" };
		await expect(mine.readCore(colleague)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			mine.editCore({ ...edit("x"), ...colleague }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const elsewhere = { tediId: "elsewhere" };
		const wrongOrg = runtime(elsewhere.tediId);
		await expect(wrongOrg.readCore(elsewhere)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			wrongOrg.editCore({ ...edit("x"), ...elsewhere }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	it("requires a memory scope for runtime reads and writes", async () => {
		const { runtime } = await fixture();
		const readOnly = runtime(
			"mine",
			ORG,
			TEDI_RUNTIME_SERVICE_BINDING_SCOPES.filter(
				(scope) => scope !== TEDI_MEMORY_SCOPE,
			),
		);
		await expect(runtime("mine", ORG, []).readCore(core)).rejects.toMatchObject(
			{
				code: "FORBIDDEN",
			},
		);
		await expect(readOnly.editCore(edit("x"))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("allows history and restore only for an authorized caller in the same organization", async () => {
		const { mine, owner, person } = await fixture();
		await mine.editCore(edit("First."));
		await mine.editCore(edit("Second."));
		const first = { ...core, version: 1 };
		const outsider = person("owner", OTHER_ORG);

		await expect(mine.listCoreVersions(core)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(mine.restoreCoreVersion(first)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			person("member").restoreCoreVersion(first),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(outsider.listCoreVersions(core)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(outsider.restoreCoreVersion(first)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});

		await owner.restoreCoreVersion(first);
		const { versions } = await owner.listCoreVersions(core);
		expect(versions[0]).toMatchObject({
			version: 3,
			changedBy: { type: "user", id: "owner-user" },
		});
		expect(
			(await mine.readCore(core)).sections.find(({ key }) => key === "project")
				?.text,
		).toBe("First.");
	});

	it("exports both retained note revisions by slug for an authorized caller", async () => {
		const { mine, owner, person } = await fixture();
		const target = { ...core, name: "export" };
		const note = { ...target, description: "Notes" };
		await mine.writeNote({ ...note, content: "First." });
		await mine.writeNote({ ...note, content: "Second." });
		const {
			revisions: [latest, prior],
		} = await owner.listRevisions(target);
		const exported = await owner.exportBundle({ tedi: "my-tedi" });
		const rows = exported.bundle
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line) as { hash: string; revision: number });
		expect(rows.filter((row) => row.revision)).toMatchObject([
			{ revision: 1, hash: prior!.hash },
			{ revision: 2, hash: latest!.hash },
		]);
		await expect(mine.exportBundle({ tedi: "mine" })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			person("owner", OTHER_ORG).exportBundle({ tedi: "my-tedi" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("keeps distinct change records for writing, reviewing and rolling back a note", async () => {
		const { mine, owner, person } = await fixture();
		const target = { ...core, name: "receipt" };
		const note = { ...target, description: "Disposable note" };
		await mine.writeNote({ ...note, content: "Prior content." });
		await mine.writeNote({ ...note, content: "Current content." });
		const {
			revisions: [, prior],
		} = await owner.listRevisions(target);
		const selection = { ...target, revisionId: prior!.revisionId };
		const review = { ...selection, decision: "approve" as const };
		await expect(mine.reviewRevision(review)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			person("owner", OTHER_ORG).rollbackRevision(selection),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			owner.reviewRevision({ ...review, name: "different" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await owner.reviewRevision(review);
		await expect(owner.reviewRevision(review)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await owner.rollbackRevision(selection);

		const {
			revisions: [restored, , reviewed],
		} = await owner.listRevisions(target);
		expect(reviewed).toMatchObject({
			review: "approved",
			reviewedBy: "owner-user",
			provenance: { changeRecordId: prior!.provenance.changeRecordId },
		});
		expect(restored).toMatchObject({
			revision: 3,
			rolledBackFrom: prior!.revisionId,
			hash: prior!.hash,
		});
		expect(await mine.readNote(target)).toMatchObject({
			content: "Prior content.",
		});
		for (const [operation, revision, id] of [
			["write", prior!, prior!.provenance.changeRecordId!],
			["review", reviewed!, reviewed!.reviewChangeRecordId!],
			["rollback", restored!, restored!.provenance.changeRecordId!],
		] as const) {
			expect(await getChangeRecord(ORG, id)).toMatchObject({
				operation,
				outcome: "applied",
				resource: "memory:tedi:mine:note:receipt",
				after: { revisionId: revision.revisionId, hash: revision.hash },
			});
		}
		await expect(
			getChangeRecord(OTHER_ORG, prior!.provenance.changeRecordId!),
		).resolves.toBeNull();
	});

	it("lists and opens only the caller's notes and removes them on request", async () => {
		const { mine, runtime } = await fixture();
		const target = { ...core, name: "deploy-steps" };
		const note = {
			...target,
			description: "How a release goes out, step by step",
			content: "Release from main after the checks pass.",
		};
		await mine.writeNote(note);
		expect((await mine.readCore(core)).notes).toEqual([
			{ name: note.name, description: note.description },
		]);
		const colleague = runtime("colleague");
		await expect(colleague.readNote(target)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(colleague.writeNote(note)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			colleague.readCore({ tediId: "colleague" }),
		).resolves.toMatchObject({ notes: [] });

		await expect(
			mine.writeNote({
				...note,
				content: "token: sk-proj-abcdefghijklmnopqrstuvwxyz012345",
			}),
		).resolves.toMatchObject({ status: "refused" });
		await expect(mine.readNote(target)).resolves.toMatchObject({
			content: note.content,
		});
		await mine.writeNote({ ...note, content: "" });
		await expect(mine.readNote(target)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	it("serves a moved organization from its owner store and refuses writes while it moves", async () => {
		const ownerSqlite = new DatabaseSync(":memory:");
		for (const migration of Object.values(tenantStoreMigrations))
			ownerSqlite.exec(migration);
		const owner = createDbClient(createD1Facade(ownerSqlite));
		const workspaceRuntime = {
			ownedTediMemory: (
				memoryOwner: { organizationId: string },
				_access: unknown,
				tediId: string,
				query: Parameters<typeof executeOwnedTediMemory>[3],
			) =>
				executeOwnedTediMemory(
					owner,
					memoryOwner.organizationId,
					tediId,
					query,
				),
		};
		const { engine, db, mine } = await fixture({
			WORKSPACE_RUNTIME: workspaceRuntime as never,
		});
		await mine.editCore(edit("Ships on Fridays."));
		const project = async () =>
			(await mine.readCore(core)).sections.find(
				(section) => section.key === "project",
			)?.text;

		const claim = "2026-12-12T09:00:00.000Z";
		const sharedRows = () =>
			listTediMemoryDocumentPage(db, { organizationId: ORG, limit: 100 });
		const rows = await sharedRows();
		await engine.exec(
			`INSERT INTO tedi_memory_store_routes VALUES('${ORG}','importing',NULL,'operator:test','${claim}')`,
		);
		await expect(project()).resolves.toBe("Ships on Fridays.");
		await expect(
			mine.editCore(edit("Ships on Thursdays.")),
		).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await executeTediMemoryMove(owner, ORG, {
			kind: "setState",
			state: "importing",
			claim,
		});
		await executeTediMemoryMove(owner, ORG, { kind: "put", rows, claim });
		await executeTediMemoryMove(owner, ORG, {
			kind: "setState",
			state: "owner",
			claim,
		});
		await engine.exec(
			`UPDATE tedi_memory_store_routes SET plane='owner' WHERE organization_id='${ORG}'`,
		);
		await expect(project()).resolves.toBe("Ships on Fridays.");
		await mine.editCore(edit("Ships on Thursdays."));
		await expect(project()).resolves.toBe("Ships on Thursdays.");
		await expect(sharedRows()).resolves.toEqual(rows);
	});
});
