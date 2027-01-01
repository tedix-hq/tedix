import { createRouterClient } from "@orpc/server";
import { taskFileMediaUrl } from "@tedix/api-contract/schemas/task-files";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { expect, it, vi } from "vite-plus/test";
import {
	createWorkspaceTestCore,
	workspaceTestRequest,
} from "../../../../test/workspace-test-core";
import {
	serveWorkspaceFile,
	uploadWorkspaceFilePart,
} from "../../../lib/workspace-file-routes";
import type { BaseContext } from "../../orpc";
import { userContext } from "../../test-context";
import { workItemsContractRouter } from "../work-items";

// The media route authenticates its own request; the test names the caller.
const signedIn = vi.hoisted(() => ({ context: null as BaseContext | null }));
vi.mock("../../orpc", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../orpc")>()),
	createContext: () => signedIn.context!,
}));

const PNG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);

function memoryBucket() {
	const objects = new Map<string, { bytes: Uint8Array; meta: object }>();
	const read = (key: string) => {
		const found = objects.get(key);
		return (
			found && {
				...found.meta,
				key,
				size: found.bytes.length,
				body: new Blob([Uint8Array.from(found.bytes)]).stream(),
				json: async () => JSON.parse(new TextDecoder().decode(found.bytes)),
			}
		);
	};
	return {
		objects,
		put: async (
			key: string,
			value: string | Uint8Array,
			options?: R2PutOptions,
		) => {
			if (options?.onlyIf && objects.has(key)) return null;
			const bytes =
				typeof value === "string" ? new TextEncoder().encode(value) : value;
			const meta = {
				etag: crypto.randomUUID(),
				customMetadata: options?.customMetadata,
			};
			objects.set(key, { bytes, meta });
			return meta;
		},
		get: async (key: string) => read(key) ?? null,
		head: async (key: string) => read(key) ?? null,
		list: async ({ prefix }: { prefix: string }) => ({
			objects: [...objects.keys()]
				.filter((key) => key.startsWith(prefix))
				.map((key) => ({ key })),
		}),
		delete: async (keys: string[]) => {
			for (const key of keys) objects.delete(key);
		},
	};
}

it("opens a task's files only for people who can open the task, until they are deleted", async () => {
	const org = "20000000-0000-4000-8000-000000000001";
	const otherOrg = "20000000-0000-4000-8000-000000000002";
	const { engine, url, db } = await createWorkspaceTestCore(org, otherOrg);
	await engine.query(
		"INSERT INTO organization_members (id, organization_id, user_id, email, role, status) VALUES ('m1', $1, 'ada', 'ada@example.test', 'member', 'active'), ('m2', $1, 'ben', 'ben@example.test', 'member', 'active'), ('m3', $2, 'eve', 'eve@example.test', 'owner', 'active')",
		[org, otherOrg],
	);
	await engine.query(
		"INSERT INTO projects (id, org_id, key, name, created_at) VALUES ('10000000-0000-4000-8000-000000000001', $1, 'INBOX', 'Inbox', '2026-01-01')",
		[org],
	);
	const bucket = memoryBucket();
	const env = {
		ENVIRONMENT: "test",
		API_URL: "https://api.example.test",
		SECRETS_MASTER_KEY: "fictional-test-secret",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		SKILL_ARTIFACTS: bucket,
	} as unknown as CloudflareEnv;
	const person = (sub: string, organizationId = org, userRole = "member") => {
		const context = userContext({
			db,
			env,
			organizationId,
			sub,
			userRole,
			permissions: ["os:read", "os:author", "tedis:read", "tedis:update"],
		});
		return {
			context,
			work: createRouterClient(workItemsContractRouter, {
				context,
				interceptors: [workspaceTestRequest],
			}),
		};
	};
	const ada = person("ada");
	const ben = person("ben");
	const eve = person("eve", otherOrg, "owner");
	const namedTedi = (organizationId: string, tediId: string) => {
		const context: BaseContext = {
			...ben.context,
			authType: "service-binding",
			user: undefined,
			userRole: undefined,
			headers: new Headers({ "X-Service-Binding": "true" }),
			organizationId,
			tediId,
			tediScopes: ["mcp:work.read"],
		};
		return {
			context,
			work: createRouterClient(workItemsContractRouter, {
				context,
				interceptors: [workspaceTestRequest],
			}),
		};
	};
	const nova = namedTedi(org, "nova");
	const orion = namedTedi(otherOrg, "orion");
	const notFound = { code: "NOT_FOUND" };

	const create = (title: string) =>
		ada.work.create({
			title,
			projectId: "10000000-0000-4000-8000-000000000001",
		});
	const task = await create("Broken shelf");
	const otherTask = await create("Another task");
	const upload = async (filename: string) => {
		const ticket = await ada.work.requestTaskFileUpload({
			workItemId: task.id,
			filename,
			mimeType: "image/png",
			size: PNG.length,
		});
		const response = await withCoreStore(env, () =>
			uploadWorkspaceFilePart(
				new Request(ticket.parts[0]!.url, { method: "PUT", body: PNG }),
				env,
				{
					organizationId: org,
					workspaceId: task.id,
					resourceId: ticket.fileId,
					partNumber: "1",
				},
			),
		);
		expect(response.status).toBe(200);
		const parts = [
			(await response.json()) as { partNumber: number; etag: string },
		];
		return { workItemId: task.id, fileId: ticket.fileId, parts };
	};
	const open = (caller: BaseContext, href: string, workspaceId = task.id) => {
		signedIn.context = caller;
		const link = new URL(href.replace(/^\/api/, ""), env.API_URL);
		const [, , organizationId, , resourceId] = link.pathname.split("/");
		return withCoreStore(env, () =>
			serveWorkspaceFile(new Request(link), env, {
				organizationId: organizationId!,
				workspaceId,
				resourceId: resourceId!,
			}),
		);
	};

	const sent = await upload("shelf.png");
	const file = { workItemId: task.id, fileId: sent.fileId };
	// Not on the task before it is confirmed, and only its uploader confirms it.
	await expect(ada.work.getTaskFile(file)).rejects.toMatchObject(notFound);
	await expect(ben.work.confirmTaskFileUpload(sent)).rejects.toMatchObject(
		notFound,
	);
	const saved = await ada.work.confirmTaskFileUpload(sent);
	expect(await ada.work.confirmTaskFileUpload(sent)).toEqual(saved);
	expect(saved).toEqual({
		fileId: sent.fileId,
		filename: "shelf.png",
		mimeType: "image/png",
		size: PNG.length,
	});

	expect(await nova.work.getById({ id: task.id, view: "item" })).toMatchObject({
		taskFiles: [saved],
		taskFilesNextOffset: null,
	});
	await expect(orion.work.getById({ id: task.id })).rejects.toMatchObject(
		notFound,
	);
	await expect(orion.work.getTaskFile(file)).rejects.toMatchObject(notFound);
	const link = await nova.work.getTaskFile(file);
	expect(link).toMatchObject({ ...saved, canRemove: false });
	const opened = await open(nova.context, link.url);
	expect(opened.status).toBe(200);
	expect(new Uint8Array(await opened.arrayBuffer())).toEqual(PNG);

	const directLink = taskFileMediaUrl(org, task.id, sent.fileId);
	expect((await open(ben.context, directLink)).status).toBe(200);
	expect((await open(orion.context, directLink)).status).toBe(404);

	// Someone outside the organization gets nothing, even with a copied link.
	await expect(eve.work.getTaskFile(file)).rejects.toMatchObject(notFound);
	await expect(
		eve.work.requestTaskFileUpload({
			workItemId: task.id,
			filename: "x.png",
			mimeType: "image/png",
			size: 1,
		}),
	).rejects.toMatchObject(notFound);
	expect((await open(eve.context, link.url)).status).toBe(404);
	// A link to one task's file does not open under another task.
	await expect(
		ben.work.getTaskFile({ ...file, workItemId: otherTask.id }),
	).rejects.toMatchObject(notFound);
	expect((await open(ben.context, link.url, otherTask.id)).status).toBe(403);
	// Naming the file as a source of another task does not open it there.
	await ben.work.attachWorkItemSource({
		workItemId: otherTask.id,
		provider: "tedix-task-file",
		externalId: sent.fileId,
		kind: "file",
	});
	await expect(
		ben.work.getTaskFile({ ...file, workItemId: otherTask.id }),
	).rejects.toMatchObject(notFound);
	await expect(
		ben.work.addComment({
			id: otherTask.id,
			body: "Look",
			fileIds: [sent.fileId],
		}),
	).rejects.toMatchObject(notFound);

	await expect(ben.work.removeTaskFile(file)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	expect(await ada.work.removeTaskFile(file)).toEqual({ removed: true });
	expect((await open(ben.context, link.url)).status).toBe(404);

	// A comment shows the files it was posted with and takes them along.
	const second = await upload("two.png");
	const inComment = await ada.work.confirmTaskFileUpload(second);
	const comment = await ada.work.addComment({
		id: task.id,
		body: "The second photo",
		fileIds: [second.fileId],
		metadata: { taskFiles: [{ ...saved, filename: "made-up.png" }] },
	});
	expect(comment.metadata).toMatchObject({ taskFiles: [inComment] });
	const detail = await nova.work.getById({ id: task.id, view: "comments" });
	expect(detail.taskFiles).toEqual([inComment]);
	expect(detail.comments[0]?.metadata).toMatchObject({
		taskFiles: [inComment],
	});
	await ada.work.deleteComment({ id: task.id, commentId: comment.id });
	await expect(
		ben.work.getTaskFile({ workItemId: task.id, fileId: second.fileId }),
	).rejects.toMatchObject(notFound);
	expect(
		(await nova.work.getById({ id: task.id, view: "item" })).taskFiles,
	).toEqual([]);
	expect([...bucket.objects.keys()]).toEqual([]);
});
