import { createRouterClient } from "@orpc/server";
import { withCoreStore } from "@tedix/db/core-store/scope";
import {
	kernelConversations,
	kernelRuntimeRuns,
} from "@tedix/db/schema-pg/tables/kernel";
import { providerInstallations } from "@tedix/db/schema-pg/tables/routing";
import {
	osCollaborationProposals,
	osWorkspaceResources,
} from "@tedix/db/schema-pg/tables/workspaces";
import * as workspaceAccess from "@tedix/db/queries/os-workspace-access/batch-reads";
import * as appDrafts from "@tedix/db/queries/os-workspaces/collaboration-catch-up";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as calendarAccounts from "../../services/calendar-coordinator/credentials";
import { listWorkspaceChatDestinations } from "../../services/workspace-chat-destinations";
import { workspaceFileAction } from "../../services/workspace-file-action";
import { workspaceTestRequest } from "../../../test/workspace-test-core";
import {
	workspaceClient,
	clients,
	userContext,
} from "./__tests__/os-workspaces-clients";
import * as namedVault from "./connections/connection-candidates";
import { workItemsContractRouter } from "./work-items";

describe("workspaces", () => {
	let c: Awaited<ReturnType<typeof clients>>;
	beforeEach(async () => {
		c = await clients();
	});

	it("lists current tasks from a readable document before paging", async () => {
		const organizationId = crypto.randomUUID();
		await c.env.engine.query(
			"INSERT INTO organizations (id, name, slug) VALUES ($1, 'Document tasks', 'document-tasks')",
			[organizationId],
		);
		await c.env.engine.query(
			"INSERT INTO organization_members (id, organization_id, user_id, email, role, status) VALUES ('doc-author', $1, 'user-1', 'author@example.test', 'member', 'active'), ('doc-reader', $1, 'user-2', 'reader@example.test', 'member', 'active')",
			[organizationId],
		);
		const context = userContext({ env: c.env, organizationId });
		const files = workspaceClient({ context });
		const work = createRouterClient(workItemsContractRouter, {
			context,
			interceptors: [workspaceTestRequest],
		});
		const { workspace } = await files.workspaces.create({
			name: "Meeting notes",
			visibility: "private",
		});
		const { output } = await files.outputs.create({
			kind: "document",
			title: "Customer call",
			workspaceId: workspace.id,
		});
		const sourceDocumentId = output.id;
		const importId = crypto.randomUUID();
		const { results } = await work.importTasks({
			importId,
			name: "Customer call",
			workspaceId: workspace.id,
			sourceDocumentId,
			tasks: [
				{
					key: "meeting:one",
					title: "Draft recap",
					ownerId: "user-1",
					dueDate: "2031-06-12",
				},
				{ key: "meeting:two", title: "Check dates", ownerId: null },
			],
		});
		const updated = await work.updateSpecification({
			id: results[0]!.workItemId,
			title: "Send recap for review",
		});
		await work.create({ workspaceId: workspace.id, title: "Unrelated" });
		const filters = { sourceDocumentId, limit: 1 };
		const first = await work.list(filters);
		const second = await work.list({ ...filters, offset: 1 });
		expect(first.pagination).toMatchObject({ total: 2, hasMore: true });
		expect(second.pagination).toMatchObject({ total: 2, hasMore: false });
		expect([...first.data, ...second.data]).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: updated.id,
					title: "Send recap for review",
					accountableOwnerId: "user-1",
					dueDate: "2031-06-12",
				}),
				expect.objectContaining({
					id: results[1]!.workItemId,
					accountableOwnerId: null,
				}),
			]),
		);
		for (const denied of [
			userContext({ env: c.env, organizationId, sub: "user-2" }),
			userContext({ env: c.env, organizationId: "org-2" }),
		]) {
			const reader = createRouterClient(workItemsContractRouter, {
				context: denied,
				interceptors: [workspaceTestRequest],
			});
			await expect(reader.list(filters)).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
		}
		expect(await work.undoTaskImport({ importId })).toMatchObject({
			undone: 2,
		});
		expect(
			await work.list({ ...filters, excludeDisposition: "cancelled" }),
		).toMatchObject({ data: [], pagination: { total: 0 } });
	});

	it("reuses a source-document task across teammates and keeps earlier terms", async () => {
		const organizationId = crypto.randomUUID();
		await c.env.engine.query(
			"INSERT INTO organizations (id, name, slug) VALUES ($1, 'Contract tasks', 'contract-tasks')",
			[organizationId],
		);
		await c.env.engine.query(
			"INSERT INTO organization_members (id, organization_id, user_id, email, role, status) VALUES ('contract-a', $1, 'user-1', 'one@example.test', 'owner', 'active'), ('contract-b', $1, 'user-2', 'two@example.test', 'owner', 'active')",
			[organizationId],
		);
		const owner = (sub: string) =>
			userContext({ env: c.env, organizationId, sub, userRole: "owner" });
		const connect = (context: ReturnType<typeof owner>) =>
			createRouterClient(workItemsContractRouter, {
				context,
				interceptors: [workspaceTestRequest],
			});
		const context = owner("user-1");
		const files = workspaceClient({ context });
		const { workspace } = await files.workspaces.create({
			name: "Contract register",
		});
		const { workspace: privateFiles } = await files.workspaces.create({
			name: "Contracts archive",
			visibility: "private",
		});
		const { output } = await files.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "Fictional printing agreement",
		});
		const { output: privateOutput } = await files.outputs.create({
			workspaceId: privateFiles.id,
			kind: "document",
			title: "Fictional private agreement",
		});
		const first = connect(context);
		const second = connect(owner("user-2"));
		const input = {
			workspaceId: workspace.id,
			sourceDocumentId: output.id,
			sourceDocumentTaskKey: "contract-notice:2031-06-12",
			title: "Review printing agreement",
			dueDate: "2031-04-12",
			accountableOwnerType: "user" as const,
			accountableOwnerId: "user-2",
		};
		const [task, retry] = await Promise.all([
			first.create(input),
			second.create(input),
		]);
		expect(retry.id).toBe(task.id);
		expect(task).toMatchObject({
			disposition: "proposed",
			accountableOwnerId: input.accountableOwnerId,
			dueDate: input.dueDate,
		});
		expect(
			(await first.listWorkItemSources({ workItemId: task.id })).data,
		).toMatchObject([
			{ externalUrl: `/outputs/${output.id}`, kind: "document" },
		]);
		const renewal = await second.create({
			...input,
			sourceDocumentTaskKey: "contract-notice:2032-06-12",
			dueDate: "2032-04-12",
		});
		const { data } = await first.list({
			workspaceId: workspace.id,
			sourceDocumentId: output.id,
		});
		expect(new Set(data.map(({ id }) => id))).toEqual(
			new Set([task.id, renewal.id]),
		);
		const privateInput = { ...input, sourceDocumentId: privateOutput.id };
		await first.create(privateInput);
		await expect(second.create(privateInput)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	it("drafts a meeting agenda with each current accepted action once", async () => {
		const organizationId = crypto.randomUUID();
		await c.env.engine.query(
			"INSERT INTO organizations (id, name, slug) VALUES ($1, 'Meeting agendas', 'meeting-agendas')",
			[organizationId],
		);
		await c.env.engine.query(
			"INSERT INTO organization_members (id, organization_id, user_id, email, name, role, status) VALUES ('meeting-owner', $1, 'user-1', 'owner@example.test', 'Casey Lee', 'owner', 'active')",
			[organizationId],
		);
		const context = userContext({
			env: c.env,
			organizationId,
			userRole: "owner",
			permissions: ["os:read", "os:author", "tedis:read", "tedis:update"],
		});
		const work = createRouterClient(workItemsContractRouter, {
			context,
			interceptors: [workspaceTestRequest],
		});
		const files = workspaceClient({ context });
		const { workspace } = await files.workspaces.create({
			name: "Weekly meeting",
		});
		const workspaceId = workspace.id;
		const { output: notes } = await files.outputs.create({
			workspaceId,
			kind: "document",
			title: "Last week’s notes",
		});
		const task = (title: string, sourceDocumentId = notes.id) =>
			work.create({
				workspaceId,
				sourceDocumentId,
				title,
				executorReference: { type: "human", id: "human" },
			});
		const open = await task("Review the packing slip");
		const done = await task("Check the credit note");
		const cancelled = await task("Replace the printer");
		await task("Proposed action");
		for (const item of [open, done])
			await work.accept({
				id: item.id,
				acceptanceContract: {
					version: 1,
					doneLooksLike: "The check is recorded",
				},
			});
		await work.complete({ id: done.id });
		await work.cancel({ id: cancelled.id });
		await work.updateSpecification({ id: open.id, dueDate: "2031-06-12" });

		const draft = (agendaFromDocumentId: string) =>
			files.outputs.create({
				workspaceId,
				kind: "document",
				title: "Next meeting agenda",
				agendaFromDocumentId,
			});
		const first = await draft(notes.id);
		expect(first.revision.content).toMatchObject({
			blocks: expect.arrayContaining([
				{
					type: "paragraph",
					text: expect.stringContaining("Review the packing slip"),
				},
			]),
		});
		const firstBody = JSON.stringify(first.revision.content);
		expect(firstBody).toContain(`/outputs/${notes.id}`);
		expect(firstBody).toContain("Casey Lee");
		for (const item of [done, cancelled])
			expect(firstBody).not.toContain(item.title);
		expect(firstBody).not.toContain("Proposed action");

		// A later meeting may carry an existing link while also reading its new tasks.
		await work.updateSpecification({ id: open.id, dueDate: "2031-06-19" });
		const later = await withCoreStore(c.env, () =>
			workspaceFileAction(c.env, {
				organizationId,
				workspaceId,
				userId: "user-1",
				phase: "apply",
				turnId: "meeting-chat",
				action: { kind: "output", method: "draftAgenda", id: first.output.id },
			}),
		);
		const laterContent = (await files.outputs.get({ outputId: later.item.id }))
			.currentRevision.content;
		expect(laterContent.kind).toBe("document");
		const laterBody = JSON.stringify(
			laterContent.kind === "document" && laterContent.richText,
		);
		expect(laterBody.split(`/work/items/${open.id}`)).toHaveLength(2);
		expect(laterBody).toContain("Due 2031-06-19");
		expect(laterBody).not.toContain("2031-06-12");
	});

	it("keeps direct workspace tasks scoped while allowing an explicit Inbox link", async () => {
		const organizationId = crypto.randomUUID();
		const inboxId = crypto.randomUUID();
		await c.env.engine.query(
			"INSERT INTO organizations (id, name, slug) VALUES ($1, 'Workspace tasks', 'workspace-tasks')",
			[organizationId],
		);
		await c.env.engine.query(
			"INSERT INTO projects (id, org_id, key, name, created_at) VALUES ($1, $2, 'INBOX', 'Inbox', $3)",
			[inboxId, organizationId, new Date().toISOString()],
		);
		await c.env.engine.query(
			"INSERT INTO organization_members (id, organization_id, user_id, email, role, status) VALUES ('task-member', $1, 'user-1', 'member@example.test', 'member', 'active'), ('task-owner', $1, 'owner-1', 'owner@example.test', 'owner', 'active')",
			[organizationId],
		);
		const memberContext = userContext({ env: c.env, organizationId });
		const ownerContext = userContext({
			env: c.env,
			organizationId,
			sub: "owner-1",
			userRole: "owner",
			permissions: ["os:read", "os:author", "tedis:read", "tedis:update"],
		});
		const memberWork = createRouterClient(workItemsContractRouter, {
			context: memberContext,
			interceptors: [workspaceTestRequest],
		});
		const ownerWork = createRouterClient(workItemsContractRouter, {
			context: ownerContext,
			interceptors: [workspaceTestRequest],
		});
		const { workspace } = await workspaceClient({
			context: memberContext,
		}).workspaces.create({ name: "Launch" });
		const workspaceScope = { workspaceId: workspace.id };
		const inboxTask = await memberWork.create({
			title: "Unrelated Inbox task",
			projectId: inboxId,
		});
		expect((await memberWork.list(workspaceScope)).data).toEqual([]);

		const { output } = await workspaceClient({
			context: memberContext,
		}).outputs.create({
			kind: "document",
			title: "Launch checklist",
			...workspaceScope,
		});
		const task = await memberWork.create({
			title: "First workspace task",
			sourceDocumentId: output.id,
			...workspaceScope,
		});
		await ownerWork.updateSpecification({
			id: task.id,
			description: "Rewritten task details",
		});
		expect(
			(await memberWork.listWorkItemSources({ workItemId: task.id })).data,
		).toMatchObject([
			{
				externalId: output.id,
				externalUrl: `/outputs/${output.id}`,
				kind: "document",
				title: null,
			},
		]);
		const ownerFiles = workspaceClient({ context: ownerContext });
		const memberFiles = workspaceClient({ context: memberContext });
		const { workspace: privateWorkspace } = await ownerFiles.workspaces.create({
			name: "Private source workspace",
			visibility: "private",
		});
		const { output: privateOutput } = await ownerFiles.outputs.create({
			kind: "document",
			title: "Private checklist",
			workspaceId: privateWorkspace.id,
		});
		const readPrivateSource = () =>
			memberFiles.outputs.get({ outputId: privateOutput.id });
		await expect(readPrivateSource()).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		const href = `https://os.tedix.test/outputs/${privateOutput.id}`;
		const { source } = await ownerWork.attachWorkItemSource({
			workItemId: task.id,
			provider: "os.tedix.test",
			externalId: href,
			externalUrl: href,
			kind: "page",
		});
		await expect(readPrivateSource()).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(
			await ownerWork.removeWorkItemSource({
				workItemId: inboxTask.id,
				sourceId: source.id,
			}),
		).toEqual({ removed: false });
		expect(
			await ownerWork.removeWorkItemSource({
				workItemId: task.id,
				sourceId: source.id,
			}),
		).toEqual({ removed: true });
		expect(
			(await memberWork.listWorkItemSources({ workItemId: task.id })).data.map(
				(row) => row.externalId,
			),
		).toEqual([output.id]);
		await expect(
			ownerFiles.outputs.get({ outputId: privateOutput.id }),
		).resolves.toMatchObject({
			output: { id: privateOutput.id },
		});
		const { workspace: otherWorkspace } = await c.org2.workspaces.create({
			name: "Other organization",
		});
		const { output: otherOutput } = await c.org2.outputs.create({
			kind: "document",
			title: "Other checklist",
			workspaceId: otherWorkspace.id,
		});
		await expect(
			memberWork.create({
				title: "Task with an inaccessible document",
				sourceDocumentId: otherOutput.id,
				...workspaceScope,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(task.projectId).toBeNull();
		expect(task.sourceSessionKey).toBeNull();
		for (const work of [memberWork, ownerWork]) {
			const list = await work.list({ ...workspaceScope, openOnly: true });
			expect(list.pagination.total).toBe(1);
			expect(list.data.map(({ id }) => id)).toEqual([task.id]);
		}

		const unfiled = await memberWork.create({
			title: "Follow up on a complaint",
			workClass: "maintenance",
			sourceIntentId: "complaint-follow-up",
		});
		const move = { id: unfiled.id, expectedWorkItemVersion: unfiled.version };
		const buildable = async () =>
			(await memberFiles.workspaces.list({ buildOnly: true })).items.map(
				({ id }) => id,
			);
		expect(await buildable()).toContain(workspace.id);
		expect(await buildable()).not.toContain(privateWorkspace.id);
		for (const workspaceId of [privateWorkspace.id, otherWorkspace.id]) {
			await expect(
				memberWork.updateSpecification({ ...move, workspaceId }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
		}
		const filed = await memberWork.updateSpecification({
			...move,
			...workspaceScope,
		});
		expect(filed).toMatchObject({
			id: unfiled.id,
			workspaceId: workspace.id,
			sourceIntentId: unfiled.sourceIntentId,
		});
		const {
			rows: [audit],
		} = await c.env.engine.query(
			"SELECT payload FROM work_events WHERE org_id = $1 AND work_item_id = $2 AND event_type = 'work.specification_updated'",
			[organizationId, filed.id],
		);
		expect(audit?.payload).toMatchObject({
			workspaceMove: { from: null, to: workspace.id },
		});
		expect(
			(await memberWork.list(workspaceScope)).data.map(({ id }) => id),
		).toContain(unfiled.id);
		await expect(
			ownerWork.updateSpecification({
				...move,
				workspaceId: privateWorkspace.id,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const moved = await ownerWork.updateSpecification({
			...move,
			expectedWorkItemVersion: filed.version,
			workspaceId: privateWorkspace.id,
		});
		expect(
			(await memberWork.list(workspaceScope)).data.map(({ id }) => id),
		).not.toContain(unfiled.id);
		expect(
			(await ownerWork.list({ workspaceId: privateWorkspace.id })).data.map(
				({ id }) => id,
			),
		).toContain(unfiled.id);
		await expect(
			memberWork.updateSpecification({ id: moved.id, workspaceId: null }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await c.env.engine.query(
			"INSERT INTO os_workspace_access_edges (id, organization_id, workspace_id, target_user_id, kind, edge_key, sharer_user_id, role, created_at) VALUES ('complaints-viewer', $1, $2, 'user-1', 'user', 'direct', 'owner-1', 'use', '2027-01-01')",
			[organizationId, privateWorkspace.id],
		);
		expect(await buildable()).not.toContain(privateWorkspace.id);
		await expect(
			memberWork.updateSpecification({ id: moved.id, workspaceId: null }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			ownerWork.updateSpecification({ id: moved.id, workspaceId: null }),
		).resolves.toMatchObject({
			workspaceId: null,
			sourceIntentId: unfiled.sourceIntentId,
		});

		const projects = workspaceClient({ context: ownerContext }).work;
		expect((await projects.listProjects(workspaceScope)).items).toEqual([]);
		await projects.attachProject({ ...workspaceScope, projectId: inboxId });
		expect((await projects.listProjects(workspaceScope)).items).toMatchObject([
			{ projectId: inboxId },
		]);
		expect(
			(await memberWork.list({ projectId: inboxId })).data.map(({ id }) => id),
		).toEqual([inboxTask.id]);

		await c.env.engine.query(
			"INSERT INTO tedis (id, organization_id, name, slug, status, scope, owner_user_id) VALUES ('workspace-helper', $1, 'Workspace helper', 'workspace-helper', 'active', 'organization', 'user-1'), ('named-helper', $1, 'Named helper', 'named-helper', 'active', 'personal', 'user-1')",
			[organizationId],
		);
		const chatWork = (tediId: string, actingUser?: string) =>
			createRouterClient(workItemsContractRouter, {
				context: {
					...memberContext,
					user: undefined,
					tediId,
					tediScopes: [
						"mcp:work.write",
						"mcp:work.read",
						"mcp:messaging.write",
						"apps:read",
					],
					serviceBindingPrincipal: "mcp-edge",
					headers: new Headers({
						"X-Service-Binding": "true",
						...(actingUser ? { "X-Tedix-Acting-User": actingUser } : {}),
					}),
				},
				interceptors: [workspaceTestRequest],
			});
		const agentTasks = [];
		const { workspace: second } = await memberFiles.workspaces.create({
			name: "Next steps",
		});
		for (const [tediId, actingUser] of [
			["workspace-helper", "user-1"],
			["named-helper"],
		] as const) {
			const work = chatWork(tediId, actingUser);
			const item = await work.create({
				...workspaceScope,
				title: `Task from ${tediId}`,
				sourceDocumentId: output.id,
			});
			agentTasks.push(item.id);
			const { source } = await work.attachWorkItemSource({
				workItemId: item.id,
				provider: "example.com",
				externalId: "https://example.com/source",
				externalUrl: "https://example.com/source",
				kind: "page",
			});
			expect(
				await work.removeWorkItemSource({
					workItemId: item.id,
					sourceId: source.id,
				}),
			).toEqual({ removed: true });
			const sources = await ownerWork.listWorkItemSources({
				workItemId: item.id,
			});
			expect(sources.data.map((source) => source.externalId)).toEqual([
				output.id,
			]);
			const stewarded = await ownerWork.updateSpecification({
				id: item.id,
				stewardId: tediId,
				stewardType: "tedi",
			});
			const moved = await work.updateSpecification({
				id: item.id,
				workspaceId: second.id,
				expectedWorkItemVersion: stewarded.version,
			});
			expect(moved.workspaceId).toBe(second.id);
		}
		expect(
			(await ownerWork.list(workspaceScope)).data.map(({ id }) => id).sort(),
		).toEqual([task.id]);
		expect(
			(await ownerWork.list({ workspaceId: second.id })).data
				.map(({ id }) => id)
				.sort(),
		).toEqual(agentTasks.sort());
	});

	it("requires write access to the destination and confirmation before sharing a private chat", async () => {
		const { workspace: source } = await c.org1.workspaces.create({
			name: "Private research",
			visibility: "private",
		});
		const { workspace: target } = await c.org1.workspaces.create({
			name: "Engineering",
		});
		const { workspace: readOnly } = await c.org1.workspaces.create({
			name: "Someone else's private workspace",
			visibility: "private",
		});
		await c.env.engine.query(
			"UPDATE os_workspaces SET owner_user_id = 'user-2' WHERE id = $1",
			[readOnly.id],
		);
		const destination = {
			workspaceId: target.id,
			conversationId: "moved-chat",
		};
		const runtime = c.env.WORKSPACE_RUNTIME as unknown as {
			moveConversation?: ReturnType<typeof vi.fn>;
		};
		runtime.moveConversation = vi
			.fn()
			.mockResolvedValue({ ok: true, destination });
		const input = {
			workspaceId: source.id,
			conversationId: "original-chat",
			targetWorkspaceId: target.id,
		};
		await expect(
			c.org1.conversations.move({
				...input,
				targetWorkspaceId: readOnly.id,
				confirmVisibility: true,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const targets = await c.org1.conversations.moveTargets({
			workspaceId: source.id,
		});
		expect(targets.items.map(({ id }) => id)).toEqual([target.id]);
		await expect(c.org1.conversations.move(input)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await expect(
			c.org1.conversations.declineMove({
				...input,
				reason: "This looks like Engineering work.",
			}),
		).resolves.toEqual({ recorded: false });
		expect(runtime.moveConversation).not.toHaveBeenCalled();
		await expect(
			c.org1.conversations.move({ ...input, confirmVisibility: true }),
		).resolves.toMatchObject({
			visibilityNotice: expect.stringContaining("Members of the destination"),
		});
		expect(runtime.moveConversation).toHaveBeenCalledExactlyOnceWith(
			{ organizationId: source.organizationId, workspaceId: source.id },
			input.conversationId,
			target.id,
		);
	});

	it("logs only exception topology and refuses when the chat destinations query fails", async () => {
		const organizationId = "org-1";
		const query = vi
			.spyOn(workspaceAccess, "listBuildableWorkspacesForPrincipal")
			.mockRejectedValueOnce(
				new Error("private query text", {
					cause: new TypeError("private parameter value"),
				}),
			);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await expect(
				withCoreStore(c.env, () =>
					listWorkspaceChatDestinations(c.env, {
						organizationId,
						workspaceId: "workspace-1",
						userId: "user-1",
					}),
				),
			).resolves.toEqual({
				status: "refused",
				message: "Workspaces could not be listed. Try again.",
			});
			expect(log.mock.calls).toEqual([
				[
					{
						event: "workspace_chat_destinations.failed",
						organizationId,
						exception: { type: "Error", cause: { type: "TypeError" } },
					},
				],
			]);
		} finally {
			log.mockRestore();
			query.mockRestore();
		}
	});

	it("saves a chat as a workspace with the outputs it made, once", async () => {
		const db = c.env.db;
		const { workspace: general } = await c.org1.workspaces.create({
			name: "General",
		});
		const made = await c.org1.outputs.create({
			kind: "document",
			title: "Trip notes",
			workspaceId: general.id,
		});
		const unrelated = await c.org1.outputs.create({
			kind: "sheet",
			title: "Unrelated",
			workspaceId: general.id,
		});
		await db.insert(kernelRuntimeRuns).values({
			id: "chat-run",
			organizationId: "org-1",
			conversationId: "home:os:chat-1",
			status: "completed",
			createdAt: "2026-10-16",
			updatedAt: "2026-10-16",
			outputRevisionId: made.revision.id,
		});
		await db.insert(kernelConversations).values({
			id: "org-1:home:os:chat-1",
			organizationId: "org-1",
			conversationId: "home:os:chat-1",
			lastMessageAt: "2026-10-16",
			createdAt: "2026-10-16",
			updatedAt: "2026-10-16",
		});

		await expect(
			c.org2.workspaces.createFromConversation({
				conversationId: "home:os:chat-1",
				name: "Trip",
			}),
		).rejects.toThrow(/not found/i);
		const saved = await c.org1.workspaces.createFromConversation({
			conversationId: "home:os:chat-1",
			name: "General",
		});
		// The taken name gets a suffix instead of failing the save.
		expect(saved.workspace.name).not.toBe(general.name);
		// The saving member's chat stays theirs.
		expect(saved.workspace).toMatchObject({
			visibility: "private",
			ownerUserId: "user-1",
		});
		expect(
			(await c.org1.outputs.get({ outputId: unrelated.output.id })).output
				.workspaceId,
		).toBe(general.id);
		const [conversation] = await db
			.select()
			.from(kernelConversations)
			.where(eq(kernelConversations.conversationId, "home:os:chat-1"));
		// The documents moved; the chat stays a Home chat.
		expect(conversation?.workspaceId).toBeNull();
		// Saving the same chat again returns the same workspace.
		const again = await c.org1.workspaces.createFromConversation({
			conversationId: "home:os:chat-1",
			name: "Again",
		});
		expect(again.workspace.id).toBe(saved.workspace.id);
		expect(
			(await c.org1.outputs.get({ outputId: made.output.id })).output
				.workspaceId,
		).toBe(saved.workspace.id);
	});

	it("creates, updates, reads, archives, and restores inside the caller's organization only", async () => {
		const { workspace } = await c.org1.workspaces.create({
			name: "Operations",
			description: "ops hub",
		});
		expect(workspace).toMatchObject({
			organizationId: "org-1",
			name: "Operations",
			status: "active",
			createdByKind: "user",
			createdById: "user-1",
		});

		await expect(
			c.org1.workspaces.get({ workspaceId: workspace.id }),
		).resolves.toMatchObject({
			workspace: { name: "Operations" },
			url: `https://example.os.tedix.tech/workspace/${workspace.id}`,
		});
		// The same UUID resolved from another tenant must not exist.
		await expect(
			c.org2.workspaces.get({ workspaceId: workspace.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.org2.workspaces.update({
				workspaceId: workspace.id,
				name: "Cross-tenant rename",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.org2.workspaces.archive({ workspaceId: workspace.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		await c.org1.workspaces.update({
			workspaceId: workspace.id,
			name: "Operations Center",
			description: null,
		});

		const { output } = await c.org1.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "Kept draft",
		});
		await c.org1.workspaces.archive({ workspaceId: workspace.id });
		expect(
			(await c.org1.workspaces.list({ status: "archived" })).items,
		).toMatchObject([{ id: workspace.id, status: "archived" }]);

		await expect(
			c.org2.workspaces.restore({ workspaceId: workspace.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await c.org1.workspaces.restore({ workspaceId: workspace.id });
		expect(
			(await c.org1.workspaces.list({ status: "active" })).items,
		).toMatchObject([
			{
				id: workspace.id,
				name: "Operations Center",
				description: null,
				status: "active",
			},
		]);
		expect(
			(await c.org1.outputs.list({ workspaceId: workspace.id })).items.map(
				({ id }) => id,
			),
		).toContain(output.id);
		// Restoring an active workspace is a no-op, not an error.
		await expect(
			c.org1.workspaces.restore({ workspaceId: workspace.id }),
		).resolves.toMatchObject({ workspace: { status: "active" } });
	});

	it("deletes an archived workspace and its documents while protecting collaboration evidence", async () => {
		const { workspace } = await c.org1.workspaces.create({
			name: "Ready to delete",
		});
		const { output } = await c.org1.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "Kept notes",
		});
		await expect(
			c.org1.workspaces.delete({ workspaceId: workspace.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await c.org1.workspaces.archive({ workspaceId: workspace.id });
		await c.org1.workspacePreferences.setFavorite({
			workspaceId: workspace.id,
			favorite: true,
		});
		await expect(
			c.org2.workspaces.delete({ workspaceId: workspace.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.org1.workspaces.delete({ workspaceId: workspace.id }),
		).resolves.toEqual({ deleted: true, name: "Ready to delete" });
		await expect(
			c.org1.outputs.get({ outputId: output.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.org1.workspaces.get({ workspaceId: workspace.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect((await c.org1.workspacePreferences.list({})).items).toHaveLength(0);

		const { workspace: reviewedWorkspace } = await c.org1.workspaces.create({
			name: "Reviewed",
		});
		const { output: reviewedOutput } = await c.org1.outputs.create({
			workspaceId: reviewedWorkspace.id,
			kind: "document",
			title: "Reviewed draft",
		});
		await c.machineAgent.collaboration.create({
			workspaceId: reviewedWorkspace.id,
			documentType: "output",
			documentId: reviewedOutput.id,
			sourceKind: "agent_session",
			sourceId: "codex:session-1",
			content: { kind: "document", blocks: [] },
		});
		await c.org1.workspaces.archive({
			workspaceId: reviewedWorkspace.id,
			acknowledgeDependents: ["proposals:open"],
		});

		await expect(
			c.org1.workspaces.delete({ workspaceId: reviewedWorkspace.id }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.org1.outputs.get({ outputId: reviewedOutput.id }),
		).resolves.toMatchObject({ output: { id: reviewedOutput.id } });
	});

	it.each(["active", "paused"] as const)(
		"refuses deletion when a %s partner installation uses the workspace",
		async (status) => {
			const { workspace } = await c.org1.workspaces.create({
				name: "Installed",
			});
			const db = c.env.db;
			await c.env.engine.exec(`
 INSERT INTO apps (id, organization_id, name, slug) VALUES ('partner-app','org-2','Partner','partner');
 INSERT INTO api_keys (id, organization_id, name, key_hash, key_preview) VALUES ('partner-key','org-2','Partner','test-hash','test');
 INSERT INTO tedis (id, organization_id, name, slug) VALUES ('partner-tedi','org-1','Partner','partner');
`);
			await db.insert(providerInstallations).values({
				id: "installation-1",
				providerOrganizationId: "org-2",
				providerAppId: "partner-app",
				providerApiKeyId: "partner-key",
				externalTenantId: "customer-1",
				customerOrganizationId: "org-1",
				primaryWorkspaceId: workspace.id,
				primaryTediId: "partner-tedi",
				allowedOrigin: "https://partner.example",
				hostTenantArgument: "tenantId",
				hostTenantNamespace: "partner",
				provisionedBy: "user-1",
				status,
			});
			await expect(
				c.org1.workspaces.archive({ workspaceId: workspace.id }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			await c.org1.workspaces.archive({
				workspaceId: workspace.id,
				acknowledgeDependents: ["installation:installation-1"],
			});
			await expect(
				c.org1.workspaces.delete({ workspaceId: workspace.id }),
			).rejects.toMatchObject({
				code: "CONFLICT",
				message:
					"A partner app installation uses this workspace. Move or remove the installation before deleting it. You can keep the workspace archived.",
			});
			await expect(
				c.org1.workspaces.get({ workspaceId: workspace.id }),
			).resolves.toMatchObject({ workspace: { status: "archived" } });
		},
	);

	it.each(["member", "owner"] as const)(
		"deletes a private workspace without exposing its documents to another %s",
		async (userRole) => {
			const { workspace } = await c.org1.workspaces.create({
				name: "Private",
				visibility: "private",
			});
			const { output } = await c.org1.outputs.create({
				workspaceId: workspace.id,
				kind: "document",
				title: "Private notes",
				content: { kind: "document", blocks: [] },
			});
			await c.org1.workspaces.archive({ workspaceId: workspace.id });
			await c.org1.workspaces.delete({ workspaceId: workspace.id });
			await expect(
				c.org1.outputs.get({ outputId: output.id }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			const otherContext = userContext({ env: c.env, organizationId: "org-1" });
			otherContext.user = { ...otherContext.user!, sub: "other-member" };
			otherContext.userRole = userRole;
			const other = workspaceClient({
				context: otherContext,
			});
			await expect(
				other.outputs.get({ outputId: output.id }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			await expect(
				other.outputs.export({ outputId: output.id, format: "pdf" }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			expect(
				(await other.outputs.list({ limit: 50 })).items.map((item) => item.id),
			).not.toContain(output.id);
			expect(
				(
					await other.outputs.library({ search: "Private notes", limit: 50 })
				).items.map((item) => item.output.id),
			).not.toContain(output.id);
		},
	);

	it("maps the per-org unique name to CONFLICT and truncates lists", async () => {
		const { workspace: operations } = await c.org1.workspaces.create({
			name: "Operations",
		});
		await expect(
			c.org1.workspaces.create({ name: "Operations" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		// The same name is free in another organization.
		await c.org2.workspaces.create({ name: "Operations" });

		const { workspace: research } = await c.org1.workspaces.create({
			name: "Research",
		});
		const { workspace: support } = await c.org1.workspaces.create({
			name: "Support",
		});
		await expect(
			c.org1.workspaces.update({
				workspaceId: support.id,
				name: "Operations",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const page = await c.org1.workspaces.list({ limit: 2 });
		expect(page.items).toHaveLength(2);
		expect(page.truncated).toBe(true);
		const nextPage = await c.org1.workspaces.list({ limit: 2, offset: 2 });
		expect(nextPage.truncated).toBe(false);
		expect(
			[...page.items, ...nextPage.items].map(({ id }) => id).sort(),
		).toEqual([operations.id, research.id, support.id].sort());
	});
});

it("pages collaboration proposals beyond the maximum page size", async () => {
	const c = await clients();
	const { workspace } = await c.org1.workspaces.create({ name: "Proposals" });
	const db = c.env.db;
	const documentId = crypto.randomUUID();
	const baseRevisionId = crypto.randomUUID();
	const ids = Array.from({ length: 201 }, () => crypto.randomUUID()).sort();
	for (const id of ids) {
		await db.insert(osCollaborationProposals).values({
			id,
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
			documentType: "output",
			documentId,
			baseRevisionId,
			baseRevision: 1,
			sourceKind: "user",
			sourceId: "author",
			content: "{}",
			createdByKind: "service",
			createdById: "author",
			updatedAt: "2026-10-16T00:00:00Z",
		});
	}
	const input = { workspaceId: workspace.id };
	const first = await c.org1.collaboration.list({ ...input, limit: 200 });
	expect(first).toMatchObject({ truncated: true, nextOffset: 200 });
	const last = await c.org1.collaboration.list({
		...input,
		offset: first.nextOffset!,
	});
	expect(last).toMatchObject({ truncated: false, nextOffset: null });
	expect([...first.items, ...last.items].map(({ id }) => id)).toEqual(
		ids.reverse(),
	);
});

describe("Workspace resources", () => {
	it("pages filtered resources in name and ID order", async () => {
		const c = await clients();
		const { workspace } = await c.org1.workspaces.create({ name: "Resources" });
		const db = c.env.db;
		const names = ["Beta", "Alpha", "Alpha", "Aardvark"];
		const ids = names.map(() => crypto.randomUUID());
		for (const [index, name] of names.entries()) {
			await db.insert(osWorkspaceResources).values({
				id: ids[index]!,
				organizationId: workspace.organizationId,
				workspaceId: workspace.id,
				providerId: "github",
				connectionScope: "tenant",
				resourceType: "repository",
				providerResourceId: `example/repo-${index}`,
				name,
				status: name === "Aardvark" ? "removed" : "active",
				createdByKind: "service",
				createdById: "author",
			});
		}
		const input = { workspaceId: workspace.id, status: "active" as const };
		const first = await c.org1.resources.list({ ...input, limit: 1 });
		expect(first).toMatchObject({ truncated: true, nextOffset: 1 });
		const last = await c.org1.resources.list({
			...input,
			limit: 2,
			offset: first.nextOffset!,
		});
		expect(last).toMatchObject({ truncated: false, nextOffset: null });
		expect([...first.items, ...last.items].map(({ id }) => id)).toEqual([
			...ids.slice(1, 3).sort(),
			ids[0],
		]);
	});

	it("manages resource slots and connection bindings within tenant and owner boundaries", async () => {
		const c = await clients();
		const { workspace } = await c.org1.workspaces.create({ name: "Resources" });
		const selection = {
			providerId: "github",
			connectionScope: "tenant" as const,
			requiredScopes: ["contents:read"],
			resourceType: "repository",
			providerResourceId: "example/repository",
			name: "Repository",
			metadata: {},
		};
		const { resource } = await c.org1.resources.create({
			workspaceId: workspace.id,
			selection,
			slot: "opportunities",
		});
		await expect(
			c.org2.resources.get({
				workspaceId: workspace.id,
				resourceId: resource.id,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.org1.resources.create({
				workspaceId: workspace.id,
				selection: { ...selection, providerResourceId: "example/another" },
				slot: "opportunities",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const { resource: manual } = await c.org1.resources.create({
			workspaceId: workspace.id,
			selection: { ...selection, providerResourceId: "example/manual" },
		});
		expect(manual.slot).toBeNull();
		const input = {
			workspaceId: workspace.id,
			resourceId: manual.id,
			expectedUpdatedAt: manual.updatedAt,
			slot: "opportunities",
		};
		await expect(c.org1.resources.rename(input)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(c.org2.resources.rename(input)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			c.org1.resources.rename({
				...input,
				expectedUpdatedAt: "stale",
				slot: "other",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const cleared = await c.org1.resources.rename({
			...input,
			resourceId: resource.id,
			expectedUpdatedAt: resource.updatedAt,
			slot: null,
		});
		expect(cleared.resource.slot).toBeNull();
		const assigned = await c.org1.resources.rename(input);
		const renamed = await c.org1.resources.rename({
			...input,
			slot: undefined,
			expectedUpdatedAt: assigned.resource.updatedAt,
			name: "Renamed",
		});
		expect(renamed.resource).toMatchObject({
			slot: "opportunities",
			name: "Renamed",
		});
		const removed = await c.org1.resources.remove({
			workspaceId: input.workspaceId,
			resourceId: input.resourceId,
			expectedUpdatedAt: renamed.resource.updatedAt,
		});
		await expect(
			c.org1.resources.rename({
				...input,
				expectedUpdatedAt: removed.resource.updatedAt,
				slot: null,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.org1.resources.list({ workspaceId: workspace.id, status: "removed" }),
		).resolves.toMatchObject({ items: [{ id: manual.id, status: "removed" }] });
		const again = {
			workspaceId: workspace.id,
			selection: {
				...selection,
				providerResourceId: "example/manual",
				name: "Manual again",
			},
			slot: "restored",
		};
		const restored = await c.org1.resources.create(again);
		expect(restored.resource).toMatchObject({
			id: manual.id,
			status: "active",
			slot: "restored",
			name: "Manual again",
		});
		await expect(c.org1.resources.create(again)).rejects.toMatchObject({
			code: "CONFLICT",
		});

		const personalSelection = {
			providerId: "google-drive",
			connectionScope: "user" as const,
			connectionInstanceId: "00000000-0000-4000-8000-000000000003",
			requiredScopes: ["drive.readonly"],
			resourceType: "file",
			providerResourceId: "file-a",
			name: "File",
			metadata: {},
		};
		const { resource: personalResource } = await c.org1.resources.create({
			workspaceId: workspace.id,
			selection: personalSelection,
		});
		expect(personalResource).toMatchObject({
			personalOwnerUserId: "user-1",
			connectionInstanceId: personalSelection.connectionInstanceId,
			providerAccess: { canRead: true, canWrite: false },
		});
		const other = workspaceClient({
			context: userContext({
				env: c.env,
				organizationId: "org-1",
				sub: "other-user",
			}),
		});
		await expect(
			other.resources.create({
				workspaceId: workspace.id,
				selection: { ...personalSelection, providerResourceId: "file-b" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			c.machine.resources.create({
				workspaceId: workspace.id,
				selection: { ...personalSelection, providerResourceId: "file-c" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		const rebindInput = {
			workspaceId: workspace.id,
			resourceId: personalResource.id,
			expectedUpdatedAt: personalResource.updatedAt,
			connectionScope: "tenant" as const,
		};
		const readerContext = userContext({
			env: c.env,
			organizationId: "org-1",
			sub: "reader-1",
		});
		const reader = workspaceClient({
			context: {
				...readerContext,
				user: { ...readerContext.user!, permissions: ["os:read"] },
			},
		});
		await expect(reader.resources.rebind(rebindInput)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(c.org2.resources.rebind(rebindInput)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			c.org1.resources.rebind({
				...rebindInput,
				requireAvailableConnection: true,
			}),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
		const rebound = await c.org1.resources.rebind(rebindInput);
		expect(rebound.resource).toMatchObject({
			id: personalResource.id,
			providerResourceId: personalSelection.providerResourceId,
			connectionScope: "tenant",
			requiredScopes: ["drive.readonly"],
		});
		await expect(c.org1.resources.rebind(rebindInput)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		const scoped = await c.org1.resources.rebind({
			...rebindInput,
			expectedUpdatedAt: rebound.resource.updatedAt,
			requiredScopes: ["https://www.googleapis.com/auth/drive.readonly"],
		});
		expect(scoped.resource.requiredScopes).toEqual([
			"https://www.googleapis.com/auth/drive.readonly",
		]);
	});

	it("verifies exact calendar existence, ACL and scopes instead of accepting caller metadata", async () => {
		const c = await clients();
		const { workspace } = await c.org1.workspaces.create({
			name: "Calendar binding",
		});
		const instanceId = "00000000-0000-4000-8000-000000000003";
		vi.spyOn(calendarAccounts, "supportedCalendarAccounts").mockResolvedValue([
			{
				providerId: "google-drive",
				connectionInstanceId: instanceId,
				adapter: "google",
			},
		] as never);
		const listCalendars = vi
			.fn()
			.mockResolvedValue([
				{ id: "calendar-a", canRead: true, canWrite: false },
			]);
		vi.spyOn(calendarAccounts, "resolveCalendarAdapter").mockResolvedValue({
			adapter: { listCalendars },
		} as never);
		vi.spyOn(namedVault, "fetchNamedConnection").mockResolvedValue({
			id: "grant",
			tokenSub: "subject",
			scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
			accessToken: "secret",
		});
		const selection = {
			providerId: "google-drive",
			connectionScope: "user" as const,
			connectionInstanceId: instanceId,
			resourceType: "calendar",
			providerResourceId: "calendar-a",
			name: "Calendar",
			requiredScopes: [],
		};
		const result = await c.org1.resources.create({
			workspaceId: workspace.id,
			selection,
		});
		expect(result.resource.providerAccess).toEqual({
			canRead: true,
			canWrite: false,
		});
		expect(result.resource.requiredScopes).toEqual([
			"https://www.googleapis.com/auth/calendar.readonly",
		]);
		await expect(
			c.org1.resources.create({
				workspaceId: workspace.id,
				selection: { ...selection, providerResourceId: "not-in-account" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			c.org1.resources.create({
				workspaceId: workspace.id,
				selection: {
					...selection,
					requiredScopes: ["https://www.googleapis.com/auth/calendar.events"],
				},
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		vi.mocked(namedVault.fetchNamedConnection).mockRestore();
		vi.mocked(calendarAccounts.resolveCalendarAdapter).mockRestore();
		vi.mocked(calendarAccounts.supportedCalendarAccounts).mockRestore();
	});
});

describe("workspace preferences", () => {
	let c: Awaited<ReturnType<typeof clients>>;
	let workspaceId: string;
	beforeEach(async () => {
		c = await clients();
		const { workspace } = await c.org1.workspaces.create({
			name: "Operations",
		});
		workspaceId = workspace.id;
	});

	it("keeps favorites and recency personal, org-scoped, and UUID keyed", async () => {
		const secondUser = workspaceClient({
			context: userContext({
				env: c.env,
				organizationId: "org-1",
				sub: "user-2",
			}),
		});

		const touched = await c.org1.workspacePreferences.touch({
			workspaceId,
		});
		expect(touched.preference).toMatchObject({
			favorite: false,
			lastOpenedAt: expect.any(String),
		});

		await c.org1.workspacePreferences.setFavorite({
			workspaceId,
			favorite: true,
		});
		expect(await c.org1.workspacePreferences.list({})).toMatchObject({
			items: [
				{
					workspaceId,
					favorite: true,
					lastOpenedAt: touched.preference.lastOpenedAt,
				},
			],
		});
		expect(await secondUser.workspacePreferences.list({})).toEqual({
			items: [],
		});
		expect(await c.org2.workspacePreferences.list({})).toEqual({ items: [] });
	});

	it("requires an owned workspace and a human user principal", async () => {
		await expect(
			c.org2.workspacePreferences.setFavorite({
				workspaceId,
				favorite: true,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.machine.workspacePreferences.touch({ workspaceId }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

describe("gadgets", () => {
	let c: Awaited<ReturnType<typeof clients>>;
	let scope: { workspaceId: string; gadgetId: string };
	beforeEach(async () => {
		c = await clients();
		const { workspace } = await c.org1.workspaces.create({
			name: "Operations",
		});
		const { gadget } = await c.org1.gadgets.create({
			workspaceId: workspace.id,
			name: "Inbox Triage",
		});
		scope = { workspaceId: workspace.id, gadgetId: gadget.id };
	});

	it("creates in a workspace the org owns and pins gets to the path workspace", async () => {
		const { workspace } = await c.org1.workspaces.create({ name: "Research" });
		await expect(
			c.org1.gadgets.get({ ...scope, workspaceId: workspace.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.org2.gadgets.create({ workspaceId: scope.workspaceId, name: "Exfil" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			c.org1.gadgets.create({
				workspaceId: scope.workspaceId,
				name: "Inbox Triage",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("rejects a duplicate app name on rename and keeps the original name", async () => {
		const { workspaceId } = scope;
		const { gadget } = await c.org1.gadgets.create({
			workspaceId,
			name: "Revenue Overview",
		});

		await expect(
			c.org1.gadgets.rename({
				workspaceId,
				gadgetId: gadget.id,
				name: "Inbox Triage",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });

		const fetched = await c.org1.gadgets.get({
			workspaceId,
			gadgetId: gadget.id,
		});
		expect(fetched.gadget.name).toBe(gadget.name);
	});

	it("appends revisions, advances the pointer, and surfaces a lost CAS as typed CONFLICT", async () => {
		const manifest = { entry: "main.ts" };
		await c.org1.gadgets.revise({
			...scope,
			manifest,
			expectedRevision: 0,
		});

		const revise = {
			...scope,
			manifest,
			expectedRevision: 1,
		};
		await c.org1.gadgets.revise(revise);
		await expect(c.org1.gadgets.revise(revise)).rejects.toMatchObject({
			code: "CONFLICT",
			data: { expectedRevision: 1, currentRevision: 2 },
		});

		// Unguarded append still lands as max+1.
		const third = await c.org1.gadgets.revise({
			...scope,
			manifest,
		});

		await c.org1.gadgets.rename({ ...scope, name: "Revenue overview" });
		await expect(
			c.org2.gadgets.rename({ ...scope, name: "Nope" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		const archived = await c.org1.gadgets.archive(scope);
		expect(archived.gadget.status).toBe("archived");
		await expect(c.org2.gadgets.restore(scope)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await c.org1.gadgets.restore(scope);
		await expect(c.org1.gadgets.get(scope)).resolves.toMatchObject({
			gadget: { name: "Revenue overview", status: "active" },
			currentRevision: { revision: 3, id: third.revision.id },
		});
		await expect(c.org1.gadgets.restore(scope)).resolves.toMatchObject({
			gadget: { currentRevisionId: third.revision.id, status: "active" },
		});
	});

	it("records a runtime app's files with its revision and reads them back by revision", async () => {
		const manifest = {
			entry: "tedix:runtime/v1",
			capabilities: [],
			config: { version: 1, settings: { sheetTitle: "Opportunities" } },
		};
		// Code without the runtime entry, and the runtime entry without code,
		// are both refused before anything is written.
		await expect(
			c.org1.gadgets.revise({
				...scope,
				manifest: { entry: "main.ts" },
				files: { "server.js": "export {}", "client.js": "" },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.org1.gadgets.revise({ ...scope, manifest }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });

		await expect(
			c.org1.gadgets.revise({
				...scope,
				manifest,
				files: {
					"server.js": "export class App {}",
					"client.js": "// line one\nconst broken = ;",
				},
				expectedRevision: 0,
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("client.js:2:"),
		});
		await expect(c.org1.gadgets.getCode(scope)).resolves.toEqual({
			code: null,
		});

		const files = {
			"server.js": "export class App {}",
			"client.js": "render()",
		};
		const first = await c.org1.gadgets.revise({
			...scope,
			manifest,
			files,
			expectedRevision: 0,
		});
		const unknown = "0".repeat(64);
		const { code } = await c.org1.gadgets.getCode({
			...scope,
			knownFilesSha256: [unknown],
		});
		expect(code).toMatchObject({
			revisionId: first.revision.id,
			files,
		});
		// A caller that names the hash it holds gets no files back; an unknown
		// hash still gets them.
		const cached = await c.org1.gadgets.getCode({
			...scope,
			knownFilesSha256: [unknown, code!.filesSha256],
		});
		expect(cached.code).toMatchObject({ revisionId: first.revision.id });
		expect(cached.code).not.toHaveProperty("files");
		await expect(
			c.org2.gadgets.getCode({
				...scope,
				knownFilesSha256: [code!.filesSha256],
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const second = await c.org1.gadgets.revise({
			...scope,
			manifest,
			files: {
				"server.js": "export class App { value() { return 2; } }",
				"client.js": "render()",
			},
			expectedRevision: 1,
		});
		await expect(c.org1.gadgets.getCode(scope)).resolves.toMatchObject({
			code: { revisionId: second.revision.id },
		});
		await expect(
			c.org1.gadgets.getCode({ ...scope, revisionId: first.revision.id }),
		).resolves.toMatchObject({ code: { files } });
	});

	it("returns the committed runtime app revision when draft catch-up fails", async () => {
		using catchUp = vi
			.spyOn(appDrafts, "catchUpOsAppDrafts")
			.mockRejectedValueOnce(new Error("Draft storage unavailable"));

		const saved = await c.org1.gadgets.revise({
			...scope,
			manifest: { entry: "tedix:runtime/v1", config: { version: 1 } },
			files: { "server.js": "export class App {}", "client.js": "" },
			expectedRevision: 0,
		});

		expect(catchUp).toHaveBeenCalledOnce();
		const fetched = await c.org1.gadgets.get(scope);
		expect(fetched.currentRevision).toEqual(saved.revision);
	});
});

describe("Work app entry", () => {
	it("returns current manifests and filters private, archived and foreign workspaces before limiting", async () => {
		const c = await clients();
		const other = workspaceClient({
			context: userContext({
				env: c.env,
				organizationId: "org-1",
				sub: "user-2",
			}),
		});
		async function install(
			client: typeof c.org1,
			name: string,
			visibility: "private" | "org",
			manifest: Parameters<typeof client.gadgets.revise>[0]["manifest"] = {
				entry: "tedix:app/decision-deck",
				navigation: { work: "deck", workDefault: true },
				config: { version: 1 },
			},
		) {
			const { workspace } = await client.workspaces.create({
				name,
				visibility,
			});
			const { gadget } = await client.gadgets.create({
				workspaceId: workspace.id,
				name: "Deck",
			});
			await client.gadgets.revise({
				workspaceId: workspace.id,
				gadgetId: gadget.id,
				manifest,
			});
			return { workspace, gadget };
		}
		await install(other, "Private", "private");
		await install(c.org2, "Foreign", "org");
		const visible = await install(c.org1, "Mine", "private");
		const shared = await install(c.org1, "Shared", "org");
		const archived = await install(c.org1, "Archived", "org");
		await c.org1.workspaces.archive({ workspaceId: archived.workspace.id });
		const apps = await c.org1.gadgets.workApps({ limit: 2 });
		expect(apps.truncated).toBe(false);
		expect(apps.items.map((row) => row.gadget.id).sort()).toEqual(
			[visible.gadget.id, shared.gadget.id].sort(),
		);
		expect(
			(await c.machine.gadgets.workApps({ limit: 100 })).items.map(
				(row) => row.gadget.id,
			),
		).toEqual([shared.gadget.id]);

		// A member who has already loaded Work gets the new default on reload.
		const workPage = { limit: 100, organizationOnly: true };
		const before = await other.gadgets.workApps(workPage);
		expect(before.items.map((row) => row.gadget.id)).toEqual([
			shared.gadget.id,
		]);
		const current = before.items[0].currentRevision;
		await c.org1.gadgets.revise({
			workspaceId: shared.workspace.id,
			gadgetId: shared.gadget.id,
			expectedRevision: current.revision,
			manifest: {
				...current.manifest,
				config: { ...current.manifest.config, cardLayout: "compact" },
			},
		});
		const reloaded = await other.gadgets.workApps(workPage);
		expect(
			reloaded.items.find((row) => row.gadget.id === shared.gadget.id)
				?.currentRevision.manifest.config?.cardLayout,
		).toBe("compact");

		// A sidebar page finds its app even when other Work apps fill the page.
		const computers = await install(c.org1, "Computers", "org", {
			entry: "tedix:app/computers",
			navigation: { sidebar: "computers" },
			config: { version: 1 },
		});
		const placed = await c.org1.gadgets.workApps({
			limit: 1,
			sidebar: "computers",
		});
		expect(placed.items.map((row) => row.gadget.id)).toEqual([
			computers.gadget.id,
		]);
	});
});
