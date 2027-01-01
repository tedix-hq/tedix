import { createRouterClient } from "@orpc/server";
import { inboxUpdateRef } from "@tedix/api-contract/schemas/workspace-unread";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { grantOsWorkspaceAccess } from "@tedix/db/queries/os-collaborators/access-grants";
import { osWorkspaceAccessEdges } from "@tedix/db/schema-pg/tables/workspaces";
import { eq } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import { workspaceTestRequest } from "../../../test/workspace-test-core";
import {
	workspaceClient,
	userContext,
} from "./__tests__/os-workspaces-clients";
import { createEnv } from "./__tests__/os-workspaces-env";
import { prepareWorkspaceChatCorrection } from "./os-workspace-chat-corrections";
import { workspaceUnreadRouter } from "./workspace-unread";

it("delivers one private correction only to a recipient who can open both resources", async () => {
	const env = await createEnv();
	await env.engine.exec(`
		INSERT INTO organization_members (id, organization_id, user_id, email, name, role, status)
		VALUES ('member-2', 'org-1', 'user-2', 'alex@example.test', 'Alex', 'member', 'active');
	`);
	const context = (id: string) => ({
		...userContext({ env, sub: id, userId: id, userRole: "member" }),
		userMembershipKind: "human" as const,
	});
	const inbox = (id: string) =>
		createRouterClient(workspaceUnreadRouter, {
			context: context(id),
			interceptors: [workspaceTestRequest],
		});
	const sender = workspaceClient({ context: context("user-1") });
	const recipient = workspaceClient({ context: context("user-2") });
	const { workspace: chat } = await sender.workspaces.create({
		name: "Survey",
		visibility: "private",
	});
	const { workspace: files } = await sender.workspaces.create({
		name: "Sources",
		visibility: "private",
	});
	const { output } = await sender.outputs.create({
		workspaceId: files.id,
		title: "Current responses",
		kind: "sheet",
	});
	const conversationId = crypto.randomUUID();
	const turnId = crypto.randomUUID();
	Object.assign(env.WORKSPACE_RUNTIME, {
		readTurn: async (scope: { workspaceId: string }, id: string) =>
			scope.workspaceId === chat.id && id === turnId
				? {
						status: "finished",
						text: "There were 60 responses.",
						conversationId,
					}
				: null,
		hasConversation: async () => true,
	});
	const input = { workspaceId: chat.id, turnId, outputId: output.id };
	const note = "The corrected sheet includes two more responses.";
	const send = {
		...input,
		note,
		recipientId: "user-2",
		requestId: crypto.randomUUID(),
	};
	const find = () =>
		sender.conversations.correctionRecipients({ ...input, query: "Alex" });
	const grant = (workspaceId: string) =>
		grantOsWorkspaceAccess(env.db, {
			organizationId: "org-1",
			workspaceId,
			edges: [
				{
					kind: "user",
					targetUserId: "user-2",
					targetEmail: null,
					targetName: null,
					sharerUserId: "user-1",
					role: "build",
				},
			],
			now: new Date().toISOString(),
		});

	await grant(chat.id);
	expect(await find()).toEqual({ people: [] });
	await expect(sender.conversations.sendCorrection(send)).rejects.toMatchObject(
		{ code: "NOT_FOUND" },
	);
	expect((await inbox("user-2").list({})).chatCorrections).toBeUndefined();

	await grant(files.id);
	expect(await find()).toEqual({
		people: [{ id: "user-2", name: "Alex", email: "alex@example.test" }],
	});
	const prepared = await withCoreStore(env, () =>
		prepareWorkspaceChatCorrection(env, {
			...input,
			note,
			conversationId,
			organizationId: "org-1",
			senderSubject: "user-1",
		}),
	);
	const draftId = new URL(
		prepared.form,
		"https://os.example.test",
	).searchParams.get("correctionDraft")!;
	expect(
		await sender.conversations.readCorrectionDraft({ id: draftId }),
	).toEqual({ ...input, note });
	await expect(
		recipient.conversations.readCorrectionDraft({ id: draftId }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	expect((await inbox("user-2").list({})).chatCorrections).toBeUndefined();

	expect(
		await Promise.all([
			sender.conversations.sendCorrection(send),
			sender.conversations.sendCorrection(send),
		]),
	).toEqual([{ delivered: true }, { delivered: true }]);
	const notices = (await inbox("user-2").list({})).chatCorrections ?? [];
	expect(notices).toHaveLength(1);
	const [notice] = notices;
	expect(notice).toMatchObject({
		kind: "chat_correction",
		path: `/chat?correction=${notice!.id}`,
	});
	expect(JSON.stringify(notice)).not.toContain(output.id);
	expect(JSON.stringify(notice)).not.toContain(note);
	expect((await inbox("user-1").list({})).chatCorrections).toBeUndefined();
	await expect(
		sender.conversations.readCorrection({ id: notice!.id }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	const correction = await recipient.conversations.readCorrection({
		id: notice!.id,
	});
	expect(correction).toEqual({
		answer: `/chat?conversation=${encodeURIComponent(`ws:${chat.id}:${conversationId}`)}&message=${turnId}`,
		source: `/outputs/${output.id}`,
		note,
	});
	await inbox("user-2").markInboxUpdatesRead({
		updates: [inboxUpdateRef(notice!)],
	});
	expect(await sender.conversations.sendCorrection(send)).toEqual({
		delivered: true,
	});
	expect((await inbox("user-2").list({})).chatCorrections).toBeUndefined();

	await env.db
		.delete(osWorkspaceAccessEdges)
		.where(eq(osWorkspaceAccessEdges.workspaceId, files.id));
	await expect(
		recipient.conversations.readCorrection({ id: notice!.id }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
});
