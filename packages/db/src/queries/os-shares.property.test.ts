import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../test/test-postgres";
import {
	createOsShareLink,
	createOsShareSession,
	getOsShareLinkByTokenHash,
	restrictOsShareLink,
	revokeOsShareLink,
	updateOsShareLinkSettings,
} from "./os-shares";
import { osShareSessions } from "../schema-pg/tables/workspaces";

const roles = ["viewer", "use", "edit", "build"] as const;
const actions = [
	"grant",
	"narrow",
	"revoke",
	"disable",
	"undo",
	"redeem",
] as const;
const operation = fc.record({
	action: fc.constantFrom(...actions),
	role: fc.integer({ min: 0, max: 3 }),
	foreign: fc.boolean(),
});
type Operation = {
	action: (typeof actions)[number];
	role: number;
	foreign: boolean;
};
const now = "2026-01-01T00:00:00.000Z";
let db: DbClient;
let engine: PostgresTestEngine;
let close: (() => Promise<void>) | undefined;
beforeAll(async () => {
	({ db, engine, close } = await createMigratedPostgres());
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org-example','Example','org-example'),('org-other','Other','org-other')",
	);
	await engine.exec(
		"INSERT INTO organization_members (id, organization_id, user_id, email, role, status) VALUES ('share-owner','org-example','owner','owner@example.test','owner','active')",
	);
}, 30_000);
afterAll(async () => {
	await close?.();
});

async function runSequence(
	resourceType: "workspace" | "output",
	operations: Operation[],
) {
	// Each sequence starts from an empty link table; sessions cascade.
	await engine.exec("DELETE FROM os_share_links");
	const model: {
		exists: boolean;
		ceiling: number;
		revoked: boolean;
		disabled: boolean;
		sessions: Map<string, boolean>;
	} = {
		exists: false,
		ceiling: 3,
		revoked: false,
		disabled: false,
		sessions: new Map(),
	};
	for (const [index, op] of operations.entries()) {
		const scope = {
			organizationId: op.foreign ? "org-other" : "org-example",
			shareLinkId: "share",
		};
		const owned = model.exists && !op.foreign;
		if (op.action === "grant") {
			// Grant is creation, not a way to resurrect a revoked capability.
			if (!model.exists) {
				await createOsShareLink(db, {
					id: "share",
					organizationId: "org-example",
					resourceType,
					resourceId: "resource",
					tokenHash: "share-hash",
					role: "build",
					createdByKind: "user",
					createdById: "owner",
					createdAt: now,
				});
				model.exists = true;
			}
		} else if (op.action === "narrow") {
			// A policy may tighten a retained revoked row; it must stay revoked.
			const allowed = owned && op.role <= model.ceiling;
			const result = await restrictOsShareLink(db, {
				...scope,
				maxRole: roles[op.role]!,
				reason: "Policy restriction",
				now,
			});
			expect(Boolean(result)).toBe(allowed);
			if (allowed) {
				if (op.role < model.ceiling)
					for (const id of model.sessions.keys()) model.sessions.set(id, false);
				model.ceiling = op.role;
			}
		} else if (op.action === "revoke") {
			expect(Boolean(await revokeOsShareLink(db, scope))).toBe(owned);
			if (owned) {
				model.revoked = true;
				for (const id of model.sessions.keys()) model.sessions.set(id, false);
			}
		} else if (op.action === "disable" || op.action === "undo") {
			const disabled = op.action === "disable";
			const allowed = owned && !model.revoked;
			const result = await updateOsShareLinkSettings(db, {
				...scope,
				set: { disabledAt: disabled ? now : null },
				endSessions: disabled,
				now,
			});
			expect(Boolean(result)).toBe(allowed);
			if (allowed) {
				model.disabled = disabled;
				if (disabled)
					for (const id of model.sessions.keys()) model.sessions.set(id, false);
			}
		} else {
			// Session minting takes a capability, not an organization selector.
			const allowed =
				model.exists &&
				!model.revoked &&
				!model.disabled &&
				op.role === model.ceiling;
			const id = `session-${index}`;
			const result = await createOsShareSession(db, {
				id,
				sessionTokenHash: id,
				linkId: "share",
				expectedEffectiveRole: roles[op.role]!,
				createdAt: now,
				lastSeenAt: now,
				expiresAt: "2099-01-01T00:00:00.000Z",
				now,
			});
			expect(Boolean(result)).toBe(allowed);
			if (allowed) model.sessions.set(id, true);
		}
		const share = await getOsShareLinkByTokenHash(db, "share-hash");
		expect(Boolean(share)).toBe(model.exists);
		if (share) {
			expect(share.policyMaxRole ?? "build").toBe(roles[model.ceiling]);
			expect(Boolean(share.revokedAt)).toBe(model.revoked);
			expect(Boolean(share.disabledAt)).toBe(model.disabled);
		}
		const sessions = await db.select().from(osShareSessions);
		expect(sessions).toHaveLength(model.sessions.size);
		for (const session of sessions)
			expect(session.revokedAt === null).toBe(model.sessions.get(session.id));
	}
}

describe("workspace and file sharing sequences", () => {
	it("never restores stale access after narrowing, revocation or undo", async () => {
		const op = (
			action: Operation["action"],
			role = 3,
			foreign = false,
		): Operation => ({ action, role, foreign });
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom("workspace", "output"),
				fc.array(operation, { minLength: 1, maxLength: 30 }),
				runSequence,
			),
			{
				seed: 20261113,
				numRuns: 100,
				examples: [
					[
						"workspace",
						[
							op("grant"),
							op("redeem"),
							op("narrow", 0),
							op("redeem", 3),
							op("redeem", 0),
							op("disable"),
							op("undo"),
							op("redeem", 0),
							op("revoke"),
							op("undo"),
							op("redeem", 0),
						],
					],
					[
						"output",
						[
							op("grant"),
							op("narrow", 1),
							op("narrow", 3),
							op("narrow", 0, true),
							op("revoke", 0, true),
							op("redeem", 1),
						],
					],
				],
			},
		);
	});
});
