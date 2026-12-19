import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbClient } from "../../client";
import { createMigratedPostgres } from "../../test/test-postgres";
import { endExternalAgentSession } from "./knowledge-lifecycle";
import {
	getOwnerUserExternalAgentPrincipal,
	resolveOwnerHostSession,
} from "./owner-host-sessions";
import {
	createExternalAgentPrincipal,
	setExternalAgentPrincipalStatus,
} from "./principals";
import { getExternalAgentPrincipalByCredential } from "./principal-reads";
import { openExternalAgentSession } from "./sessions";

const ORG = "00000000-0000-4000-8000-000000000001";
const OTHER_ORG = "00000000-0000-4000-8000-000000000002";
const OWNER = "user-owner-example";
const OTHER_USER = "user-other-example";
const NOW = "2026-10-07T00:00:00.000Z";

async function fixture(): Promise<DbClient> {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`INSERT INTO organizations (id,name,slug) VALUES
		('${ORG}','Example','example'),('${OTHER_ORG}','Other','other')`);
	return db;
}

async function ownerPrincipal(
	db: DbClient,
	options: { organizationId?: string; userId?: string; id?: string } = {},
) {
	return createExternalAgentPrincipal(db, {
		id: options.id ?? "00000000-0000-4000-8000-000000000010",
		organizationId: options.organizationId ?? ORG,
		key: `owner-host-${options.userId ?? OWNER}`,
		displayName: "Plugin hosts of owner",
		credentialBindingType: "owner_user",
		credentialBindingId: options.userId ?? OWNER,
		createdByType: "user",
		createdById: options.userId ?? OWNER,
		createdAt: NOW,
	});
}

async function session(
	db: DbClient,
	principalId: string,
	options: { id?: string; organizationId?: string; key?: string } = {},
) {
	return openExternalAgentSession(db, {
		id: options.id ?? "00000000-0000-4000-8000-000000000020",
		organizationId: options.organizationId ?? ORG,
		principalId,
		externalSessionKey: options.key ?? "claude-desktop:thread-1",
		harness: "claude-desktop",
		harnessVersion: "1.0.0",
		modelProvider: "anthropic",
		modelId: "claude-example",
		modelVersion: "2026-10-01",
		identitySource: "explicit",
		creditEligible: false,
		metadata: { ownerBound: true, source: "mcp-plugin" },
		startedAt: NOW,
	});
}

describe("owner-host session resolution", () => {
	it("resolves an active owner-host session for its owning user", async () => {
		const db = await fixture();
		const principal = await ownerPrincipal(db);
		const opened = await session(db, principal.id);
		expect(opened.creditEligible).toBe(false);

		const resolved = await resolveOwnerHostSession(db, {
			organizationId: ORG,
			userId: OWNER,
			sessionId: opened.id,
		});
		expect(resolved?.principal).toMatchObject({
			id: principal.id,
			credentialBindingType: "owner_user",
			credentialBindingId: OWNER,
			status: "active",
		});
		expect(resolved?.session).toMatchObject({
			id: opened.id,
			principalId: principal.id,
			externalSessionKey: "claude-desktop:thread-1",
			creditEligible: false,
			metadata: { ownerBound: true, source: "mcp-plugin" },
		});
		expect(
			await resolveOwnerHostSession(db, {
				organizationId: ORG,
				userId: OWNER,
				externalSessionKey: opened.externalSessionKey,
			}),
		).toMatchObject({ session: { id: opened.id } });
		expect(
			await getOwnerUserExternalAgentPrincipal(db, {
				organizationId: ORG,
				userId: OWNER,
			}),
		).toMatchObject({ id: principal.id });
	});

	it("finds a chat's hook-opened session by its unsuffixed key, newest first", async () => {
		const db = await fixture();
		const principal = await ownerPrincipal(db);
		const chat = "codex:chat-1:owner-host";
		const resolve = (chatSessionKey: string, userId = OWNER) =>
			resolveOwnerHostSession(db, {
				organizationId: ORG,
				userId,
				chatSessionKey,
			});
		await session(db, principal.id, {
			id: "00000000-0000-4000-8000-000000000030",
			key: `${chat}:aaaaaaaaaaaa`,
		});
		expect((await resolve(chat))?.session.id).toBe(
			"00000000-0000-4000-8000-000000000030",
		);
		await session(db, principal.id, {
			id: "00000000-0000-4000-8000-000000000031",
			key: "codex:chat-10:owner-host:bbbbbbbbbbbb",
		});
		expect((await resolve(chat))?.session.id).toBe(
			"00000000-0000-4000-8000-000000000030",
		);
		expect(await resolve("codex:chat-1:owner-hos")).toBeNull();
		expect(await resolve(chat, OTHER_USER)).toBeNull();
	});

	it("rejects another user's session", async () => {
		const db = await fixture();
		const principal = await ownerPrincipal(db);
		const opened = await session(db, principal.id);
		expect(
			await resolveOwnerHostSession(db, {
				organizationId: ORG,
				userId: OTHER_USER,
				sessionId: opened.id,
			}),
		).toBeNull();
	});

	it("rejects the session from another organization", async () => {
		const db = await fixture();
		const principal = await ownerPrincipal(db);
		const opened = await session(db, principal.id);
		await ownerPrincipal(db, {
			organizationId: OTHER_ORG,
			id: "00000000-0000-4000-8000-000000000011",
		});
		expect(
			await resolveOwnerHostSession(db, {
				organizationId: OTHER_ORG,
				userId: OWNER,
				sessionId: opened.id,
			}),
		).toBeNull();
	});

	it("rejects an ended session and a suspended principal", async () => {
		const db = await fixture();
		const principal = await ownerPrincipal(db);
		const ended = await session(db, principal.id);
		await endExternalAgentSession(db, {
			organizationId: ORG,
			principalId: principal.id,
			sessionId: ended.id,
			endedAt: NOW,
			zeroWorkDisposition: { idempotencyKey: "end-1", reason: "done" },
		});
		expect(
			await resolveOwnerHostSession(db, {
				organizationId: ORG,
				userId: OWNER,
				sessionId: ended.id,
			}),
		).toBeNull();

		const live = await session(db, principal.id, {
			id: "00000000-0000-4000-8000-000000000021",
			key: "claude-desktop:thread-2",
		});
		await setExternalAgentPrincipalStatus(db, {
			organizationId: ORG,
			principalId: principal.id,
			status: "suspended",
			updatedAt: NOW,
		});
		expect(
			await resolveOwnerHostSession(db, {
				organizationId: ORG,
				userId: OWNER,
				sessionId: live.id,
			}),
		).toBeNull();
	});

	it("never resolves an api_key principal even when its binding id matches", async () => {
		const db = await fixture();
		const machine = await createExternalAgentPrincipal(db, {
			id: "00000000-0000-4000-8000-000000000012",
			organizationId: ORG,
			key: "codex-primary",
			displayName: "Codex primary",
			credentialBindingType: "api_key",
			credentialBindingId: OWNER,
			createdByType: "user",
			createdById: OWNER,
			createdAt: NOW,
		});
		const opened = await session(db, machine.id);
		expect(
			await resolveOwnerHostSession(db, {
				organizationId: ORG,
				userId: OWNER,
				sessionId: opened.id,
			}),
		).toBeNull();
	});

	it("keeps owner_user bindings out of machine-credential lookup", async () => {
		const db = await fixture();
		await ownerPrincipal(db);
		expect(
			await getExternalAgentPrincipalByCredential(db, {
				organizationId: ORG,
				credentialBindingId: OWNER,
			}),
		).toBeNull();
	});
});
