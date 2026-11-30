import { describe, expect, it } from "vite-plus/test";
import type { DbClient } from "@tedix/db/client";
import {
	delegationSessionScopeKey,
	readConversationSessionPolicyLayer,
} from "./session-policy";

const row = (scopeKey: string, expiresAt: string | null) => ({
	id: `org:conv:${scopeKey}`,
	organizationId: "org",
	conversationId: "conv",
	scopeKey,
	effect: "allow" as const,
	grantedByType: "user" as const,
	grantedById: "u1",
	reason: null,
	createdAt: "2026-01-01T00:00:00.000Z",
	expiresAt,
});

// The db is never touched when projected rows are supplied.
const db = {} as DbClient;
const base = {
	organizationId: "org",
	conversationId: "conv",
	targetTediId: "tedi-a",
};

describe("readConversationSessionPolicyLayer with projected rows", () => {
	it("allows only the exact target", async () => {
		const projectedPolicies = [row(delegationSessionScopeKey("tedi-a"), null)];
		expect(
			await readConversationSessionPolicyLayer(db, {
				...base,
				projectedPolicies,
			}),
		).toMatchObject({ effect: "allow" });
		expect(
			await readConversationSessionPolicyLayer(db, {
				...base,
				targetTediId: "tedi-b",
				projectedPolicies,
			}),
		).toBeNull();
	});

	it("ignores an expired row", async () => {
		const projectedPolicies = [
			row(delegationSessionScopeKey("tedi-a"), "2020-01-01T00:00:00.000Z"),
		];
		expect(
			await readConversationSessionPolicyLayer(db, {
				...base,
				projectedPolicies,
			}),
		).toBeNull();
	});
});
