import { afterEach, describe, expect, it } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { createMigratedPostgres } from "../test/test-postgres";
import { organizations } from "../schema/organizations";
import { personalAgentSessions } from "../schema/personal-agent-sessions";
import {
	claimPersonalAgentOAuthProof,
	consumePersonalAgentClientRate,
	continuePersonalAgentSession,
} from "./personal-agent-sessions";

let close: (() => void | Promise<void>) | undefined;
afterEach(async () => {
	await close?.();
	close = undefined;
});
async function fixture() {
	const fixture = await createMigratedPostgres();
	close = fixture.close;
	await fixture.db.insert(coreTable(fixture.db, organizations)).values([
		{ id: "org-example", name: "Example", slug: "example" },
		{ id: "other-org", name: "Other", slug: "other" },
	]);
	return { db: fixture.db };
}
const session = {
	organizationId: "org-example",
	clientId: "https://agent.example/client.json",
	sessionId: "session-1",
	userId: "user-1",
	version: "1.0",
	now: 1_800_000_000_000,
};

describe("personal agent sessions", () => {
	it("claims each OAuth proof once until expiry, within its organization", async () => {
		const { db } = await fixture();
		const claim = {
			organizationId: "org-example",
			digest: "proof",
			now: 100,
			expiresAt: 200,
		};
		expect(await claimPersonalAgentOAuthProof(db, claim)).toBe(true);
		expect(
			await claimPersonalAgentOAuthProof(db, { ...claim, expiresAt: 300 }),
		).toBe(false);
		expect(
			await claimPersonalAgentOAuthProof(db, {
				...claim,
				organizationId: "other-org",
			}),
		).toBe(true);
		expect(await claimPersonalAgentOAuthProof(db, { ...claim, now: 200 })).toBe(
			false,
		);
		expect(
			await claimPersonalAgentOAuthProof(db, {
				...claim,
				now: 200,
				expiresAt: 300,
			}),
		).toBe(true);
	});
	it("starts once, continues, and permits multiple Sessions per user", async () => {
		const { db } = await fixture();
		expect(await continuePersonalAgentSession(db, session)).toBe("started");
		expect(await continuePersonalAgentSession(db, session)).toBe("accepted");
		expect(
			await continuePersonalAgentSession(db, {
				...session,
				sessionId: "session-2",
			}),
		).toBe("started");
	});
	it("retains ended tombstones and isolates organizations, clients and users", async () => {
		const { db } = await fixture();
		const { now, ...identity } = session;
		await db.insert(coreTable(db, personalAgentSessions)).values({
			...identity,
			createdAt: now,
			endedAt: now,
		});
		expect(await continuePersonalAgentSession(db, session)).toBe(
			"session_ended",
		);
		for (const scope of [
			{ organizationId: "other-org" },
			{ clientId: "https://other.example/agent.json" },
			{ userId: "other-user" },
		]) {
			expect(
				await continuePersonalAgentSession(db, { ...session, ...scope }),
			).toBe("started");
		}
		expect(await continuePersonalAgentSession(db, session)).toBe(
			"session_ended",
		);
	});
	it("rejects an agent or version change within the same Session", async () => {
		const { db } = await fixture();
		await continuePersonalAgentSession(db, session);
		expect(
			await continuePersonalAgentSession(db, {
				...session,
				agentId: "new-agent",
			}),
		).toBe("invalid_session");
		expect(
			await continuePersonalAgentSession(db, { ...session, version: "1.1" }),
		).toBe("invalid_session");
		expect(await continuePersonalAgentSession(db, session)).toBe("accepted");
	});
	it("counts requests across Sessions and resets only at the next minute", async () => {
		const { db } = await fixture();
		const request = {
			organizationId: session.organizationId,
			clientId: session.clientId,
			now: session.now,
			limit: 2,
		};
		expect(await consumePersonalAgentClientRate(db, request)).toBe(true);
		expect(await consumePersonalAgentClientRate(db, request)).toBe(true);
		expect(await consumePersonalAgentClientRate(db, request)).toBe(false);
		expect(
			await consumePersonalAgentClientRate(db, {
				...request,
				organizationId: "other-org",
			}),
		).toBe(true);
		expect(
			await consumePersonalAgentClientRate(db, {
				...request,
				now: request.now + 60_000,
			}),
		).toBe(true);
	});
});
