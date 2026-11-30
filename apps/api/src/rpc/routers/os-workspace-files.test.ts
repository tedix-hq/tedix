import { workspaceFileKey } from "@tedix/api-contract/schemas/workspace-files";
import { listWorkspaceResourceSummaries } from "@tedix/db/queries/durable-sqlite/workspace-resources";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import { DatabaseSync } from "node:sqlite";
import type { OsOutputRevisionRow } from "@tedix/db/tenant-store/outputs-schema";
import { hydrateOutputRevision } from "../../services/os-output-revision-body-store";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import {
	osBlueprintRevisions,
	osBlueprints,
	osGadgetCode,
	osGadgetCodeBlobs,
	osGadgetRevisions,
	osGadgets,
	osWorkspaces,
	osWorkspaceResources,
} from "@tedix/db/schema/os-workspaces";
import {
	osOutputs,
	osOutputRevisions,
} from "@tedix/db/tenant-store/outputs-schema";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { describe, it, expect, vi, onTestFinished } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { osOutputProcedures } from "./os-workspace-outputs";
import { osWorkspaceResourceProcedures } from "./os-workspace-resources";
import {
	requestFileUpload,
	confirmFileUpload,
	confirmChatFileUpload,
	saveChatFile,
	getFile,
} from "./os-workspace-files";
import {
	uploadWorkspaceFilePart,
	serveWorkspaceFile,
} from "../../lib/workspace-file-routes";
import {
	workspaceFileSignature,
	workspaceFileMimeMatches,
	workspaceFileInlineMime,
} from "../../lib/workspace-files";
import {
	WORKSPACE_FILE_MAX_BYTES,
	WORKSPACE_FILE_PART_BYTES,
	WorkspaceFileMetadataSchema,
} from "@tedix/api-contract/schemas/workspace-files";
import { buildXlsx } from "../../lib/ooxml/xlsx";
import { workspaceFileTextKey } from "@tedix/api-contract/utils/workspace-file-text";

const W = "10000000-0000-4000-8000-000000000001";
// Exercise the real authorization middleware with an already-authenticated fictional caller.
const authentication = vi.hoisted(() => ({
	context: null as BaseContext | null,
}));
vi.mock("../orpc", async (importOriginal) => ({
	...(await importOriginal<typeof import("../orpc")>()),
	createContext: () => authentication.context!,
}));

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(
		schemaDdl(
			osWorkspaces,
			osWorkspaceResources,
			osOutputs,
			osOutputRevisions,
			osBlueprints,
			osBlueprintRevisions,
			osGadgets,
			osGadgetRevisions,
			osGadgetCode,
			osGadgetCodeBlobs,
			auditEvents,
		),
	);
	sqlite.exec(
		`INSERT INTO os_workspaces (id,organization_id,name,status,created_by_kind,created_by_id,created_at,updated_at) VALUES ('${W}','fictional-a','Files','active','user','robin','2026-01-01','2026-01-01')`,
	);
	const outputStore = workspaceOutputFixture(sqlite);
	const objects = new Map<string, Uint8Array>();
	const uploads = new Map<
		string,
		{ key: string; parts: Map<number, { etag: string; bytes: Uint8Array }> }
	>();
	const reads: Array<{
		key: string;
		range?: { offset: number; length: number };
	}> = [];
	const bucket = {
		put: async (key: string, value: string) => {
			objects.set(key, new TextEncoder().encode(value));
		},
		get: async (
			key: string,
			options?: { range: { offset: number; length: number } },
		) => {
			reads.push({ key, range: options?.range });
			const bytes = objects.get(key);
			if (!bytes) return null;
			const slice = options
				? bytes.slice(
						options.range.offset,
						options.range.offset + options.range.length,
					)
				: bytes;
			return {
				size: bytes.length,
				body: slice,
				arrayBuffer: async () => slice.buffer,
				json: async () => JSON.parse(new TextDecoder().decode(bytes)),
			};
		},
		head: async (key: string) => {
			const bytes = objects.get(key);
			return bytes ? { size: bytes.length } : null;
		},
		createMultipartUpload: async (key: string) => {
			const uploadId = crypto.randomUUID();
			uploads.set(uploadId, { key, parts: new Map() });
			return { uploadId, abort: async () => uploads.delete(uploadId) };
		},
		resumeMultipartUpload: (key: string, uploadId: string) => ({
			uploadPart: async (partNumber: number, bytes: Uint8Array) => {
				const upload = uploads.get(uploadId);
				if (!upload || upload.key !== key) throw new Error("No upload");
				const etag = `part-${partNumber}-${bytes.length}`;
				upload.parts.set(partNumber, { bytes, etag });
				return { partNumber, etag };
			},
			complete: async (parts: Array<{ partNumber: number; etag: string }>) => {
				const upload = uploads.get(uploadId);
				if (!upload) throw new Error("No upload");
				const chunks = parts.map((part) => {
					const stored = upload.parts.get(part.partNumber);
					if (!stored || stored.etag !== part.etag)
						throw new Error("Bad receipt");
					return stored.bytes;
				});
				const bytes = new Uint8Array(
					chunks.reduce((n, chunk) => n + chunk.length, 0),
				);
				let offset = 0;
				for (const chunk of chunks) {
					bytes.set(chunk, offset);
					offset += chunk.length;
				}
				objects.set(key, bytes);
				uploads.delete(uploadId);
			},
		}),
	};
	const env = {
		ENVIRONMENT: "test",
		API_URL: "https://api.example.test",
		SECRETS_MASTER_KEY: "fictional-test-secret",
		DB: createD1Facade(sqlite),
		SKILL_ARTIFACTS: bucket,
		R2_BUCKET: bucket,
	} as unknown as CloudflareEnv;
	function context(
		org = "fictional-a",
		scopes = ["apps:read", "apps:write"],
	): BaseContext {
		return {
			env,
			db: createDbClient(env.DB),
			organizationId: org,
			authType: "apikey",
			apiKey: { id: "fictional-key", scopes, organizationId: org },
			url: new URL(env.API_URL),
			headers: new Headers(),
		} as BaseContext;
	}
	const caller = context();
	authentication.context = caller;
	// The audit middleware resolves specs by call-path suffix; keep the
	// `resources.` namespace on the client so the registry entries match.
	const resources = createRouterClient(
		{
			resources: {
				requestFileUpload,
				confirmFileUpload,
				confirmChatFileUpload,
				saveChatFile,
				getFile,
			},
		},
		{ context: caller },
	);
	const request = resources.resources.requestFileUpload;
	const confirm = resources.resources.confirmFileUpload;
	const get = resources.resources.getFile;
	async function upload(
		size = 6,
		mimeType = "video/mp4",
		bytes = new Uint8Array(size),
		filename = "demo.bin",
		chatOnly?: true,
	) {
		const ticket = await request({
			workspaceId: W,
			filename,
			mimeType,
			size,
			...(chatOnly ? { chatOnly } : {}),
		});
		const receipts = [];
		for (const part of ticket.parts) {
			const u = new URL(part.url);
			const response = await uploadWorkspaceFilePart(
				new Request(u, {
					method: "PUT",
					body: bytes.slice(
						(part.partNumber - 1) * WORKSPACE_FILE_PART_BYTES,
						part.partNumber * WORKSPACE_FILE_PART_BYTES,
					),
				}),
				env,
				{
					organizationId: "fictional-a",
					workspaceId: W,
					resourceId: ticket.resourceId,
					partNumber: String(part.partNumber),
				},
			);
			expect(response.status).toBe(200);
			receipts.push(
				(await response.json()) as { partNumber: number; etag: string },
			);
		}
		return { ticket, receipts };
	}
	return {
		env,
		sqlite,
		...outputStore,
		context,
		request,
		confirm,
		confirmChat: resources.resources.confirmChatFileUpload,
		saveChat: resources.resources.saveChatFile,
		get,
		upload,
		objects,
		reads,
	};
}

describe("workspace file uploads", () => {
	it("keeps chat uploads out of Files and publishes a sent attachment only when saved", async () => {
		const f = fixture();
		const bytes = new TextEncoder().encode("Hello");
		const { ticket, receipts } = await f.upload(
			bytes.length,
			"text/plain",
			bytes,
			"note.txt",
			true,
		);
		const file = { workspaceId: W, resourceId: ticket.resourceId };
		const scope = { organizationId: "fictional-a", workspaceId: W };
		const chat = { conversationId: crypto.randomUUID(), seq: 19 };
		const input = { ...file, chat };
		const readEvents = vi.fn().mockResolvedValue([]);
		f.env.WORKSPACE_RUNTIME = Object.assign(f.runtime, {
			hasConversation: async () => true,
			readEvents,
		}) as unknown as CloudflareEnv["WORKSPACE_RUNTIME"];

		await expect(
			f.confirm({ ...file, parts: receipts, document: true }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			f.confirmChat({ ...file, parts: receipts }),
		).resolves.toMatchObject({
			resourceId: file.resourceId,
			filename: "note.txt",
			mimeType: "text/plain",
		});
		await f.confirmChat({ ...file, parts: receipts });
		expect(listWorkspaceResourceSummaries(f.tenant, scope)).toEqual([]);
		expect(
			f.objectSql.prepare("SELECT count(*) AS n FROM os_outputs").get()?.n,
		).toBe(0);
		await expect(f.get(file)).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(f.get(input)).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(f.saveChat(input)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		readEvents.mockResolvedValue([
			{
				type: "turn.started",
				seq: chat.seq,
				conversationId: chat.conversationId,
				attachments: [{ outputId: file.resourceId, chatOnly: true }],
			},
		]);
		await expect(
			f.get({ ...file, chat: { ...chat, seq: 20 } }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const { url } = await f.get(input);
		expect(readEvents).toHaveBeenLastCalledWith(scope, {
			conversationId: chat.conversationId,
			after: 18,
			limit: 1,
		});
		const media = new URL(url.replace(/^\/api/, ""), f.env.API_URL);
		const params = { ...scope, resourceId: file.resourceId };
		const response = await serveWorkspaceFile(
			new Request(media),
			f.env,
			params,
		);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("Hello");
		media.searchParams.set("seq", "20");
		expect(
			(await serveWorkspaceFile(new Request(media), f.env, params)).status,
		).toBe(403);

		const saved = { outputId: file.resourceId };
		await expect(f.saveChat(input)).resolves.toEqual(saved);
		await expect(f.saveChat(input)).resolves.toEqual(saved);
		expect(
			f.objectSql.prepare("SELECT count(*) AS n FROM os_outputs").get()?.n,
		).toBe(1);
		await expect(f.get(file)).resolves.toMatchObject({ filename: "note.txt" });
	});

	it("makes a newly attached file visible to the agent, then removes it from that read", async () => {
		const f = fixture();
		const { ticket, receipts } = await f.upload();
		const scope = { organizationId: "fictional-a", workspaceId: W };
		expect(listWorkspaceResourceSummaries(f.tenant, scope)).toEqual([]);
		const { resource } = await f.confirm({
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
		});
		// A file uploaded here is Tedix's own: no connected account behind it.
		expect(listWorkspaceResourceSummaries(f.tenant, scope)).toEqual([
			{
				id: resource.id,
				name: resource.name,
				kind: "file",
				status: "active",
				slot: null,
				providerId: "tedix",
				providerResourceId: resource.id,
				connectionScope: "tenant",
				connectionInstanceId: null,
				personalOwnerUserId: null,
				providerAccess: null,
			},
		]);
		const client = createRouterClient(osWorkspaceResourceProcedures, {
			context: f.context(),
		});
		await client.remove({
			workspaceId: W,
			resourceId: resource.id,
			expectedUpdatedAt: resource.updatedAt,
		});
		expect(listWorkspaceResourceSummaries(f.tenant, scope)).toEqual([]);
	});
	it("preserves document and resource rows when the store is unavailable", async () => {
		const f = fixture();
		const { ticket, receipts } = await f.upload();
		f.state.active = false;
		const input = {
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
		};
		await expect(f.confirm({ ...input, document: true })).rejects.toThrow(
			"store is unavailable",
		);
		expect(
			f.sqlite.prepare("SELECT count(*) AS n FROM os_workspace_resources").get()
				?.n,
		).toBe(0);
		await expect(f.confirm(input)).rejects.toThrow("store is unavailable");
		expect(
			f.sqlite.prepare("SELECT count(*) AS n FROM os_workspace_resources").get()
				?.n,
		).toBe(0);
		expect(
			f.objectSql.prepare("SELECT count(*) AS n FROM os_outputs").get()?.n,
		).toBe(0);
	});
	it("confirms a binary upload into one Resource and Output and retries without duplicates", async () => {
		const f = fixture();
		const { ticket, receipts } = await f.upload();
		const input = {
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
			document: true,
		};
		const first = await f.confirm(input);
		const second = await f.confirm(input);
		expect(second.outputId).toBe(first.outputId);
		expect(
			f.objectSql
				.prepare("SELECT id, metadata FROM os_workspace_resources ORDER BY id")
				.all(),
		).toEqual(
			f.sqlite
				.prepare("SELECT id, metadata FROM os_workspace_resources ORDER BY id")
				.all(),
		);
		expect(first.resource.metadata).toEqual({
			mimeType: "application/octet-stream",
			size: 6,
		});
		// The file, and the document's binding to its Doc editor gadget.
		expect(
			f.sqlite
				.prepare(
					"SELECT resource_type FROM os_workspace_resources ORDER BY resource_type",
				)
				.all()
				.map((row) => row.resource_type),
		).toEqual(["file", "output"]);
		const binding = f.sqlite
			.prepare(
				"SELECT r.provider_resource_id AS output_id, g.status AS gadget_status FROM os_workspace_resources r JOIN os_gadgets g ON g.id = json_extract(r.metadata, '$.gadgetId') WHERE r.resource_type = 'output'",
			)
			.get();
		expect(binding).toEqual({
			output_id: first.outputId,
			gadget_status: "active",
		});
		expect(
			f.objectSql.prepare("SELECT COUNT(*) AS n FROM os_outputs").get()?.n,
		).toBe(1);
		for (const table of ["os_outputs", "os_output_revisions"])
			expect(
				f.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n,
			).toBe(0);
		// The body is in R2; the object row keeps the pointer and an empty body.
		const stored = f.objectSql
			.prepare(
				"SELECT content, organization_id, content_sha256, content_bytes, body_r2_key FROM os_output_revisions",
			)
			.get()!;
		expect(stored.content).toBe("");
		const { content } = await hydrateOutputRevision({
			content: "",
			organizationId: stored.organization_id,
			contentSha256: stored.content_sha256,
			contentBytes: stored.content_bytes,
			bodyR2Key: stored.body_r2_key,
		} as unknown as OsOutputRevisionRow);
		expect(JSON.parse(content).file.resourceId).toBe(ticket.resourceId);
		const output = await createRouterClient(osOutputProcedures.get, {
			context: f.context(),
		})({ outputId: first.outputId });
		expect(output.currentRevision.content).toMatchObject({
			kind: "document",
			file: { workspaceId: W, resourceId: ticket.resourceId },
		});
		expect(output.currentRevision.accessEnvelope).toEqual({
			version: 1,
			sources: [],
		});
		const file = await f.get({ workspaceId: W, resourceId: ticket.resourceId });
		const url = new URL(file.url.replace(/^\/api/, ""), f.env.API_URL);
		const params = {
			organizationId: "fictional-a",
			workspaceId: W,
			resourceId: ticket.resourceId,
		};
		const response = await serveWorkspaceFile(
			new Request(url, { headers: { Range: "bytes=1-3" } }),
			f.env,
			params,
		);
		expect(response.status).toBe(206);
		expect(response.headers.get("Content-Range")).toBe("bytes 1-3/6");
		expect((await response.arrayBuffer()).byteLength).toBe(3);
		expect(
			(
				await serveWorkspaceFile(
					new Request(url, { headers: { Range: "bytes=-2" } }),
					f.env,
					params,
				)
			).headers.get("Content-Range"),
		).toBe("bytes 4-5/6");
		expect(
			(
				await serveWorkspaceFile(
					new Request(url, { headers: { Range: "bytes=9-" } }),
					f.env,
					params,
				)
			).status,
		).toBe(416);
		// A previously minted URL cannot survive resource revocation.
		f.sqlite.exec("UPDATE os_workspace_resources SET status='removed'");
		expect(
			(await serveWorkspaceFile(new Request(url), f.env, params)).status,
		).toBe(404);
	});
	it("attaches, reopens and removes a local file on the resource alone, with audit evidence", async () => {
		const f = fixture();
		const { ticket, receipts } = await f.upload();
		const input = {
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
		};
		const first = await f.confirm(input);
		expect(first.outputId).toBeUndefined();
		expect(first.resource.providerId).toBe("tedix");
		expect(first.resource.resourceType).toBe("file");
		expect(
			f.objectSql.prepare("SELECT COUNT(*) AS n FROM os_outputs").get()?.n,
		).toBe(0);
		expect(
			f.objectSql.prepare("SELECT COUNT(*) AS n FROM os_output_revisions").get()
				?.n,
		).toBe(0);
		const file = await f.get({
			workspaceId: W,
			resourceId: ticket.resourceId,
		});
		const url = new URL(file.url.replace(/^\/api/, ""), f.env.API_URL);
		const params = {
			organizationId: "fictional-a",
			workspaceId: W,
			resourceId: ticket.resourceId,
		};
		const response = await serveWorkspaceFile(new Request(url), f.env, params);
		expect(response.status).toBe(200);
		// A retry keeps the retained resource without minting a document.
		const retry = await f.confirm(input);
		expect(retry.outputId).toBeUndefined();
		expect(
			f.objectSql.prepare("SELECT COUNT(*) AS n FROM os_outputs").get()?.n,
		).toBe(0);
		const remove = createRouterClient(
			{ resources: osWorkspaceResourceProcedures },
			{ context: f.context() },
		).resources.remove;
		const removed = await remove({
			workspaceId: W,
			resourceId: ticket.resourceId,
			expectedUpdatedAt: first.resource.updatedAt,
		});
		expect(removed.resource.status).toBe("removed");
		await expect(
			f.get({ workspaceId: W, resourceId: ticket.resourceId }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(
			(await serveWorkspaceFile(new Request(url), f.env, params)).status,
		).toBe(404);
		const actions = f.sqlite
			.prepare(
				"SELECT action FROM audit_events WHERE resource_id = ? ORDER BY action",
			)
			.all(ticket.resourceId)
			.map((row) => (row as { action: string }).action);
		// The retry confirm is a second governance event, not a deduplicated no-op.
		expect(actions).toEqual([
			"os.workspace_file.upload_confirmed",
			"os.workspace_file.upload_confirmed",
			"os.workspace_file.upload_requested",
			"os.workspace_resource.removed",
		]);
	});
	it("publishes the document later when a retained file is confirmed again with document", async () => {
		const f = fixture();
		const { ticket, receipts } = await f.upload();
		const input = {
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
		};
		await f.confirm(input);
		expect(
			f.objectSql.prepare("SELECT COUNT(*) AS n FROM os_outputs").get()?.n,
		).toBe(0);
		const published = await f.confirm({ ...input, document: true });
		expect(published.outputId).toBe(ticket.resourceId);
		expect(
			f.sqlite
				.prepare(
					"SELECT COUNT(*) AS n FROM os_workspace_resources WHERE resource_type = 'output'",
				)
				.get()?.n,
		).toBe(1);
		expect(
			f.objectSql.prepare("SELECT COUNT(*) AS n FROM os_outputs").get()?.n,
		).toBe(1);
		const output = await createRouterClient(osOutputProcedures.get, {
			context: f.context(),
		})({ outputId: ticket.resourceId });
		expect(output.currentRevision.content).toMatchObject({
			kind: "document",
			file: { workspaceId: W, resourceId: ticket.resourceId },
		});
	});
	it("binds tenant, workspace, scope and private owner before issuing capabilities", async () => {
		const f = fixture();
		const { ticket, receipts } = await f.upload();
		await expect(
			createRouterClient(confirmFileUpload, {
				context: f.context("fictional-b"),
			})({ workspaceId: W, resourceId: ticket.resourceId, parts: receipts }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			createRouterClient(requestFileUpload, {
				context: f.context("fictional-a", ["apps:read"]),
			})({
				workspaceId: W,
				filename: "test.pdf",
				mimeType: "application/pdf",
				size: 10,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		f.sqlite.exec(
			"UPDATE os_workspaces SET visibility='private', owner_user_id='robin'",
		);
		await expect(
			f.confirm({
				workspaceId: W,
				resourceId: ticket.resourceId,
				parts: receipts,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
	it("rejects unconfirmed reads, incomplete receipts, oversized files and mismatched bytes", async () => {
		const f = fixture();
		const ticket = await f.request({
			workspaceId: W,
			filename: "test.pdf",
			mimeType: "application/pdf",
			size: 10,
		});
		await expect(
			f.get({ workspaceId: W, resourceId: ticket.resourceId }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const params = {
			organizationId: "fictional-a",
			workspaceId: W,
			resourceId: ticket.resourceId,
			partNumber: "1",
		};
		expect(
			(
				await uploadWorkspaceFilePart(
					new Request(ticket.parts[0]!.url, {
						method: "PUT",
						body: new Uint8Array(11),
					}),
					f.env,
					params,
				)
			).status,
		).toBe(413);
		expect(
			(
				await uploadWorkspaceFilePart(
					new Request(ticket.parts[0]!.url, {
						method: "PUT",
						body: new Uint8Array(9),
					}),
					f.env,
					params,
				)
			).status,
		).toBe(400);
		await expect(
			f.request({
				workspaceId: W,
				filename: "too-big.bin",
				mimeType: "application/octet-stream",
				size: WORKSPACE_FILE_MAX_BYTES + 1,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const max = await f.request({
			workspaceId: W,
			filename: "max.bin",
			mimeType: "application/octet-stream",
			size: WORKSPACE_FILE_MAX_BYTES,
		});
		expect(max.parts).toHaveLength(25);
		expect(max.parts[24]?.size).toBe(WORKSPACE_FILE_PART_BYTES);
		await expect(
			f.confirm({
				workspaceId: W,
				resourceId: max.resourceId,
				parts: [{ partNumber: 1, etag: "incomplete" }],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
	it("does not treat signed links as session-free public shares or let them cross tenants", async () => {
		const f = fixture();
		const { ticket, receipts } = await f.upload();
		await f.confirm({
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
		});
		const file = await f.get({ workspaceId: W, resourceId: ticket.resourceId });
		const url = new URL(file.url.replace(/^\/api/, ""), f.env.API_URL);
		const params = {
			organizationId: "fictional-a",
			workspaceId: W,
			resourceId: ticket.resourceId,
		};
		authentication.context = {
			...f.context(),
			apiKey: undefined,
			authType: undefined,
		} as BaseContext;
		expect(
			(await serveWorkspaceFile(new Request(url), f.env, params)).status,
		).toBe(401);
		authentication.context = f.context("fictional-b");
		expect(
			(await serveWorkspaceFile(new Request(url), f.env, params)).status,
		).toBe(404);
		authentication.context = f.context();
		url.searchParams.set("sig", "tampered");
		expect(
			(await serveWorkspaceFile(new Request(url), f.env, params)).status,
		).toBe(403);
		const exp = Math.floor(Date.now() / 1000) - 1;
		url.searchParams.set("exp", String(exp));
		url.searchParams.set(
			"sig",
			await workspaceFileSignature(
				f.env.SECRETS_MASTER_KEY,
				"read",
				"fictional-a",
				W,
				ticket.resourceId,
				exp,
			),
		);
		expect(
			(await serveWorkspaceFile(new Request(url), f.env, params)).status,
		).toBe(403);
	});
	it("forces active content to download while allowing video, PDF and image previews", async () => {
		const f = fixture();
		const { ticket, receipts } = await f.upload(6, "text/html");
		await f.confirm({
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
		});
		const file = await f.get({ workspaceId: W, resourceId: ticket.resourceId });
		const url = new URL(file.url.replace(/^\/api/, ""), f.env.API_URL);
		const response = await serveWorkspaceFile(new Request(url), f.env, {
			organizationId: "fictional-a",
			workspaceId: W,
			resourceId: ticket.resourceId,
		});
		expect(response.headers.get("Content-Type")).toBe(
			"application/octet-stream",
		);
		expect(response.headers.get("Content-Disposition")).toMatch(/^attachment/);
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(
			f.objects.has(workspaceFileKey("fictional-b", W, ticket.resourceId)),
		).toBe(false);
	});
});

const ascii = (value: string) => new TextEncoder().encode(value);
const signatures = [
	["application/pdf", ascii("%PDF-1.7")],
	["image/png", new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])],
	["image/jpeg", new Uint8Array([255, 216, 255, 224])],
	["image/gif", ascii("GIF89a")],
	["image/webp", ascii("RIFFxxxxWEBP")],
	[
		"video/webm",
		new Uint8Array([26, 69, 223, 163, 135, 66, 130, 132, 119, 101, 98, 109]),
	],
	[
		"video/mp4",
		new Uint8Array([0, 0, 0, 16, ...ascii("ftypmp42"), 0, 0, 0, 0]),
	],
	[
		"video/quicktime",
		new Uint8Array([0, 0, 0, 16, ...ascii("ftypqt  "), 0, 0, 0, 0]),
	],
	[
		"image/avif",
		new Uint8Array([0, 0, 0, 16, ...ascii("ftypavif"), 0, 0, 0, 0]),
	],
] as const;

describe("workspace file content validation", () => {
	it("keeps legacy audio playable and publishes media without an editor gadget", async () => {
		const f = fixture();
		const bytes = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0, 0, 0, 0]);
		const { ticket, receipts } = await f.upload(
			bytes.length,
			"audio/mpeg",
			bytes,
			"recording.mp3",
		);
		const ref = { workspaceId: W, resourceId: ticket.resourceId };
		const input = { ...ref, parts: receipts, document: true };
		await expect(f.confirm(input)).resolves.toMatchObject({
			outputId: ref.resourceId,
		});
		await expect(f.confirm(input)).resolves.toMatchObject({
			outputId: ref.resourceId,
		});
		expect(
			f.sqlite.prepare("SELECT COUNT(*) AS n FROM os_gadgets").get()?.n,
		).toBe(0);
		const library = await createRouterClient(osOutputProcedures.library, {
			context: f.context(),
		})({ workspaceId: W, limit: 10 });
		expect(library.items).toMatchObject([
			{ output: { id: ref.resourceId }, fileMediaKind: "audio" },
		]);
		const key = workspaceFileKey("fictional-a", W, ref.resourceId) + ".json";
		const manifest = JSON.parse(new TextDecoder().decode(f.objects.get(key)));
		manifest.mimeType = "application/octet-stream";
		f.objects.set(key, ascii(JSON.stringify(manifest)));
		const file = await f.get(ref);
		expect(file.mimeType).toBe("audio/mpeg");
		const url = new URL(file.url.replace(/^\/api/, ""), f.env.API_URL);
		const params = { organizationId: "fictional-a", ...ref };
		const rangeRequest = () =>
			new Request(url, { headers: { Range: "bytes=0-1" } });
		const partial = await serveWorkspaceFile(rangeRequest(), f.env, params);
		expect(partial.status).toBe(206);
		expect(partial.headers.get("Content-Type")).toBe("audio/mpeg");
		expect(partial.headers.get("Content-Disposition")).toMatch(/^inline/);
		f.sqlite.exec("UPDATE os_workspace_resources SET status='removed'");
		expect(
			(await serveWorkspaceFile(rangeRequest(), f.env, params)).status,
		).toBe(404);
	});
	it.each(signatures)(
		"previews verified %s using a bounded R2 range",
		async (mime, signature) => {
			const f = fixture();
			const bytes = new Uint8Array(2048);
			bytes.set(signature);
			const { ticket, receipts } = await f.upload(bytes.length, mime, bytes);
			const result = await f.confirm({
				workspaceId: W,
				resourceId: ticket.resourceId,
				parts: receipts,
			});
			expect(result.resource.metadata).toEqual({
				mimeType: mime,
				size: bytes.length,
			});
			const key = workspaceFileKey("fictional-a", W, ticket.resourceId);
			expect(f.reads.filter((read) => read.key === key)).toEqual([
				{ key, range: { offset: 0, length: 512 } },
			]);
			const file = await f.get({
				workspaceId: W,
				resourceId: ticket.resourceId,
			});
			expect(file.mimeType).toBe(mime);
			const response = await serveWorkspaceFile(
				new Request(new URL(file.url.replace(/^\/api/, ""), f.env.API_URL)),
				f.env,
				{
					organizationId: "fictional-a",
					workspaceId: W,
					resourceId: ticket.resourceId,
				},
			);
			expect(response.headers.get("Content-Type")).toBe(mime);
			expect(response.headers.get("Content-Disposition")).toMatch(/^inline/);
		},
	);
	it.each(signatures)(
		"downloads spoofed %s as octet-stream, including on retry",
		async (mime, signature) => {
			expect(workspaceFileMimeMatches(mime, signature.slice(0, 2))).toBe(false);
			expect(workspaceFileMimeMatches(mime, ascii("%PDF-1.7"))).toBe(
				mime === "application/pdf",
			);
			const f = fixture();
			const bytes = ascii("<html><script>alert(1)</script></html>");
			const { ticket, receipts } = await f.upload(bytes.length, mime, bytes);
			const input = {
				workspaceId: W,
				resourceId: ticket.resourceId,
				parts: receipts,
			};
			for (let retry = 0; retry < 2; retry++) {
				const result = await f.confirm(input);
				expect(result.resource.metadata?.mimeType).toBe(
					"application/octet-stream",
				);
			}
			const file = await f.get({
				workspaceId: W,
				resourceId: ticket.resourceId,
			});
			expect(file.mimeType).toBe("application/octet-stream");
			const response = await serveWorkspaceFile(
				new Request(new URL(file.url.replace(/^\/api/, ""), f.env.API_URL)),
				f.env,
				{
					organizationId: "fictional-a",
					workspaceId: W,
					resourceId: ticket.resourceId,
				},
			);
			expect(response.headers.get("Content-Type")).toBe(
				"application/octet-stream",
			);
			expect(response.headers.get("Content-Disposition")).toMatch(
				/^attachment/,
			);
		},
	);
	it("serves a non-video octet-stream upload named .mov as an attachment", async () => {
		const f = fixture();
		const bytes = ascii("Not a QuickTime movie");
		const { ticket, receipts } = await f.upload(
			bytes.length,
			"application/octet-stream",
			bytes,
			"clip.mov",
		);
		const ref = { workspaceId: W, resourceId: ticket.resourceId };
		await f.confirm({ ...ref, parts: receipts });
		const file = await f.get(ref);
		const response = await serveWorkspaceFile(
			new Request(new URL(file.url.replace(/^\/api/, ""), f.env.API_URL)),
			f.env,
			{ organizationId: "fictional-a", ...ref },
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe(
			"application/octet-stream",
		);
		expect(response.headers.get("Content-Disposition")).toMatch(/^attachment/);
	});
	it("keeps SVG, HTML and unvalidated legacy manifests attachment-only", async () => {
		for (const mime of ["image/svg+xml", "text/html"]) {
			expect(workspaceFileInlineMime(mime)).toBeNull();
			expect(workspaceFileMimeMatches(mime, ascii("%PDF-1.7"))).toBe(false);
		}
		const f = fixture();
		const { ticket, receipts } = await f.upload();
		await f.confirm({
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
		});
		const key = `${workspaceFileKey("fictional-a", W, ticket.resourceId)}.json`;
		const manifest = JSON.parse(new TextDecoder().decode(f.objects.get(key)));
		delete manifest.mimeValidated;
		manifest.mimeType = "video/mp4";
		f.objects.set(key, ascii(JSON.stringify(manifest)));
		expect(
			(await f.get({ workspaceId: W, resourceId: ticket.resourceId })).mimeType,
		).toBe("application/octet-stream");
	});
	it("sanitizes names in the manifest, Resource, Output and download header", async () => {
		const f = fixture();
		const { ticket, receipts } = await f.upload(
			6,
			"text/html",
			new Uint8Array(6),
			" a/\\b\r\n\t\u007f\u0085.html ",
		);
		const result = await f.confirm({
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
			document: true,
		});
		expect(result.resource.name).toBe("ab.html");
		expect(
			f.objectSql.prepare("SELECT title FROM os_outputs").get()?.title,
		).toBe("ab.html");
		const file = await f.get({ workspaceId: W, resourceId: ticket.resourceId });
		expect(file.filename).toBe("ab.html");
		const response = await serveWorkspaceFile(
			new Request(new URL(file.url.replace(/^\/api/, ""), f.env.API_URL)),
			f.env,
			{
				organizationId: "fictional-a",
				workspaceId: W,
				resourceId: ticket.resourceId,
			},
		);
		expect(response.headers.get("Content-Disposition")).toBe(
			"attachment; filename*=UTF-8''ab.html",
		);
		for (const [name, expected] of [
			["x".repeat(300), "x".repeat(255)],
			["/\\\r\n", "file"],
		]) {
			expect(
				WorkspaceFileMetadataSchema.parse({
					filename: name,
					mimeType: "text/plain",
					size: 1,
				}).filename,
			).toBe(expected);
		}
	});
});

describe("workspace file readable text", () => {
	it("stores a spreadsheet's cells on its document and validates its type", async () => {
		const f = fixture();
		const bytes = await buildXlsx({
			kind: "sheet",
			columns: ["Item", "Count", "Price"],
			rows: [
				["Paper", 2, 3.5],
				["Ink", 1, 10],
			],
		});
		const mime =
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
		const { ticket, receipts } = await f.upload(
			bytes.length,
			mime,
			bytes,
			"Supplies.xlsx",
		);
		const result = await f.confirm({
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
			document: true,
		});
		expect(result.resource.metadata?.mimeType).toBe(mime);
		const output = await createRouterClient(osOutputProcedures.get, {
			context: f.context(),
		})({ outputId: result.outputId! });
		const content = output.currentRevision.content;
		if (content.kind !== "document") throw new Error("expected a document");
		expect(content.file?.resourceId).toBe(ticket.resourceId);
		// The document stays a read-only preview; the text rides on the file.
		expect(content.blocks).toEqual([]);
		const table = content.file?.extract?.find(
			(block) => block.type === "table",
		);
		expect(table).toMatchObject({
			type: "table",
			headers: ["Row", "A", "B", "C"],
			rows: [
				["1", "Item", "Count", "Price"],
				["2", "Paper", "2", "3.5"],
				["3", "Ink", "1", "10"],
			],
		});
		// The whole text is kept for the workspace's agent to read in parts.
		const kept = JSON.parse(
			new TextDecoder().decode(
				f.objects.get(
					workspaceFileTextKey("fictional-a", W, ticket.resourceId),
				),
			),
		);
		expect(kept).toEqual({
			status: "text",
			text: "## Sheet1\n\n| Row | A | B | C |\n| 1 | Item | Count | Price |\n| 2 | Paper | 2 | 3.5 |\n| 3 | Ink | 1 | 10 |",
		});
		// Still served as a download, never rendered by the browser.
		const file = await f.get({ workspaceId: W, resourceId: ticket.resourceId });
		const response = await serveWorkspaceFile(
			new Request(new URL(file.url.replace(/^\/api/, ""), f.env.API_URL)),
			f.env,
			{
				organizationId: "fictional-a",
				workspaceId: W,
				resourceId: ticket.resourceId,
			},
		);
		expect(response.headers.get("Content-Disposition")).toMatch(/^attachment/);
	});

	it("keeps an unreadable office file as a plain upload", async () => {
		const f = fixture();
		const bytes = ascii("PK\u0003\u0004 not really a workbook");
		const { ticket, receipts } = await f.upload(
			bytes.length,
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
			bytes,
			"broken.xlsx",
		);
		const result = await f.confirm({
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
			document: true,
		});
		const output = await createRouterClient(osOutputProcedures.get, {
			context: f.context(),
		})({ outputId: result.outputId! });
		expect(output.currentRevision.content).toEqual({
			kind: "document",
			blocks: [],
			richText: { type: "doc", content: [] },
			file: { workspaceId: W, resourceId: ticket.resourceId },
		});
	});

	async function keptText(
		f: ReturnType<typeof fixture>,
		bytes: Uint8Array,
		mime: string,
		filename: string,
	) {
		const { ticket, receipts } = await f.upload(
			bytes.length,
			mime,
			bytes,
			filename,
		);
		const result = await f.confirm({
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
			document: true,
		});
		return {
			resourceId: ticket.resourceId,
			mimeType: result.resource.metadata?.mimeType,
			kept: JSON.parse(
				new TextDecoder().decode(
					f.objects.get(
						workspaceFileTextKey("fictional-a", W, ticket.resourceId),
					),
				),
			) as { status: string; text: string },
		};
	}

	it("keeps every line of a 2,000-line Markdown file for the agent", async () => {
		const lines = Array.from(
			{ length: 2_000 },
			(_, index) => `- Punkt ${index + 1}: geprüft ✓`,
		);
		lines[0] = "# Prüfliste";
		lines[1_999] = "The last line names the owner: Jordan Example.";
		const bytes = new TextEncoder().encode(`${lines.join("\n")}\n`);
		const f = fixture();
		// Browsers send Markdown with its type, with no type, or as plain text.
		for (const mime of [
			"text/markdown",
			"application/octet-stream",
			"text/plain",
		]) {
			const { mimeType, kept } = await keptText(f, bytes, mime, "Checklist.md");
			expect(mimeType).toBe(mime);
			expect(kept.status).toBe("text");
			const read = kept.text.split("\n");
			expect(read).toHaveLength(2_000);
			expect(read[0]).toBe("# Prüfliste");
			expect(read.at(-1)).toBe(
				"The last line names the owner: Jordan Example.",
			);
		}
	});

	it("keeps the text of code and config files whatever type the browser sent", async () => {
		const f = fixture();
		for (const [filename, mime] of [
			["notes.txt", "text/plain"],
			["settings.json", "application/json"],
			["main.ts", "video/mp2t"],
			["deploy.sh", "application/x-sh"],
			["config.yaml", "application/octet-stream"],
		] as const) {
			const text = `first line of ${filename}\r\nsecond line`;
			const { kept } = await keptText(
				f,
				new TextEncoder().encode(text),
				mime,
				filename,
			);
			expect(kept).toEqual({
				status: "text",
				text: `first line of ${filename}\nsecond line`,
			});
		}
	});

	it.each(["Dockerfile", "Makefile", "LICENSE"])(
		"keeps every line of extensionless %s while serving it as a download",
		async (filename) => {
			const f = fixture();
			const lines = Array.from(
				{ length: 2_000 },
				(_, index) => `line ${index + 1}: geprüft ✓`,
			);
			const { resourceId, mimeType, kept } = await keptText(
				f,
				new TextEncoder().encode(lines.join("\n")),
				"application/octet-stream",
				filename,
			);
			expect(mimeType).toBe("application/octet-stream");
			expect(kept).toEqual({ status: "text", text: lines.join("\n") });
			const file = await f.get({ workspaceId: W, resourceId });
			const response = await serveWorkspaceFile(
				new Request(new URL(file.url.replace(/^\/api/, ""), f.env.API_URL)),
				f.env,
				{ organizationId: "fictional-a", workspaceId: W, resourceId },
			);
			expect(response.headers.get("Content-Type")).toBe(
				"application/octet-stream",
			);
			expect(response.headers.get("Content-Disposition")).toMatch(
				/^attachment/,
			);
			for (const invalid of [0, 0xff]) {
				const bytes = new Uint8Array(2_000).fill(0x61);
				bytes[1_999] = invalid;
				const binary = await keptText(
					f,
					bytes,
					"application/octet-stream",
					filename,
				);
				expect(binary.mimeType).toBe("application/octet-stream");
				expect(binary.kept).toEqual({ status: "unsupported", text: "" });
			}
		},
	);

	it("reports a binary file named .txt as having no text, never as garbled text", async () => {
		const f = fixture();
		const png = new Uint8Array([
			137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
		]);
		const image = await keptText(f, png, "text/plain", "photo.txt");
		expect(image.mimeType).toBe("application/octet-stream");
		expect(image.kept).toEqual({ status: "unsupported", text: "" });
		// No zero byte, but not UTF-8 either: Latin-1 text past the checked start.
		const latin = new Uint8Array(2_000).fill(0x61);
		latin[1_500] = 0xe9;
		const legacy = await keptText(f, latin, "text/plain", "old-export.txt");
		expect(legacy.mimeType).toBe("text/plain");
		expect(legacy.kept).toEqual({ status: "unsupported", text: "" });
	});
});
