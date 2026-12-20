import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { createDbQueryClient, type DbQueryClient } from "../query-client";
import { osWorkspaces } from "../schema/os-workspaces";
import { organizationMembers } from "../schema/organization-members";
import {
	osShareLinkInvitees,
	osShareSkillReadGrants,
} from "../schema/os-shares";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	createOsApprovalRule,
	findEnabledOsApprovalRuleByScope,
	getOrganizationApprovalPolicy,
	setOsApprovalRuleEnabled,
} from "./os-approval-rules";
import {
	addOsShareLinkInvitee,
	consumeOsShareEmailCode,
	getLiveOsShareSession,
	isOsShareLinkInvitee,
	listOsShareSessionPeople,
	removeOsShareLinkInvitee,
	reserveOsShareEmailCode,
} from "./os-share-guests";
import {
	createOsShareLink,
	createOsShareSession,
	deleteOsShareLink,
	listOsShareResourceIdsWithActiveLinks,
	restrictOsShareLink,
	revokeOsShareLink,
	setOsShareSkillReadGrants,
	updateOsShareLinkSettings,
} from "./os-shares";
import { listGadgetDependents } from "./output-workspace-dependents";
import { loadOsWorkspacePermissionRows } from "./os-collaborators/permission-graph";
import {
	listTedixPeople,
	listOsWorkspaceOrganizationMemberRoles,
} from "./os-collaborators/people";
import {
	grantOsWorkspaceAccess,
	severOsWorkspaceUserAccess,
} from "./os-collaborators/access-grants";
import {
	createOrReuseOsWorkspaceDefaultShareLink,
	getActiveOsWorkspaceShareLinkByKeyHash,
	revokeOsWorkspaceShareLink,
} from "./os-collaborators/share-links";

const at = "2026-11-20T12:00:00.000Z";
const expiresAt = "2026-11-21T12:00:00.000Z";
const email = "person@example.test";
const workspace = { organizationId: "org", workspaceId: "workspace", now: at };
const missingIds = Array.from(
	{ length: 300 },
	(_, index) => `missing-${index}`,
);
const seedOrganizations =
	"INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'),('other','Other','other')";

for (const store of ["d1", "postgres"] as const) {
	describe(`share and approval core store: ${store}`, () => {
		let db: DbQueryClient;
		let close: (() => Promise<void>) | undefined;
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				sqlite.exec(seedOrganizations);
				db = createDbQueryClient(
					createD1Facade(sqlite, { maxBoundParams: 100 }),
				);
			} else {
				const fixture = await createMigratedPostgres();
				db = fixture.db;
				close = fixture.close;
				await fixture.engine.exec(seedOrganizations);
			}
			await db.insert(coreTable(db, osWorkspaces)).values({
				id: workspace.workspaceId,
				organizationId: workspace.organizationId,
				name: "Shared space",
				createdByKind: "user",
				createdById: "owner",
			});
		}, 30000);
		afterAll(async () => {
			await close?.();
		});

		async function share(
			id: string,
			access: "anyone_with_link" | "invited" = "anyone_with_link",
		) {
			return createOsShareLink(db, {
				id,
				organizationId: "org",
				resourceId: id,
				resourceType: "output",
				tokenHash: `token-${id}`,
				createdByKind: "user",
				createdById: "owner",
				createdAt: at,
				role: "build",
				access,
			});
		}
		async function session(
			linkId: string,
			id: string,
			role: "viewer" | "build" = "build",
		) {
			return createOsShareSession(db, {
				id,
				linkId,
				sessionTokenHash: `session-${id}`,
				verifiedEmail: email,
				createdAt: at,
				lastSeenAt: at,
				expiresAt,
				now: at,
				expectedEffectiveRole: role,
			});
		}

		it("keeps native boolean rules scoped to their organization", async () => {
			const action = {
				actionKind: "connector.write",
				toolSlug: "notes.update",
				verb: "update",
			};
			for (const organizationId of ["org", "other"])
				await createOsApprovalRule(db, {
					...action,
					id: `${organizationId}-rule`,
					organizationId,
					createdAt: at,
					createdByKind: "user",
					createdById: "owner",
				});
			const snapshot = await getOrganizationApprovalPolicy(db, "org");
			expect(snapshot.revision).toBe(1);
			expect(snapshot.rules).toMatchObject([{ id: "org-rule", enabled: true }]);
			await setOsApprovalRuleEnabled(
				db,
				{ organizationId: "org", ruleId: "org-rule" },
				false,
			);
			expect(
				await findEnabledOsApprovalRuleByScope(db, "org", action),
			).toBeUndefined();
			expect(
				await findEnabledOsApprovalRuleByScope(db, "other", action),
			).toMatchObject({ id: "other-rule" });
		});

		it("invalidates existing sessions and refuses stale redemption", async () => {
			await share("tighten");
			await session("tighten", "before");
			expect(await getLiveOsShareSession(db, "before", at)).toBeDefined();
			await restrictOsShareLink(db, {
				organizationId: "org",
				shareLinkId: "tighten",
				maxRole: "viewer",
				reason: "Owner policy",
				now: at,
			});
			expect(await getLiveOsShareSession(db, "before", at)).toBeUndefined();
			expect(await session("tighten", "stale")).toBeUndefined();
			await session("tighten", "narrow", "viewer");
			await revokeOsShareLink(db, {
				organizationId: "other",
				shareLinkId: "tighten",
			});
			expect(await getLiveOsShareSession(db, "narrow", at)).toBeDefined();
			await revokeOsShareLink(db, {
				organizationId: "org",
				shareLinkId: "tighten",
			});
			expect(await getLiveOsShareSession(db, "narrow", at)).toBeUndefined();
			expect(await session("tighten", "revoked", "viewer")).toBeUndefined();
		});

		it("preserves invitee idempotence and link cascades with foreign keys enabled", async () => {
			await share("invite");
			const invite = {
				id: "invitee",
				organizationId: "org",
				shareLinkId: "invite",
				email,
				addedByKind: "user" as const,
				addedById: "owner",
				addedAt: at,
			};
			await addOsShareLinkInvitee(db, invite);
			expect(
				await addOsShareLinkInvitee(db, { ...invite, id: "repeat" }),
			).toMatchObject({ id: "invitee" });
			await removeOsShareLinkInvitee(db, {
				organizationId: "other",
				shareLinkId: "invite",
				inviteeId: "invitee",
			});
			expect(
				await isOsShareLinkInvitee(db, {
					link: { id: "invite", resourceType: "output", resourceId: "invite" },
					userId: "person",
					email: "PERSON@example.test",
				}),
			).toBe(true);
			await session("invite", "cascade");
			const link = { shareLinkId: "invite" };
			await deleteOsShareLink(db, { ...link, organizationId: "other" });
			expect(await getLiveOsShareSession(db, "cascade", at)).toBeDefined();
			await deleteOsShareLink(db, { ...link, organizationId: "org" });
			expect(await getLiveOsShareSession(db, "cascade", at)).toBeUndefined();
			expect(
				await db.select().from(coreTable(db, osShareLinkInvitees)),
			).toEqual([]);
		});

		it("binds large lookup sets and ends sessions when settings narrow", async () => {
			await share("settings");
			await session("settings", "settings-session");
			expect(
				await listOsShareResourceIdsWithActiveLinks(db, {
					organizationId: "org",
					resourceType: "output",
					resourceIds: [...missingIds, "settings"],
				}),
			).toEqual(new Set(["settings"]));
			expect(
				await listOsShareResourceIdsWithActiveLinks(db, {
					organizationId: "other",
					resourceType: "output",
					resourceIds: ["settings"],
				}),
			).toEqual(new Set());
			expect(
				(
					await listOsShareSessionPeople(db, {
						organizationId: "org",
						sessionIds: [...missingIds, "settings-session"],
					})
				).get("settings-session"),
			).toEqual({ email, name: null });
			expect(
				await listOsShareSessionPeople(db, {
					organizationId: "other",
					sessionIds: ["settings-session"],
				}),
			).toEqual(new Map());
			await updateOsShareLinkSettings(db, {
				organizationId: "org",
				shareLinkId: "settings",
				set: { disabledAt: at },
				endSessions: true,
				now: at,
			});
			expect(
				await getLiveOsShareSession(db, "settings-session", at),
			).toBeUndefined();
			expect(await session("settings", "disabled")).toBeUndefined();
		});

		it("reserves email challenges and consumes a matching code only once", async () => {
			await share("email", "invited");
			const reserve = (id: string) =>
				reserveOsShareEmailCode(db, {
					id,
					shareLinkId: "email",
					email,
					codeHash: "hash",
					ipHash: "ip",
					createdAt: at,
					expiresAt,
					windowStart: "2026-11-20T11:00:00.000Z",
				});
			for (const id of ["first", "second", "third"]) {
				expect(await reserve(id)).toBe(true);
			}
			expect(await reserve("fourth")).toBe(false);
			const guess = {
				linkId: "email",
				email,
				codeHash: "hash",
				now: at,
			};
			expect(
				await consumeOsShareEmailCode(db, { ...guess, codeHash: "wrong" }),
			).toBe(false);
			expect(await consumeOsShareEmailCode(db, guess)).toBe(true);
			expect(await consumeOsShareEmailCode(db, guess)).toBe(false);
		});

		it("redeems a new key on the existing default link until revocation", async () => {
			const linkParams = {
				...workspace,
				creatorUserId: "owner",
				role: "use" as const,
			};
			await createOrReuseOsWorkspaceDefaultShareLink(db, {
				...linkParams,
				id: "default-1",
				keyHash: "key-1",
			});
			await createOrReuseOsWorkspaceDefaultShareLink(db, {
				...linkParams,
				id: "default-2",
				keyHash: "key-2",
			});
			const key = { workspaceId: workspace.workspaceId, keyHash: "key-2" };
			expect(
				await getActiveOsWorkspaceShareLinkByKeyHash(db, key),
			).toMatchObject({ id: "default-1" });
			expect(
				await getActiveOsWorkspaceShareLinkByKeyHash(db, {
					...key,
					keyHash: "unknown",
				}),
			).toBeUndefined();
			await revokeOsWorkspaceShareLink(db, {
				...workspace,
				linkId: "default-1",
				keepEdges: [],
			});
			expect(
				await getActiveOsWorkspaceShareLinkByKeyHash(db, key),
			).toBeUndefined();
		});

		it("scopes bulk collaborator grants and rolls back a failed edge insert", async () => {
			const edge = {
				targetEmail: null,
				targetName: null,
				kind: "user" as const,
				sharerUserId: "owner",
				role: "build" as const,
			};
			const bulk = Array.from({ length: 30 }, (_, index) => ({
				...edge,
				targetUserId: `bulk-${index}`,
			}));
			await grantOsWorkspaceAccess(db, {
				...workspace,
				edges: [...bulk, { ...bulk[0]!, role: "use" }],
			});
			const foreign = { ...workspace, organizationId: "other" };
			expect((await loadOsWorkspacePermissionRows(db, foreign)).edges).toEqual(
				[],
			);
			const sever = { targetUserId: "bulk-0", keepEdges: [] };
			await severOsWorkspaceUserAccess(db, { ...foreign, ...sever });
			const before = await loadOsWorkspacePermissionRows(db, workspace);
			const firstEdge = before.edges.find(
				(row) => row.targetUserId === "bulk-0",
			);
			expect(before.edges).toHaveLength(30);
			expect(firstEdge?.role).toBe("use");
			const uuid = vi
				.spyOn(crypto, "randomUUID")
				.mockReturnValue(firstEdge!.id as ReturnType<typeof crypto.randomUUID>);
			try {
				await expect(
					grantOsWorkspaceAccess(db, {
						...workspace,
						edges: [{ ...edge, targetUserId: "rollback" }],
					}),
				).rejects.toThrow();
			} finally {
				uuid.mockRestore();
			}
			expect(
				(await loadOsWorkspacePermissionRows(db, workspace)).collaborators.some(
					(row) => row.userId === "rollback",
				),
			).toBe(false);
			await severOsWorkspaceUserAccess(db, { ...workspace, ...sever });
			expect(
				(await loadOsWorkspacePermissionRows(db, workspace)).edges,
			).not.toContainEqual(expect.objectContaining({ targetUserId: "bulk-0" }));
		});

		it("binds large people lookups without leaking member roles across organizations", async () => {
			await db.insert(coreTable(db, organizationMembers)).values({
				id: "person-member",
				organizationId: "org",
				descopeUserId: "person",
				email,
				name: "Person",
				role: "member",
			});
			const ids = [...missingIds, "person"];
			expect((await listTedixPeople(db, ids)).map((row) => row.userId)).toEqual(
				["person"],
			);
			expect(
				await listOsWorkspaceOrganizationMemberRoles(db, {
					organizationId: "org",
					userIds: ids,
				}),
			).toEqual([{ userId: "person", role: "member" }]);
			expect(
				await listOsWorkspaceOrganizationMemberRoles(db, {
					organizationId: "other",
					userIds: ids,
				}),
			).toEqual([]);
		});

		it("replaces a large skill-grant set and keeps the last duplicate approval", async () => {
			await share("skills");
			const scope = { organizationId: "org", shareLinkId: "skills" };
			const grants = Array.from({ length: 30 }, (_, index) => ({
				...scope,
				id: `grant-${index}`,
				revisionId: "revision",
				slot: `slot-${index}`,
				workspaceId: "workspace",
				gadgetId: "gadget",
				resourceId: `resource-${index}`,
				providerResourceId: `provider-${index}`,
				approvedByUserId: "owner",
				approvedAt: at,
			}));
			await setOsShareSkillReadGrants(db, scope, [
				...grants,
				{ ...grants[0]!, id: "duplicate-grant", resourceId: "replacement" },
			]);
			const readGrants = () =>
				db.select().from(coreTable(db, osShareSkillReadGrants));
			const rows = await readGrants();
			expect(rows).toHaveLength(30);
			expect(rows.find((row) => row.slot === "slot-0")?.resourceId).toBe(
				"replacement",
			);
			const grantDependent = expect.objectContaining({
				key: "grants:skill-read",
				label: "Has 30 skill read grants for shared links",
				blocksArchive: true,
			});
			expect(await listGadgetDependents(db, "org", "gadget")).toContainEqual(
				grantDependent,
			);
			expect(
				await listGadgetDependents(db, "org", "gadget", 0),
			).not.toContainEqual(
				expect.objectContaining({ key: "grants:skill-read" }),
			);
			expect(await listGadgetDependents(db, "other", "gadget")).toEqual([]);
			await setOsShareSkillReadGrants(db, scope, []);
			expect(
				(await readGrants()).filter((row) => row.revokedAt === null),
			).toEqual([]);
		});
	});
}
