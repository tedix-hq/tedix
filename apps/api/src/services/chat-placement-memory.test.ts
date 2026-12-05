import { DatabaseSync } from "node:sqlite";
import { createDbClient } from "@tedix/db/client";
import { tedis } from "@tedix/db/schema/tedis";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";
import { recordChatPlacementLesson } from "./chat-placement-memory";

function context(rows: string) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(schemaDdl({ foreignKeys: false }, tedis));
	sqlite.exec(rows);
	return {
		db: createDbClient(createD1Facade(sqlite)),
		headers: new Headers(),
		env: {},
	} as unknown as BaseContext;
}

const input = {
	organizationId: "org-1",
	userId: "robin",
	outcome: "declined" as const,
	fromName: "Private",
	toName: "Engineering",
	reason: "This looks like Engineering work: the runner rollout.",
};

it("keeps a declined proposal as a private fact of the person's own tedi", async () => {
	const learn = vi.fn(async () => ({}));
	const ctx = context(`
		INSERT INTO tedis (id, organization_id, name, slug, status, scope, owner_user_id)
		VALUES ('tedi-robin', 'org-1', 'robin', 'robin', 'active', 'personal', 'robin'),
			('tedi-sam', 'org-1', 'sam', 'sam', 'active', 'personal', 'sam');`);
	expect(await recordChatPlacementLesson(ctx, input, learn)).toBe(true);
	expect(learn).toHaveBeenCalledTimes(1);
	expect(learn.mock.calls[0]?.[1]).toMatchObject({
		tediId: "tedi-robin",
		visibility: "private",
		reviewStatus: "confirmed",
		content: expect.stringContaining("declined a proposal"),
	});
	expect(learn.mock.calls[0]?.[1].content).toContain("the runner rollout");
});

it("writes nothing without a personal tedi and never fails the move it follows", async () => {
	const none = vi.fn(async () => ({}));
	expect(await recordChatPlacementLesson(context(""), input, none)).toBe(false);
	expect(none).not.toHaveBeenCalled();
	const ctx = context(`
		INSERT INTO tedis (id, organization_id, name, slug, status, scope, owner_user_id)
		VALUES ('tedi-robin', 'org-1', 'robin', 'robin', 'active', 'personal', 'robin');`);
	const failing = vi.fn(async () => {
		throw new Error("memory unavailable");
	});
	expect(await recordChatPlacementLesson(ctx, input, failing)).toBe(false);
});
