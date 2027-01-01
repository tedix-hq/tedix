import { mintWorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import { createOsAppRuntimeRouter } from "./os-app-runtime";
import { workspaceFileKey } from "@tedix/api-contract/schemas/workspace-files";
import { OS_OUTPUT_ZIP_MIB_LIMIT } from "@tedix/api-contract/schemas/os-output-bulk";
import { listWorkspaceResourceSummaries } from "@tedix/db/queries/durable-sqlite/workspace-resources";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import {
	createWorkspaceTestCore,
	workspaceTestRequest,
} from "../../../test/workspace-test-core";
import type { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import {
	coreDb,
	trackCoreStoreWork,
	withCoreStore,
} from "@tedix/db/core-store/scope";
import { getAuditEventsByResource } from "@tedix/db/queries/audit/search";
import { createOsShareLink } from "@tedix/db/queries/os-shares";
import { createPersonalResourceDelegation } from "@tedix/db/queries/personal-resource-delegations";
import { personalDelegationSource } from "../../services/personal-resource-delegation-source";
import { describe, it, expect, onTestFinished, vi } from "vite-plus/test";
import { env as workerEnv } from "cloudflare:workers";
import { unzipSync } from "fflate";
import { Hono } from "hono";
import { registerExportsAndRenders } from "../../http/exports-and-renders";
import type { BaseContext } from "../orpc";
import { userContext } from "../test-context";
import { osOutputProcedures } from "./os-workspace-outputs";
import { osWorkspaceResourceProcedures } from "./os-workspace-resources";
import { osWorkspacesContractRouter } from "./os-workspaces";
import { uploadImageBytes, deleteCfImage } from "../../lib/cf-images";
import { handleOsShareFile, serveOsShareFile } from "../../lib/os-share-files";
import { openOsShareSession } from "../../lib/os-share-redemption";
import { workspaceFileAction } from "../../services/workspace-file-action";
import {
	indexOlderUploads,
	undoOlderUploads,
	type UploadTextWrite,
} from "../../services/older-upload-text";
import { saveWorkspaceImage } from "../../services/workspace-image";
import {
	requestFileUpload,
	confirmFileUpload,
	confirmChatFileUpload,
	saveChatFile,
	getFile,
} from "./os-workspace-files";
import {
	previewWorkspaceFileImage as previewImage,
	uploadWorkspaceFilePart as uploadPart,
	serveWorkspaceFile as serveFile,
} from "../../lib/workspace-file-routes";
import { readWorkspaceFileManifest } from "../../lib/workspace-file-manifest";
import {
	storeWorkspaceFilePart,
	streamWorkspaceFile,
	workspaceFileSignature,
	workspaceFileMimeMatches,
	workspaceFileInlineMime,
} from "../../lib/workspace-files";
import {
	WORKSPACE_FILE_MAX_BYTES,
	WORKSPACE_FILE_PART_BYTES,
	WorkspaceFileMetadataSchema,
	type WorkspaceFileSource,
} from "@tedix/api-contract/schemas/workspace-files";
import { buildXlsx } from "../../lib/ooxml/xlsx";
import { buildDocx } from "../../lib/ooxml/docx";
import { buildPptx } from "../../lib/ooxml/pptx";
import { workspaceFileTextKey } from "@tedix/api-contract/utils/workspace-file-text";

const W = "10000000-0000-4000-8000-000000000001";
const serveWorkspaceFile: typeof serveFile = (request, env, params) =>
	withCoreStore(env, () => serveFile(request, env, params));
const uploadWorkspaceFilePart: typeof uploadPart = (request, env, params) =>
	withCoreStore(env, () => uploadPart(request, env, params));
const previewWorkspaceFileImage: typeof previewImage = (context, ...args) =>
	withCoreStore(context.env, () => previewImage(context, ...args));
const count = (db: DatabaseSync, table: string) =>
	db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n;
const ascii = (value: string) => new TextEncoder().encode(value);
// Exercise the real authorization middleware with an already-authenticated fictional caller.
const authentication = vi.hoisted(() => ({
	context: null as BaseContext | null,
}));
vi.mock("../orpc", async (importOriginal) => ({
	...(await importOriginal<typeof import("../orpc")>()),
	createContext: () => authentication.context!,
}));

vi.mock("../../lib/cf-images", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/cf-images")>()),
	uploadImageBytes: vi.fn(),
	deleteCfImage: vi.fn(),
}));

async function fixture() {
	const { db, engine, url } = await createWorkspaceTestCore(
		"fictional-a",
		"fictional-b",
	);
	await engine.exec(
		`INSERT INTO os_workspaces (id,organization_id,name,status,created_by_kind,created_by_id,created_at,updated_at) VALUES ('${W}','fictional-a','Files','active','user','robin','2026-01-01','2026-01-01')`,
	);
	const outputStore = workspaceOutputFixture(db);
	const objects = new Map<string, Uint8Array>();
	const objectMetadata = new Map<
		string,
		{ etag: string; customMetadata?: Record<string, string> }
	>();
	const uploads = new Map<
		string,
		{ key: string; parts: Map<number, { etag: string; bytes: Uint8Array }> }
	>();
	const reads: Array<{
		key: string;
		range?: { offset: number; length: number };
	}> = [];
	const readArrayBuffer = vi.fn(async (bytes: Uint8Array) => bytes.buffer);
	const bucket = {
		put: async (
			key: string,
			value: string | Uint8Array | ReadableStream,
			options?: R2PutOptions,
		) => {
			if (options?.onlyIf && objects.has(key)) return null;
			const bytes =
				typeof value === "string"
					? ascii(value)
					: value instanceof Uint8Array
						? value
						: new Uint8Array(await new Response(value).arrayBuffer());
			objects.set(key, bytes);
			const metadata = {
				etag: crypto.randomUUID(),
				customMetadata: options?.customMetadata,
			};
			objectMetadata.set(key, metadata);
			return metadata;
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
				body: new Blob([Uint8Array.from(slice)]).stream(),
				arrayBuffer: () => readArrayBuffer(slice),
				blob: async () => new Blob([await readArrayBuffer(slice)]),
				json: async () => JSON.parse(new TextDecoder().decode(bytes)),
			};
		},
		head: async (key: string) => {
			const bytes = objects.get(key);
			return bytes ? { size: bytes.length, ...objectMetadata.get(key) } : null;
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
				return { size: bytes.length };
			},
		}),
	};
	const env = {
		ENVIRONMENT: "test",
		API_URL: "https://api.example.test",
		SECRETS_MASTER_KEY: "fictional-test-secret",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		SKILL_ARTIFACTS: bucket,
		R2_BUCKET: bucket,
	} as unknown as CloudflareEnv;
	function context(
		org = "fictional-a",
		scopes = ["apps:read", "apps:write"],
	): BaseContext {
		return {
			env,
			db,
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
		{ context: caller, interceptors: [workspaceTestRequest] },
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
		source?: WorkspaceFileSource,
		versionOfOutputId?: string,
	) {
		const ticket = await request({
			workspaceId: W,
			filename,
			mimeType,
			size,
			...(chatOnly ? { chatOnly } : {}),
			source,
			versionOfOutputId,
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
	const params = (resourceId: string) => ({
		organizationId: "fictional-a",
		workspaceId: W,
		resourceId,
	});
	const mediaUrl = (url: string) =>
		new URL(url.replace(/^\/api/, ""), env.API_URL);
	// Mint a signed read URL and fetch it, as the browser would.
	async function serve(resourceId: string, init?: RequestInit) {
		const file = await get({ workspaceId: W, resourceId });
		return serveWorkspaceFile(
			new Request(mediaUrl(file.url), init),
			env,
			params(resourceId),
		);
	}
	const fileEvents = async () =>
		(
			await engine.query(
				"SELECT seq FROM os_workspace_events WHERE workspace_id = $1 AND kind = 'files'",
				[W],
			)
		).rows.length;
	return {
		env,
		engine,
		fileEvents,
		...outputStore,
		context,
		request,
		confirm,
		confirmChat: resources.resources.confirmChatFileUpload,
		saveChat: resources.resources.saveChatFile,
		get,
		upload,
		params,
		mediaUrl,
		serve,
		objects,
		reads,
		readArrayBuffer,
	};
}

describe("workspace file uploads", () => {
	it("lets a private app contributor publish and resolve their own photos without Files or build access", async () => {
		const f = await fixture();
		const organizationId = "fictional-a";
		const gadgetId = "20000000-0000-4000-8000-000000000001";
		const revisionId = "30000000-0000-4000-8000-000000000001";
		const scope = { workspaceId: W, gadgetId };
		const grants = [
			{ slot: "workspace_files", operations: ["outputs.versions"] },
		];
		const appManifest = {
			entry: "tedix:runtime/v1",
			capabilities: ["workspaceFiles.uploadPhoto"],
			resourceGrants: grants,
		};
		await f.engine.exec(`
			UPDATE os_workspaces SET visibility = 'private', owner_user_id = 'robin' WHERE id = '${W}';
			INSERT INTO organization_members (id, organization_id, user_id, email, role, status)
			VALUES ('robin-member', 'fictional-a', 'robin', 'robin@example.test', 'owner', 'active'),
				('lee-member', 'fictional-a', 'lee', 'lee@example.test', 'member', 'active');
			INSERT INTO os_workspace_collaborators (id, organization_id, workspace_id, user_id)
			VALUES ('lee-collaborator', 'fictional-a', '${W}', 'lee');
			INSERT INTO os_workspace_access_edges
				(id, organization_id, workspace_id, target_user_id, kind, edge_key, sharer_user_id, role)
			VALUES ('lee-grant', 'fictional-a', '${W}', 'lee', 'user', 'user:robin', 'robin', 'use');
			INSERT INTO os_gadgets (id, organization_id, workspace_id, name, current_revision_id, created_by_kind, created_by_id)
			VALUES ('${gadgetId}', 'fictional-a', '${W}', 'Receipt Review', '${revisionId}', 'user', 'robin');
		`);
		await f.engine.query(
			"INSERT INTO os_gadget_revisions (id, organization_id, gadget_id, revision, manifest, created_by_kind, created_by_id) VALUES ($1, $2, $3, 1, $4, 'user', 'robin')",
			[revisionId, organizationId, gadgetId, JSON.stringify(appManifest)],
		);
		const actor = (sub: string) => ({
			...f.context(),
			authType: "user" as const,
			apiKey: undefined,
			user: { sub, permissions: ["os:read", "os:author"] },
			userRole: sub === "robin" ? ("owner" as const) : ("member" as const),
		});
		const resources = (sub: string) =>
			createRouterClient(osWorkspacesContractRouter, {
				context: actor(sub),
				interceptors: [workspaceTestRequest],
			}).resources;
		const grant = async (sub: string, role: "use" | "build") =>
			(
				await mintWorkspaceAppSession(f.env.SECRETS_MASTER_KEY, {
					...scope,
					organizationId,
					revisionId,
					revision: 1,
					grants,
					actorUserId: sub,
					principal: { kind: "user", id: sub },
					role,
				})
			).token;
		const contributor = resources("lee");
		const reviewer = resources("robin");
		const session = await grant("lee", "use");
		const png = signatures.find(([mime]) => mime === "image/png")![1];
		const metadata = {
			filename: "receipt.png",
			mimeType: "image/png",
			size: png.length,
		};
		const request = { ...scope, session, ...metadata };
		await expect(
			contributor.requestAppPhotoUpload({ ...request, session: "invalid" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			contributor.requestFileUpload({ workspaceId: W, ...metadata }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		const ticket = await contributor.requestAppPhotoUpload(request);
		const upload = await readWorkspaceFileManifest(
			f.env,
			organizationId,
			W,
			ticket.resourceId,
		);
		const part = await storeWorkspaceFilePart(f.env, upload!, 1, png);
		expect(part).toBeTruthy();
		const confirmation = {
			...scope,
			session,
			resourceId: ticket.resourceId,
			parts: [part!],
		};
		const reviewerSession = await grant("robin", "build");
		await expect(
			reviewer.confirmAppPhotoUpload({
				...confirmation,
				session: reviewerSession,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			reviewer.confirmFileUpload({
				workspaceId: W,
				resourceId: ticket.resourceId,
				parts: [part!],
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const saved = { outputId: ticket.resourceId };
		await expect(
			contributor.confirmAppPhotoUpload(confirmation),
		).resolves.toEqual(saved);
		await expect(
			contributor.confirmAppPhotoUpload(confirmation),
		).resolves.toEqual(saved);

		const app = createRouterClient(createOsAppRuntimeRouter(), {
			context: {
				...f.context(),
				headers: new Headers({ "X-Service-Binding": "true" }),
			},
			interceptors: [workspaceTestRequest],
		});
		const contributorApp = createRouterClient(createOsAppRuntimeRouter(), {
			context: actor("lee"),
			interceptors: [workspaceTestRequest],
		});
		await expect(
			contributorApp.proposeEdit({
				...scope,
				expectedRevisionId: revisionId,
				edits: [{ path: "client.js", before: "Old text", after: "New text" }],
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		const file = { ...saved, revisionId: saved.outputId };
		const lookup = {
			session,
			operation: "outputs.versions" as const,
			slot: "workspace_files",
		};
		await expect(
			app.capability({ ...lookup, args: { view: "resolve", files: [file] } }),
		).resolves.toMatchObject({ files: [{ ...file, kind: "upload" }] });
		await expect(
			app.capability({ ...lookup, args: { view: "pin", files: [file] } }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			contributor.getFile({ workspaceId: W, resourceId: ticket.resourceId }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		const { rows } = await f.engine.query<{ action: string; actor_id: string }>(
			"SELECT action, actor_id FROM audit_delivery_outbox WHERE resource_id = $1",
			[ticket.resourceId],
		);
		expect(rows).toEqual(
			expect.arrayContaining([
				{ action: "os.workspace_file.upload_requested", actor_id: "lee" },
				{ action: "os.workspace_file.upload_confirmed", actor_id: "lee" },
			]),
		);
		await f.engine.query(
			"UPDATE os_gadget_revisions SET manifest = $1 WHERE id = $2",
			[JSON.stringify({ ...appManifest, capabilities: [] }), revisionId],
		);
		await expect(
			contributor.requestAppPhotoUpload(request),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await f.engine.exec(
			"DELETE FROM os_workspace_access_edges WHERE id = 'lee-grant'",
		);
		await expect(
			contributor.confirmAppPhotoUpload(confirmation),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("copies a reviewed folder in place, continues after a stale upload, and only undoes its own copies", async () => {
		const f = await fixture();
		const { outputs } = createRouterClient(osWorkspacesContractRouter, {
			context: f.context(),
			interceptors: [workspaceTestRequest],
		});
		const office = "application/vnd.openxmlformats-officedocument";
		const uploads = [
			{
				name: "Letter.docx",
				type: `${office}.wordprocessingml.document`,
				folder: "Move",
				kind: "document",
				bytes: (
					await buildDocx(
						{
							kind: "document",
							blocks: [{ type: "paragraph", text: "A fictional letter" }],
						},
						"Letter",
					)
				).bytes,
			},
			{
				name: "Broken.txt",
				type: "text/plain",
				folder: "Move",
				kind: "document",
				bytes: ascii("This revision will not match"),
			},
			{
				name: "Costs.xlsx",
				type: `${office}.spreadsheetml.sheet`,
				folder: "Move/Subfolder",
				kind: "sheet",
				bytes: await buildXlsx({
					kind: "sheet",
					columns: ["Amount"],
					rows: [[42]],
				}),
			},
			{
				name: "Plans.pptx",
				type: `${office}.presentationml.presentation`,
				folder: "Move",
				kind: "presentation",
				bytes: await buildPptx({
					kind: "presentation",
					slides: [{ title: "Fictional plans", bullets: [] }],
				}),
			},
			{
				name: "Notes.md",
				type: "text/markdown",
				folder: "Move/Subfolder",
				kind: "document",
				bytes: ascii("# Fictional notes"),
			},
		];
		const original = [];
		for (const upload of uploads) {
			const { ticket, receipts } = await f.upload(
				upload.bytes.length,
				upload.type,
				upload.bytes,
				upload.name,
			);
			const { outputId } = await f.confirm({
				workspaceId: W,
				resourceId: ticket.resourceId,
				parts: receipts,
				document: true,
				folderPath: upload.folder,
			});
			original.push(await outputs.get({ outputId: outputId! }));
		}
		const unrelated = await outputs.create({
			workspaceId: W,
			kind: "document",
			title: "Existing copy",
			content: "Keep me",
		});
		await outputs.setFolder({
			outputId: unrelated.output.id,
			folderPath: "Move",
		});
		const preview = await outputs.previewEditableCopies({
			workspaceId: W,
			folderPath: "Move",
		});
		expect(preview.files.map(({ title }) => title).sort()).toEqual(
			uploads.map(({ name }) => name).sort(),
		);
		expect(
			preview.files.find(({ title }) => title === "Notes.md"),
		).toMatchObject({
			changes: [expect.stringMatching(/Picture references/)],
		});
		const [first, stale, ...rest] = original.map(
			({ output, currentRevision }) => ({
				outputId: output.id,
				revisionId: currentRevision.id,
			}),
		);
		const payload = {
			workspaceId: W,
			batchId: preview.batchId,
			files: [first!, { ...stale!, revisionId: crypto.randomUUID() }, ...rest],
		};
		const made = await outputs.makeEditableCopies(payload);
		expect(made.files[1]).toMatchObject({
			outputId: stale!.outputId,
			error: expect.stringMatching(/upload changed/),
		});
		const successful = made.files.flatMap((file) =>
			"copyId" in file ? [file] : [],
		);
		expect(successful).toHaveLength(4);
		for (const file of successful) {
			const source =
				uploads[
					original.findIndex(({ output }) => output.id === file.outputId)
				]!;
			expect(
				(await outputs.get({ outputId: file.copyId })).output,
			).toMatchObject({
				folderPath: source.folder,
				kind: source.kind,
				status: "active",
			});
		}
		const retried = await outputs.makeEditableCopies(payload);
		expect(
			retried.files.flatMap((file) => ("copyId" in file ? [file.copyId] : [])),
		).toEqual(successful.map(({ copyId }) => copyId));
		const undone = await outputs.undoEditableCopies({
			workspaceId: W,
			batchId: made.batchId,
			outputIds: [
				...successful.map(({ outputId }) => outputId),
				unrelated.output.id,
			],
		});
		expect(
			undone.files.flatMap((file) => ("copyId" in file ? [file.copyId] : [])),
		).toEqual(successful.map(({ copyId }) => copyId));
		for (const file of successful)
			expect((await outputs.get({ outputId: file.copyId })).output.status).toBe(
				"archived",
			);
		for (const before of original) {
			const after = await outputs.get({ outputId: before.output.id });
			expect(after.output.status).toBe("active");
			expect(after.currentRevision).toEqual(before.currentRevision);
		}
		expect(
			(await outputs.get({ outputId: unrelated.output.id })).output.status,
		).toBe("active");
	});

	it("finds new uploads by their body after confirmation without exposing private files", async () => {
		const f = await fixture();
		const background: Promise<unknown>[] = [];
		const schedule = (task: Promise<unknown>) => {
			background.push(task);
		};
		const context = {
			...f.context(),
			waitUntil(task: Promise<unknown>) {
				trackCoreStoreWork(task);
				schedule(task);
			},
		};
		const confirm = createRouterClient(confirmFileUpload, {
			context,
			interceptors: [
				({ next, ...request }) =>
					withCoreStore(
						f.env,
						() =>
							next({ ...request, context: { ...context, db: coreDb(f.env) } }),
						schedule,
						0,
					),
			],
		});
		const search = createRouterClient(osOutputProcedures.library, {
			context,
			interceptors: [workspaceTestRequest],
		});
		const pdfText = "The paper lantern floats upstream.";
		const docText = "The harbor fence needs another coat.";
		const slideText = "The garden gate opens at dawn.";
		const plainText = "The baker shelves the rye loaves.";
		const conversion = Promise.withResolvers<{
			format: "markdown";
			data: string;
			tokens: number;
		}>();
		const toMarkdown = vi.fn(() => conversion.promise);
		Object.assign(f.env, { AI: { toMarkdown } });

		const docx = await buildDocx(
			{ kind: "document", blocks: [{ type: "paragraph", text: docText }] },
			"Document",
		);
		const pptx = await buildPptx({
			kind: "presentation",
			slides: [{ title: slideText, bullets: [] }],
		});
		const files = [
			[
				"pages.pdf",
				"application/pdf",
				ascii("%PDF-1.4\n%%EOF"),
				pdfText,
				"pdf",
			],
			[
				"letter.docx",
				"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
				docx.bytes,
				docText,
				"docx",
			],
			[
				"deck.pptx",
				"application/vnd.openxmlformats-officedocument.presentationml.presentation",
				pptx,
				slideText,
				"pptx",
			],
			["notes.txt", "text/plain", ascii(plainText), plainText, "text"],
		] as const;

		const confirmed = [];
		try {
			for (const [filename, mimeType, bytes, sentence, fileKind] of files) {
				const { ticket, receipts } = await f.upload(
					bytes.length,
					mimeType,
					bytes,
					filename,
				);
				const saved = await confirm({
					workspaceId: W,
					resourceId: ticket.resourceId,
					parts: receipts,
					document: true,
				});
				confirmed.push({
					filename,
					sentence,
					fileKind,
					outputId: saved.outputId,
				});
			}
			expect((await search({ search: pdfText })).items).toEqual([]);
			// Real projection can save the empty preview before the PDF finishes.
			await f.engine.query(
				"UPDATE workspace_output_index SET body_search_text = '' WHERE output_id = $1",
				[confirmed[0]!.outputId],
			);
		} finally {
			conversion.resolve({
				format: "markdown",
				data: `### Page 1\nCover\n### Page 2\nTable 4\n${pdfText}`,
				tokens: 18,
			});
			await Promise.all(background);
		}
		expect(toMarkdown).toHaveBeenCalledTimes(1);
		expect((await search({ search: pdfText })).items[0]?.pdfMatch).toEqual({
			page: 2,
			snippet: `Table 4 ${pdfText}`,
		});
		expect(
			(await search({ search: "cover lantern" })).items[0]?.pdfMatch,
		).toBeUndefined();
		for (const { filename, sentence, fileKind, outputId } of confirmed) {
			expect((await search({ search: sentence })).items).toMatchObject([
				{ output: { id: outputId, title: filename }, fileKind },
			]);
			await expect(
				f.get({ workspaceId: W, resourceId: outputId! }),
			).resolves.toMatchObject({ filename });
		}
		const dated = {
			createdFrom: "2026-01-01T00:00:00.000Z",
			search: plainText,
		};
		expect((await search(dated)).items).toMatchObject([{ fileKind: "text" }]);
		await f.engine.exec(
			"UPDATE os_workspaces SET visibility='private', owner_user_id='robin'",
		);
		for (const { sentence } of confirmed)
			expect((await search({ search: sentence })).items).toEqual([]);
		expect((await search(dated)).items).toEqual([]);
		// Moving the preview does not grant access to the original workspace's bytes.
		const destination = "10000000-0000-4000-8000-000000000002";
		await f.engine.query(
			`INSERT INTO os_workspaces (id,organization_id,name,status,created_by_kind,created_by_id,created_at,updated_at)
			 VALUES ($1,'fictional-a','Other files','active','user','robin','2026-01-01','2026-01-01')`,
			[destination],
		);
		await f.engine.query(
			"UPDATE workspace_output_index SET workspace_id = $1 WHERE output_id = $2",
			[destination, confirmed[0]!.outputId],
		);
		expect((await search({ search: pdfText })).items).toEqual([]);
	});

	// A wrong write here would put one person's private text, or a stale
	// version's, in front of others across a whole organization.
	it("makes older uploads findable where they are, and undoes only its own unchanged text", async () => {
		const f = await fixture();
		const other = "10000000-0000-4000-8000-000000000002";
		await f.engine.exec(`
			INSERT INTO organization_members (id, organization_id, user_id, email, role, status) VALUES
				('robin-member', 'fictional-a', 'robin', 'robin@example.test', 'member', 'active'),
				('sam-member', 'fictional-a', 'sam', 'sam@example.test', 'member', 'active');
			INSERT INTO os_workspaces (id,organization_id,name,status,created_by_kind,created_by_id,created_at,updated_at)
			VALUES ('${other}','fictional-a','Other files','active','user','robin','2026-01-01','2026-01-01')`);
		const as = (sub: string) =>
			createRouterClient(osOutputProcedures.library, {
				context: {
					...f.context(),
					authType: "user" as const,
					apiKey: undefined,
					user: { sub },
					userRole: "member" as const,
				},
				interceptors: [workspaceTestRequest],
			});
		const toMarkdown = vi.fn();
		Object.assign(f.env, { AI: { toMarkdown } });
		const add = async (filename: string, mimeType: string, body: string) => {
			const bytes = filename.endsWith(".docx")
				? (
						await buildDocx(
							{ kind: "document", blocks: [{ type: "paragraph", text: body }] },
							"Document",
						)
					).bytes
				: ascii(body);
			const { ticket, receipts } = await f.upload(
				bytes.length,
				mimeType,
				bytes,
				filename,
			);
			const saved = await f.confirm({
				workspaceId: W,
				resourceId: ticket.resourceId,
				parts: receipts,
				document: true,
			});
			return saved.outputId!;
		};
		const docx =
			"application/vnd.openxmlformats-officedocument.wordprocessingml.document";
		const ids = {
			note: await add("note.txt", "text/plain", "older heron note"),
			letter: await add("letter.docx", docx, "older heron letter"),
			edited: await add("edited.txt", "text/plain", "older heron edited"),
			blank: await add("blank.txt", "text/plain", "older heron blank"),
			scan: await add("scan.pdf", "application/pdf", "%PDF-1.4\n%%EOF"),
			revised: await add("revised.txt", "text/plain", "older heron revised"),
			archived: await add("archived.txt", "text/plain", "older heron archived"),
			moved: await add("moved.txt", "text/plain", "older heron moved"),
			known: await add("known.txt", "text/plain", "older heron known"),
			late: await add("late.txt", "text/plain", "older heron late"),
		};
		toMarkdown.mockClear();
		const set = (id: string, change: string) =>
			f.engine.query(
				`UPDATE workspace_output_index SET ${change} WHERE output_id = $1`,
				[id],
			);
		const textOf = async (id: string) =>
			(
				await f.engine.query(
					"SELECT body_search_text AS text FROM workspace_output_index WHERE output_id = $1",
					[id],
				)
			).rows[0].text;
		await f.engine.exec(
			"UPDATE workspace_output_index SET body_search_text = ''",
		);
		f.objects.set(
			workspaceFileKey("fictional-a", W, ids.blank),
			ascii(" ".repeat(17)),
		);
		await set(ids.revised, "revision_id = 'newer-version'");
		await set(ids.archived, "status = 'archived'");
		await set(ids.moved, `workspace_id = '${other}'`);
		await set(ids.known, "body_search_text = 'kept words'");
		await f.engine.exec(
			"UPDATE os_workspaces SET visibility = 'private', owner_user_id = 'robin'",
		);
		const kept = new Map(f.objects);

		const writes: UploadTextWrite[] = [];
		const run = (organizationId: string) =>
			withCoreStore(f.env, () =>
				indexOlderUploads(
					f.env,
					coreDb(f.env),
					{ organizationId, after: 0, limit: 50 },
					async (write) => {
						writes.push(write);
						// Archived between the page and the write.
						if (write.outputId === ids.late)
							await set(ids.late, "status = 'archived'");
					},
				),
			);
		expect(await run("fictional-b")).toMatchObject({ scanned: 0, indexed: 0 });
		expect(await run("fictional-a")).toMatchObject({
			scanned: 6,
			indexed: 3,
			pdf: 1,
			withoutText: 1,
		});
		expect(toMarkdown).not.toHaveBeenCalled();
		expect(f.objects).toEqual(kept);
		expect(JSON.stringify(writes)).not.toContain("heron");
		for (const id of [ids.revised, ids.archived, ids.moved, ids.late, ids.scan])
			expect(await textOf(id)).toBe("");
		expect(await textOf(ids.known)).toBe("kept words");

		const found = async (sub: string) =>
			(await as(sub)({ search: "older heron" })).items
				.map(({ output }) => output.id)
				.sort();
		expect(await found("robin")).toEqual(
			[ids.note, ids.letter, ids.edited].sort(),
		);
		expect(await found("sam")).toEqual([]);

		await set(ids.edited, "body_search_text = 'newer words'");
		await set(ids.letter, "revision_id = 'newer-version'");
		const undo = () =>
			withCoreStore(f.env, () => undoOlderUploads(coreDb(f.env), writes));
		expect(await undo()).toEqual({ cleared: 1, kept: 3 });
		expect(await undo()).toEqual({ cleared: 0, kept: 4 });
		expect(await textOf(ids.note)).toBe("");
		expect(await textOf(ids.edited)).toBe("newer words");
		expect(await textOf(ids.letter)).toContain("older heron letter");
	});

	it("keeps previous PDF bytes, advances a living share, and restores without adding a file", async () => {
		const f = await fixture();
		await f.engine.exec(`
			INSERT INTO organization_members (id, organization_id, user_id, email, role, status, kind)
			VALUES ('robin-member', 'fictional-a', 'robin', 'robin@example.test', 'owner', 'active', 'human')
		`);
		const priorBindings = {
			AI: workerEnv.AI,
			R2_BUCKET: workerEnv.R2_BUCKET,
			SKILL_ARTIFACTS: workerEnv.SKILL_ARTIFACTS,
		};
		onTestFinished(() => {
			Object.assign(workerEnv, priorBindings);
		});
		const ai = {
			toMarkdown: async ({ blob }: { blob: Blob }) => ({
				format: "markdown",
				data: (await blob.text()).split("\n")[1],
				tokens: 8,
			}),
		};
		Object.assign(f.env, { AI: ai });
		Object.assign(workerEnv, {
			AI: ai,
			R2_BUCKET: f.env.R2_BUCKET,
			SKILL_ARTIFACTS: f.env.SKILL_ARTIFACTS,
		});
		const upload = async (body: string, versionOfOutputId?: string) => {
			const bytes = ascii(body);
			const { ticket, receipts } = await f.upload(
				bytes.length,
				versionOfOutputId ? "text/markdown" : "application/pdf",
				bytes,
				versionOfOutputId ? "updated.md" : "rules.pdf",
				undefined,
				undefined,
				versionOfOutputId,
			);
			return { workspaceId: W, resourceId: ticket.resourceId, parts: receipts };
		};
		const originalText = "The original edition includes security guidelines.";
		const latestText = "The latest edition includes a travel policy.";
		const original = `%PDF-1.7\n${originalText}\n%%EOF`;
		const latest = `# Policies\n${latestText}`;
		const first = await upload(original);
		const outputId = first.resourceId;
		await f.confirm({ ...first, document: true, folderPath: "Policies" });
		const os = createRouterClient(osOutputProcedures, {
			context: f.context(),
			interceptors: [workspaceTestRequest],
		});
		const sessionToken = await withCoreStore(f.env, async () => {
			const db = coreDb(f.env);
			const link = await createOsShareLink(db, {
				id: crypto.randomUUID(),
				organizationId: "fictional-a",
				resourceType: "output",
				resourceId: outputId,
				tokenHash: "unused-test-token",
				role: "viewer",
				access: "anyone_with_link",
				revisionMode: "living",
				createdByKind: "user",
				createdById: "robin",
			});
			const session = await openOsShareSession(
				db,
				link,
				new Date().toISOString(),
			);
			return ((await session.json()) as { sessionToken: string }).sessionToken;
		});
		const readShare = () =>
			withCoreStore(f.env, async () => {
				const db = coreDb(f.env);
				const response = await handleOsShareFile(
					f.env,
					db,
					sessionToken,
					outputId,
				);
				expect(response.status).toBe(200);
				const { url } = (await response.json()) as { url: string };
				const media = new URL(url, f.env.API_URL);
				const sessionId = media.pathname.split("/").at(-2)!;
				return (
					await serveOsShareFile(new Request(media), f.env, db, {
						sessionId,
						outputId,
					})
				).text();
			});
		expect(await readShare()).toBe(original);

		const second = await upload(latest, outputId);
		await expect(f.get(second)).rejects.toMatchObject({ code: "NOT_FOUND" });
		for (const saved of await Promise.all([
			f.confirm(second),
			f.confirm(second),
		]))
			expect(saved).toMatchObject({ outputId, resource: { id: outputId } });
		expect(count(f.objectSql, "os_outputs")).toBe(1);
		expect(
			listWorkspaceResourceSummaries(f.tenant, {
				organizationId: "fictional-a",
				workspaceId: W,
			}),
		).toHaveLength(1);
		const { revisions } = await os.history({ outputId });
		expect(
			revisions.map(({ revision, createdById }) => [revision, createdById]),
		).toEqual([
			[2, "fictional-key"],
			[1, "fictional-key"],
		]);
		expect(await os.get({ outputId })).toMatchObject({
			output: { title: "rules.pdf", folderPath: "Policies" },
			currentRevision: { content: { file: { resourceId: second.resourceId } } },
		});
		expect(await readShare()).toBe(latest);
		const output = { id: outputId, title: "rules.pdf", folderPath: "Policies" };
		await expect
			.poll(async () => (await os.library({ search: latestText })).items)
			.toMatchObject([{ output, fileKind: "markdown" }]);
		expect((await os.library({ workspaceId: W })).items).toMatchObject([
			{ output, fileKind: "markdown" },
		]);
		expect((await os.library({ search: originalText })).items).toEqual([]);
		const earlier = (await os.history({ outputId, revision: 1 })).revisions[0]!;
		expect(earlier.content).toMatchObject({
			file: { resourceId: first.resourceId },
		});
		const older = await f.get(first);
		const download = f.mediaUrl(older.url);
		download.searchParams.set("download", "1");
		const downloaded = await serveWorkspaceFile(
			new Request(download),
			f.env,
			f.params(first.resourceId),
		);
		expect(downloaded.headers.get("Content-Disposition")).toMatch(
			/^attachment/,
		);
		expect(await downloaded.text()).toBe(original);

		await os.revise({
			outputId,
			expectedRevision: 2,
			content: earlier.content!,
			note: "Restored version 1",
		});
		await f.confirm(second);
		expect(await readShare()).toBe(original);
		await expect
			.poll(async () => (await os.library({ search: originalText })).items)
			.toMatchObject([{ output, fileKind: "pdf" }]);
		expect((await os.library({ search: latestText })).items).toEqual([]);
		expect(
			(await os.history({ outputId })).revisions.map(
				({ revision }) => revision,
			),
		).toEqual([3, 2, 1]);
	});

	it("downloads five mixed files or a nested folder as one authorized ZIP", async () => {
		const f = await fixture();
		const os = createRouterClient(osWorkspacesContractRouter, {
			context: f.context(),
			interceptors: [workspaceTestRequest],
		});
		const folder = "Reports";
		const nested = `${folder}/December`;
		const uploaded = [];
		for (const text of ["First original", "Second original"]) {
			const bytes = ascii(text);
			const { ticket, receipts } = await f.upload(
				bytes.length,
				"text/plain",
				bytes,
				"notes.txt",
			);
			const saved = await f.confirm({
				workspaceId: W,
				resourceId: ticket.resourceId,
				parts: receipts,
				document: true,
				folderPath: nested,
			});
			uploaded.push(saved.outputId!);
		}
		const { output: doc } = await os.outputs.create({
			workspaceId: W,
			kind: "document",
			title: "Summary",
			content: "Year-end report",
		});
		const { output: sheet } = await os.outputs.create({
			workspaceId: W,
			kind: "sheet",
			title: "Totals",
			content: { kind: "sheet", columns: ["Total"], rows: [[42]] },
		});
		const { output: slides } = await os.outputs.create({
			workspaceId: W,
			kind: "presentation",
			title: "Review",
			content: {
				kind: "presentation",
				slides: [{ title: "Review", bullets: [] }],
			},
		});
		const { output: sibling } = await os.outputs.create({
			workspaceId: W,
			kind: "document",
			title: "Other",
			content: "Not in Reports",
		});
		await os.outputs.setFolder({
			outputIds: [doc.id, sheet.id],
			folderPath: folder,
		});
		await os.outputs.setFolder({ outputId: slides.id, folderPath: nested });
		await os.outputs.setFolder({
			outputId: sibling.id,
			folderPath: "Reports-old",
		});
		const api = new Hono<{ Bindings: CloudflareEnv }>();
		registerExportsAndRenders(api);
		const fetchZip = (url: string) =>
			withCoreStore(f.env, () => api.request(url, undefined, f.env));
		const selection = await os.outputs.downloadZip({
			outputIds: [...uploaded, doc.id, sheet.id, slides.id],
		});
		const tree = await os.outputs.downloadZip({
			workspaceId: W,
			folderPath: folder,
		});
		await f.engine.exec(`
			INSERT INTO organization_members (id, organization_id, user_id, email, role, status)
			VALUES ('robin-member', 'fictional-a', 'robin', 'robin@example.test', 'owner', 'active')
		`);
		const chat = await withCoreStore(f.env, () =>
			workspaceFileAction(f.env, {
				organizationId: "fictional-a",
				workspaceId: W,
				userId: "robin",
				phase: "apply",
				turnId: "zip-turn",
				action: {
					kind: "outputZip",
					method: "downloadZip",
					selection: { folderPath: folder },
				},
			}),
		);
		expect(f.mediaUrl(chat.download!).toString()).toBe(tree.download);
		for (const { download } of [selection, tree]) {
			const response = await fetchZip(download);
			expect(response.status).toBe(200);
			expect(response.headers.get("Content-Type")).toBe("application/zip");
			expect(response.headers.get("X-Tedix-Zip-Omissions")).toBe("0");
			const entries = unzipSync(new Uint8Array(await response.arrayBuffer()));
			expect(Object.keys(entries).sort()).toEqual([
				"Reports/December/Review.pptx",
				"Reports/December/notes (2).txt",
				"Reports/December/notes.txt",
				"Reports/Summary.docx",
				"Reports/Totals.xlsx",
			]);
			const decode = (name: string) => new TextDecoder().decode(entries[name]);
			expect(
				[
					decode("Reports/December/notes.txt"),
					decode("Reports/December/notes (2).txt"),
				].sort(),
			).toEqual(["First original", "Second original"]);
			for (const [outer, inner] of [
				["Reports/Summary.docx", "word/document.xml"],
				["Reports/Totals.xlsx", "xl/worksheets/sheet1.xml"],
				["Reports/December/Review.pptx", "ppt/slides/slide1.xml"],
			] as const) {
				expect(unzipSync(entries[outer]!)[inner]?.byteLength).toBeGreaterThan(
					0,
				);
			}
		}
		// Reopening the same link under read-only scopes can still fetch originals,
		// but cannot export Office files. A different tenant cannot read the folder.
		authentication.context = f.context("fictional-a", ["apps:read"]);
		const partial = await fetchZip(tree.download);
		const files = unzipSync(new Uint8Array(await partial.arrayBuffer()));
		expect(partial.headers.get("X-Tedix-Zip-Omissions")).toBe("3");
		expect(new TextDecoder().decode(files["Files not included.txt"])).toContain(
			"Reports/Summary",
		);
		expect(files["Reports/Summary.docx"]).toBeUndefined();
		authentication.context = f.context("fictional-b");
		expect((await fetchZip(tree.download)).status).toBe(404);
		const foreign = await fetchZip(selection.download);
		expect(
			Object.keys(unzipSync(new Uint8Array(await foreign.arrayBuffer()))),
		).toEqual(["Files not included.txt"]);
		authentication.context = {
			...f.context(),
			apiKey: undefined,
			authType: undefined,
		} as BaseContext;
		expect((await fetchZip(tree.download)).status).toBe(401);
		authentication.context = f.context();
		const originalKey = workspaceFileKey("fictional-a", W, uploaded[0]!);
		const manifestKey = `${originalKey}.json`;
		const manifest = JSON.parse(
			new TextDecoder().decode(f.objects.get(manifestKey)),
		);
		f.objects.set(
			manifestKey,
			ascii(
				JSON.stringify({
					...manifest,
					size: OS_OUTPUT_ZIP_MIB_LIMIT * 1024 * 1024 + 1,
				}),
			),
		);
		const readsBefore = f.reads.length;
		const capped = await fetchZip(selection.download);
		const cappedFiles = unzipSync(new Uint8Array(await capped.arrayBuffer()));
		expect(
			new TextDecoder().decode(cappedFiles["Files not included.txt"]),
		).toContain(
			`"Reports/December/notes.txt": would exceed the ${OS_OUTPUT_ZIP_MIB_LIMIT} MiB limit.`,
		);
		expect(
			f.reads.slice(readsBefore).some(({ key }) => key === originalKey),
		).toBe(false);
	});

	it("exports only the files, chats, and tasks each person can open in a shared workspace", async () => {
		const f = await fixture();
		const orgId = "fictional-a";
		await f.engine.exec(`
			UPDATE os_workspaces SET visibility = 'org' WHERE id = '${W}';
			INSERT INTO organization_members (id, organization_id, user_id, email, role, status)
			VALUES ('admin-member', '${orgId}', 'robin', 'robin@example.test', 'admin', 'active'),
			       ('team-member', '${orgId}', 'sam', 'sam@example.test', 'member', 'active');
			INSERT INTO projects (id, org_id, key, name, created_at)
			VALUES ('shared-project', '${orgId}', 'SHARED', 'Shared', '2026-01-01'),
			       ('private-review', '${orgId}', 'REVIEW', 'Agent reviews', '2026-01-01'),
			       ('unlinked-project', '${orgId}', 'OTHER', 'Other', '2026-01-01');
			INSERT INTO os_workspace_projects (id, organization_id, workspace_id, project_id, created_by_kind, created_by_id)
			VALUES ('link-shared', '${orgId}', '${W}', 'shared-project', 'user', 'robin'),
			       ('link-review', '${orgId}', '${W}', 'private-review', 'user', 'robin');
			INSERT INTO work_items (id, org_id, title, description, disposition, project_id, workspace_id, created_at, admission_spec_revision)
			VALUES ('direct', '${orgId}', 'Direct task', 'Confirm the count', 'accepted', NULL, '${W}', '2026-01-01', 'direct-rev'),
			       ('linked', '${orgId}', 'Linked task', 'Track "stock"', 'completed', 'shared-project', NULL, '2026-01-02', 'linked-rev'),
			       ('review', '${orgId}', 'Private review task', NULL, 'accepted', 'private-review', NULL, '2026-01-03', 'review-rev'),
			       ('unlinked', '${orgId}', 'Unrelated task', NULL, 'accepted', 'unlinked-project', NULL, '2026-01-04', 'unlinked-rev');
		`);
		f.env.AGENT_REVIEW_PROJECT_ID = "private-review";
		const setup = f.context();
		const os = createRouterClient(osWorkspacesContractRouter, {
			context: setup,
			interceptors: [workspaceTestRequest],
		});
		await os.outputs.create({
			workspaceId: W,
			kind: "document",
			title: "Team notes",
			content: "Shareable file",
		});
		const protectedFile = await os.outputs.create({
			workspaceId: W,
			kind: "document",
			title: "Personal connection notes",
			content: "Source-only content",
		});
		const grant = await createPersonalResourceDelegation(setup.db, {
			id: crypto.randomUUID(),
			organizationId: orgId,
			ownerUserId: "robin",
			tediId: "helper",
			skillId: "fictional-skill",
			skillRevision: 1,
			workspaceId: W,
			resourceId: crypto.randomUUID(),
			connectionInstanceId: crypto.randomUUID(),
			providerId: "google-drive",
			resourceType: "document",
			providerResourceId: "fictional-source",
			accountSubject: "fictional-account",
			grantFingerprint: "fictional-grant",
			requiredScopes: ["read"],
			operations: ["read"],
			toolIds: ["read_document"],
			createdAt: "2026-01-01T00:00:00.000Z",
			expiresAt: "2099-01-01T00:00:00.000Z",
		});
		f.objectSql
			.prepare(
				"UPDATE os_output_revisions SET access_envelope = ? WHERE id = ?",
			)
			.run(
				JSON.stringify({
					version: 1,
					sources: [personalDelegationSource(grant)],
				}),
				protectedFile.revision.id,
			);

		// This binding boundary is exercised with actual private chat storage in
		// workspace-do's organization-memory privacy test.
		Object.assign(f.env, {
			WORKSPACE_RUNTIME: {
				fetch(request: Request) {
					expect(request.headers.get("X-Workspace-Org")).toBe(orgId);
					expect(request.headers.get("X-Workspace-Id")).toBe(W);
					const actor = request.headers.get("X-Workspace-Actor-Id");
					const id = new URL(request.url).searchParams.get("id");
					if (id === "shared")
						return new Response("# Shared chat\n\nTeam conversation");
					if (id === "private" && actor === "robin")
						return new Response("# Private chat\n\nAdmin conversation");
					expect(id).toBeNull();
					const chats = [{ id: "shared", title: "Shared chat" }];
					if (actor === "robin")
						chats.push({ id: "private", title: "Private chat" });
					return Response.json({ chats, next: null });
				},
			},
		});
		const { download } = await os.outputs.downloadZip({ workspaceId: W });
		const api = new Hono<{ Bindings: CloudflareEnv }>();
		registerExportsAndRenders(api);
		for (const [sub, role] of [
			["robin", "admin"],
			["sam", "member"],
		] as const) {
			const context = userContext({
				sub,
				userRole: role,
				env: f.env,
				db: setup.db,
				organizationId: orgId,
			});
			const reader = createRouterClient(osOutputProcedures, {
				context,
				interceptors: [workspaceTestRequest],
			});
			const access = reader.get({ outputId: protectedFile.output.id });
			if (role === "admin") await expect(access).resolves.toBeDefined();
			else await expect(access).rejects.toMatchObject({ code: "FORBIDDEN" });

			authentication.context = context;
			const response = await withCoreStore(f.env, () =>
				api.request(download, undefined, f.env),
			);
			expect(response.status).toBe(200);
			expect(response.headers.get("X-Tedix-Zip-Omissions")).toBe("0");
			const entries = unzipSync(new Uint8Array(await response.arrayBuffer()));
			const inventory = "Workspace contents.txt";
			const expected = ["Chats/Shared chat.md", "Tasks.csv", "Team notes.docx"];
			if (role === "admin")
				expected.push(
					"Chats/Private chat.md",
					"Personal connection notes.docx",
				);
			expect(Object.keys(entries).sort()).toEqual(
				[...expected, inventory].sort(),
			);
			const text = (path: string) => new TextDecoder().decode(entries[path]);
			expect(
				text(inventory)
					.split("\n")
					.filter((line) => line.startsWith("  "))
					.map((line) => line.trim())
					.sort(),
			).toEqual(expected.sort());
			expect(text("Chats/Shared chat.md")).toContain("Team conversation");
			expect(text("Tasks.csv")).toContain(
				'"Direct task","Confirm the count","accepted"',
			);
			expect(text("Tasks.csv")).toContain(
				'"Linked task","Track ""stock""","completed"',
			);
			expect(text("Tasks.csv")).not.toContain("Unrelated task");
			if (role === "admin")
				expect(text("Tasks.csv")).toContain("Private review task");
			else expect(text("Tasks.csv")).not.toContain("Private review task");
		}
	});

	it("refuses a chat file whose receipt is not the one its upload returned", async () => {
		const f = await fixture();
		const { ticket, receipts } = await f.upload(
			5,
			"text/plain",
			ascii("Hello"),
			"note.txt",
			true,
		);
		const ref = { workspaceId: W, resourceId: ticket.resourceId };
		await expect(
			f.confirmChat({ ...ref, parts: [{ partNumber: 1, etag: "other" }] }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			f.confirmChat({ ...ref, parts: receipts }),
		).resolves.toMatchObject({ filename: "note.txt", size: 5 });
	});

	it("says before a chat message is sent what the person's own computer cannot read", async () => {
		const f = await fixture();
		const misses = async (
			filename: string,
			mimeType: string,
			bytes: Uint8Array<ArrayBuffer>,
		) => {
			const { ticket, receipts } = await f.upload(
				bytes.length,
				mimeType,
				bytes,
				filename,
				true,
			);
			const file = await f.confirmChat({
				workspaceId: W,
				resourceId: ticket.resourceId,
				parts: receipts,
			});
			return file.ownPlanMisses;
		};
		expect(await misses("short.txt", "text/plain", ascii("Hello"))).toBe(
			undefined,
		);
		expect(
			await misses("long.txt", "text/plain", ascii("line\n".repeat(40_000))),
		).toBe("rest");
		expect(
			await misses("scan.pdf", "application/pdf", ascii("%PDF-1.4\n%%EOF")),
		).toBe("scan");
		expect(
			await misses("clip.bin", "application/octet-stream", new Uint8Array(6)),
		).toBe("all");
	});

	it("keeps page-numbered text when confirming a multipart PDF above 10 MiB in chat", async () => {
		const f = await fixture();
		const size = 12 * 1024 * 1024;
		const bytes = new Uint8Array(size);
		bytes.set(ascii("%PDF-1.7\n"));
		const toMarkdown = vi.fn(async ({ blob }: { blob: Blob }) => {
			expect(blob.size).toBe(size);
			return {
				format: "markdown",
				data: "### Page 1\nHandbook\n### Page 3\nThe lookout access code is MAPLE-742.",
				tokens: 20,
			};
		});
		Object.assign(f.env, { AI: { toMarkdown } });
		const { ticket, receipts } = await f.upload(
			size,
			"application/pdf",
			bytes,
			"handbook.pdf",
			true,
		);
		const input = {
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
		};
		expect((await f.confirmChat(input)).ownPlanMisses).toBeUndefined();
		const key = workspaceFileTextKey("fictional-a", W, ticket.resourceId, true);
		await expect((await f.env.R2_BUCKET.get(key))?.json()).resolves.toEqual({
			status: "text",
			text: "## Page 1\n\nHandbook\n\n## Page 3\n\nThe lookout access code is MAPLE-742.",
		});
		await f.confirmChat(input);
		expect(toMarkdown).toHaveBeenCalledTimes(1);
	});

	it("records the same icon and file audit events for chat and OS, as the sender", async () => {
		const f = await fixture();
		const organizationId = "fictional-a";
		const userId = "robin";
		await f.engine.exec(`
			INSERT INTO organization_members (id, organization_id, user_id, email, role, status)
			VALUES ('robin-member', 'fictional-a', 'robin', 'robin@example.test', 'owner', 'active')
		`);
		const context = {
			...f.context(),
			authType: "user" as const,
			apiKey: undefined,
			user: { sub: userId },
			userRole: "owner" as const,
		};
		const os = createRouterClient(osWorkspacesContractRouter, {
			context,
			interceptors: [workspaceTestRequest],
		});
		const sender = {
			organizationId,
			workspaceId: W,
			userId,
			turnId: "file-audit-turn",
		};
		const chatAction = (action: unknown) =>
			withCoreStore(f.env, () =>
				workspaceFileAction(f.env, { ...sender, phase: "apply", action }),
			);
		const readAudit = (resourceType: string, resourceId: string) =>
			withCoreStore(f.env, async () =>
				(
					await getAuditEventsByResource(
						coreDb(f.env),
						organizationId,
						resourceType,
						resourceId,
					)
				).map(({ action, actorId, actorType, metadata }) => ({
					action,
					actorId,
					actorType,
					metadata,
				})),
			);
		const mimeType = "image/png";
		const png = signatures.find(([mime]) => mime === mimeType)![1];
		const dataBase64 = btoa(String.fromCharCode(...png));

		vi.mocked(uploadImageBytes)
			.mockResolvedValueOnce({ id: "os-icon" })
			.mockResolvedValueOnce({ id: "chat-icon" });
		vi.mocked(deleteCfImage).mockResolvedValue(undefined);
		const attachment = await f.upload(
			png.length,
			mimeType,
			png,
			"icon.png",
			true,
		);
		await f.confirmChat({
			workspaceId: W,
			resourceId: attachment.ticket.resourceId,
			parts: attachment.receipts,
		});
		const note = await f.upload(
			5,
			"text/plain",
			ascii("Hello"),
			"note.txt",
			true,
		);
		await f.confirmChat({
			workspaceId: W,
			resourceId: note.ticket.resourceId,
			parts: note.receipts,
		});
		const prepareIcon = (resourceId: string) =>
			withCoreStore(f.env, () =>
				workspaceFileAction(f.env, {
					...sender,
					phase: "prepare",
					action: { kind: "workspace", method: "setIcon", resourceId },
				}),
			);
		await expect(prepareIcon(note.ticket.resourceId)).rejects.toThrow(
			"Attach a PNG",
		);
		await expect(
			prepareIcon(attachment.ticket.resourceId),
		).resolves.toMatchObject({ item: { id: W } });
		await os.workspaces.setIcon({
			workspaceId: W,
			contentType: mimeType,
			fileData: dataBase64,
		});
		await chatAction({
			kind: "workspace",
			method: "setIcon",
			resourceId: attachment.ticket.resourceId,
		});
		const iconAudit = await readAudit("os_workspace", W);
		expect(iconAudit).toEqual(
			Array(2).fill({
				action: "os.workspace.icon_set",
				actorId: userId,
				actorType: "user",
				metadata: { contentType: mimeType },
			}),
		);

		const ticket = await os.resources.requestFileUpload({
			workspaceId: W,
			filename: "os.png",
			mimeType,
			size: png.length,
		});
		const manifest = await readWorkspaceFileManifest(
			f.env,
			organizationId,
			W,
			ticket.resourceId,
		);
		const part = await storeWorkspaceFilePart(f.env, manifest!, 1, png);
		const { resource } = await os.resources.confirmFileUpload({
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: [part!],
			document: true,
		});
		const { resource: renamed } = await os.resources.rename({
			workspaceId: W,
			resourceId: resource.id,
			name: "OS renamed",
			expectedUpdatedAt: resource.updatedAt,
		});
		await os.resources.remove({
			workspaceId: W,
			resourceId: renamed.id,
			expectedUpdatedAt: renamed.updatedAt,
		});

		const saved = await withCoreStore(f.env, () =>
			saveWorkspaceImage(f.env, {
				...sender,
				conversationId: crypto.randomUUID(),
				title: "Chat",
				mimeType,
				dataBase64,
			}),
		);
		await chatAction({
			kind: "resource",
			method: "rename",
			id: saved.outputId,
			name: "Chat renamed",
		});
		await chatAction({
			kind: "resource",
			method: "remove",
			id: saved.outputId,
		});

		const osRows = await readAudit("os_workspace_resource", resource.id);
		const chatRows = await readAudit("os_workspace_resource", saved.outputId);
		expect(osRows.map(({ action }) => action).sort()).toEqual([
			"os.workspace_file.upload_confirmed",
			"os.workspace_file.upload_requested",
			"os.workspace_resource.removed",
			"os.workspace_resource.renamed",
		]);
		for (const row of osRows) {
			expect(row).toMatchObject({ actorId: userId, actorType: "user" });
		}
		expect(chatRows).toHaveLength(osRows.length);
		expect(chatRows).toEqual(expect.arrayContaining(osRows));
	});

	it.each(["{}", "null", "{"])(
		"treats a manifest stored as %s as not found",
		async (stored) => {
			const f = await fixture();
			const { ticket, receipts } = await f.upload();
			const key = `${workspaceFileKey("fictional-a", W, ticket.resourceId)}.json`;
			f.objects.set(key, ascii(stored));

			await expect(
				f.confirm({
					workspaceId: W,
					resourceId: ticket.resourceId,
					parts: receipts,
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
		},
	);

	it("keeps chat uploads out of Files and publishes a sent attachment only when saved", async () => {
		const f = await fixture();
		const bytes = ascii("Hello");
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
		expect(count(f.objectSql, "os_outputs")).toBe(0);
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
		const media = f.mediaUrl((await f.get(input)).url);
		const params = f.params(file.resourceId);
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
		expect(count(f.objectSql, "os_outputs")).toBe(1);
		await expect(f.get(file)).resolves.toMatchObject({ filename: "note.txt" });

		vi.stubGlobal(
			"FixedLengthStream",
			class extends TransformStream {
				constructor() {
					super();
				}
			},
		);
		try {
			const replacement = { ...input, versionOfOutputId: saved.outputId };
			await expect(f.saveChat(replacement)).resolves.toEqual(saved);
			await expect(f.saveChat(replacement)).resolves.toEqual(saved);
			expect(count(f.objectSql, "os_outputs")).toBe(1);
			expect(count(f.objectSql, "os_output_revisions")).toBe(2);
			const os = createRouterClient(osOutputProcedures, {
				context: f.context(),
				interceptors: [workspaceTestRequest],
			});
			const content = (await os.get({ outputId: saved.outputId }))
				.currentRevision.content;
			if (content.kind !== "document" || !content.file)
				throw new Error("Expected an uploaded document");
			expect(content.file.resourceId).not.toBe(file.resourceId);
			expect(await (await f.serve(content.file.resourceId)).text()).toBe(
				"Hello",
			);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("preserves document and resource rows when the store is unavailable", async () => {
		const f = await fixture();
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
		await expect(f.confirm(input)).rejects.toThrow("store is unavailable");
		expect(
			(await f.engine.query("SELECT id FROM os_workspace_resources")).rows,
		).toHaveLength(0);
		expect(count(f.objectSql, "os_outputs")).toBe(0);
	});

	it("confirms a binary upload into one Resource and Output, retries without duplicates and serves ranges", async () => {
		const f = await fixture();
		const { ticket, receipts } = await f.upload();
		const input = {
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
			document: true,
		};
		const first = await f.confirm(input);
		const eventsOnceSaved = await f.fileEvents();
		const second = await f.confirm(input);
		// Open screens hear of the new file; a retry changes nothing to hear of.
		expect(eventsOnceSaved).toBeGreaterThan(0);
		expect(await f.fileEvents()).toBe(eventsOnceSaved);
		expect(second.outputId).toBe(first.outputId);
		const resources =
			"SELECT id, metadata FROM os_workspace_resources ORDER BY id";
		expect(f.objectSql.prepare(resources).all()).toEqual(
			(await f.engine.query(resources)).rows,
		);
		expect(first.resource.metadata).toEqual({
			mimeType: "application/octet-stream",
			size: 6,
		});
		// The file, and the document's binding to its Doc editor gadget.
		expect(
			(
				await f.engine.query(
					"SELECT resource_type FROM os_workspace_resources ORDER BY resource_type",
				)
			).rows.map((row) => row.resource_type),
		).toEqual(["file", "output"]);
		const [binding] = (
			await f.engine.query(
				"SELECT r.provider_resource_id AS output_id, g.status AS gadget_status FROM os_workspace_resources r JOIN os_gadgets g ON g.id = r.metadata::jsonb->>'gadgetId' WHERE r.resource_type = 'output'",
			)
		).rows;
		expect(binding).toEqual({
			output_id: first.outputId,
			gadget_status: "active",
		});
		expect(count(f.objectSql, "os_outputs")).toBe(1);
		const output = await createRouterClient(osOutputProcedures.get, {
			context: f.context(),
			interceptors: [workspaceTestRequest],
		})({ outputId: first.outputId });
		expect(output.currentRevision.content).toMatchObject({
			kind: "document",
			file: { workspaceId: W, resourceId: ticket.resourceId },
		});
		const range = (value: string) =>
			f.serve(ticket.resourceId, { headers: { Range: value } });
		const response = await range("bytes=1-3");
		expect(response.status).toBe(206);
		expect(response.headers.get("Content-Range")).toBe("bytes 1-3/6");
		expect((await response.arrayBuffer()).byteLength).toBe(3);
		expect((await range("bytes=-2")).headers.get("Content-Range")).toBe(
			"bytes 4-5/6",
		);
		expect((await range("bytes=9-")).status).toBe(416);
		// External clients can remove the resource independently of the document.
		const client = createRouterClient(
			{ resources: osWorkspaceResourceProcedures, outputs: osOutputProcedures },
			{ context: f.context(), interceptors: [workspaceTestRequest] },
		);
		await client.resources.remove({
			workspaceId: W,
			resourceId: ticket.resourceId,
			expectedUpdatedAt: first.resource.updatedAt,
		});
		expect((await client.outputs.list({ workspaceId: W })).items).toEqual([]);
		await expect(
			client.outputs.get({ outputId: ticket.resourceId }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(await f.fileEvents()).toBe(eventsOnceSaved + 1);
	});

	it("requires a completed small PUT receipt and never replaces its bytes", async () => {
		const f = await fixture();
		const { ticket, receipts } = await f.upload(
			5,
			"text/plain",
			ascii("hello"),
			"sample.txt",
		);
		const input = { workspaceId: W, resourceId: ticket.resourceId };
		await expect(
			f.confirm({ ...input, parts: [{ partNumber: 1, etag: "wrong" }] }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(f.get(input)).rejects.toMatchObject({ code: "NOT_FOUND" });

		const put = (body: string) =>
			uploadWorkspaceFilePart(
				new Request(ticket.parts[0]!.url, { method: "PUT", body }),
				f.env,
				{ ...f.params(ticket.resourceId), partNumber: "1" },
			);
		expect(await (await put("hello")).json()).toEqual(receipts[0]);
		await f.confirm({ ...input, parts: receipts });
		expect((await put("other")).status).toBe(409);
		expect(await (await f.serve(ticket.resourceId)).text()).toBe("hello");
	});

	it("keeps where a browser download came from, without a key in its address", async () => {
		const f = await fixture();
		const { ticket, receipts } = await f.upload(
			6,
			"text/csv",
			ascii("a,b\n1,"),
			"report.csv",
			undefined,
			{
				url: "https://robin:pw@files.example.test/report.csv?sig=secret#top",
				tedi: "Iris",
			},
		);
		const at = { workspaceId: W, resourceId: ticket.resourceId };
		const { resource } = await f.confirm({
			...at,
			parts: receipts,
			document: true,
		});
		const source = {
			url: "https://files.example.test/report.csv",
			tedi: "Iris",
		};
		expect(resource.metadata).toMatchObject({ source });
		expect(await f.get(at)).toMatchObject({ source });
		await expect(
			f.request({
				workspaceId: W,
				filename: "report.csv",
				mimeType: "text/csv",
				size: 6,
				source: { url: "javascript:alert(1)" },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("attaches, lists, reopens and removes a local file on the resource alone, with audit evidence", async () => {
		const f = await fixture();
		const { ticket, receipts } = await f.upload();
		const scope = { organizationId: "fictional-a", workspaceId: W };
		const input = {
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
		};
		const first = await f.confirm(input);
		expect(first.outputId).toBeUndefined();
		// Other people's open screens hear of the file without a document too.
		expect(await f.fileEvents()).toBe(1);
		// A file uploaded here is Tedix's own: no connected account behind it.
		expect(listWorkspaceResourceSummaries(f.tenant, scope)).toMatchObject([
			{
				id: ticket.resourceId,
				kind: "file",
				status: "active",
				providerId: "tedix",
				connectionInstanceId: null,
			},
		]);
		const url = f.mediaUrl(
			(await f.get({ workspaceId: W, resourceId: ticket.resourceId })).url,
		);
		const params = f.params(ticket.resourceId);
		expect(
			(await serveWorkspaceFile(new Request(url), f.env, params)).status,
		).toBe(200);
		// A retry keeps the retained resource without minting a document.
		expect((await f.confirm(input)).outputId).toBeUndefined();
		expect(count(f.objectSql, "os_outputs")).toBe(0);
		expect(await f.fileEvents()).toBe(1);
		const remove = createRouterClient(
			{ resources: osWorkspaceResourceProcedures },
			{ context: f.context(), interceptors: [workspaceTestRequest] },
		).resources.remove;
		const removed = await remove({
			workspaceId: W,
			resourceId: ticket.resourceId,
			expectedUpdatedAt: first.resource.updatedAt,
		});
		expect(removed.resource.status).toBe("removed");
		expect(listWorkspaceResourceSummaries(f.tenant, scope)).toEqual([]);
		await expect(
			f.get({ workspaceId: W, resourceId: ticket.resourceId }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		// A previously minted URL cannot survive resource removal.
		expect(
			(await serveWorkspaceFile(new Request(url), f.env, params)).status,
		).toBe(404);
		const { rows: events } = await f.engine.query<{ action: string }>(
			"SELECT action FROM audit_delivery_outbox WHERE resource_id = $1 ORDER BY action",
			[ticket.resourceId],
		);
		const actions = events.map((row) => row.action);
		// The retry confirm is a second governance event, not a deduplicated no-op.
		expect(actions).toEqual([
			"os.workspace_file.upload_confirmed",
			"os.workspace_file.upload_confirmed",
			"os.workspace_file.upload_requested",
			"os.workspace_resource.removed",
		]);
	});

	it("publishes the document later when a retained file is confirmed again with document", async () => {
		const f = await fixture();
		const { ticket, receipts } = await f.upload();
		const input = {
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
		};
		await f.confirm(input);
		const published = await f.confirm({ ...input, document: true });
		expect(published.outputId).toBe(ticket.resourceId);
		expect(
			(
				await f.engine.query(
					"SELECT id FROM os_workspace_resources WHERE resource_type = 'output'",
				)
			).rows,
		).toHaveLength(1);
		const output = await createRouterClient(osOutputProcedures.get, {
			context: f.context(),
			interceptors: [workspaceTestRequest],
		})({ outputId: ticket.resourceId });
		expect(output.currentRevision.content).toMatchObject({
			kind: "document",
			file: { workspaceId: W, resourceId: ticket.resourceId },
		});
	});

	it("binds tenant, workspace, scope and private owner before issuing capabilities", async () => {
		const f = await fixture();
		const { ticket, receipts } = await f.upload();
		await expect(
			createRouterClient(confirmFileUpload, {
				context: f.context("fictional-b"),
				interceptors: [workspaceTestRequest],
			})({ workspaceId: W, resourceId: ticket.resourceId, parts: receipts }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			createRouterClient(requestFileUpload, {
				context: f.context("fictional-a", ["apps:read"]),
				interceptors: [workspaceTestRequest],
			})({
				workspaceId: W,
				filename: "test.pdf",
				mimeType: "application/pdf",
				size: 10,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await f.engine.exec(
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
		const f = await fixture();
		const ticket = await f.request({
			workspaceId: W,
			filename: "test.pdf",
			mimeType: "application/pdf",
			size: 10,
		});
		await expect(
			f.get({ workspaceId: W, resourceId: ticket.resourceId }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const put = async (size: number) =>
			(
				await uploadWorkspaceFilePart(
					new Request(ticket.parts[0]!.url, {
						method: "PUT",
						body: new Uint8Array(size),
					}),
					f.env,
					{ ...f.params(ticket.resourceId), partNumber: "1" },
				)
			).status;
		expect(await put(11)).toBe(413);
		expect(await put(9)).toBe(400);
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
		const f = await fixture();
		const { ticket, receipts } = await f.upload();
		await f.confirm({
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
		});
		const url = f.mediaUrl(
			(await f.get({ workspaceId: W, resourceId: ticket.resourceId })).url,
		);
		const params = f.params(ticket.resourceId);
		const status = async () =>
			(await serveWorkspaceFile(new Request(url), f.env, params)).status;
		authentication.context = {
			...f.context(),
			apiKey: undefined,
			authType: undefined,
		} as BaseContext;
		expect(await status()).toBe(401);
		authentication.context = f.context("fictional-b");
		expect(await status()).toBe(404);
		authentication.context = f.context();
		url.searchParams.set("sig", "tampered");
		expect(await status()).toBe(403);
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
		expect(await status()).toBe(403);
	});
});

it("serves a cached workspace file rendition without reading the source body", async () => {
	const key = "workspace/image.png";
	const derivativeKey = `${key}.renditions/320w-original.webp`;
	const cached = "cached rendition";
	const head = vi.fn(async () => ({ etag: "original" }));
	const get = vi.fn(async (objectKey: string) =>
		objectKey === derivativeKey
			? { body: new Response(cached).body, size: cached.length }
			: null,
	);
	const env = {
		SKILL_ARTIFACTS: { head, get } as unknown as R2Bucket,
		IMAGES: {},
	};
	const response = await streamWorkspaceFile(
		new Request("https://example.test/image.png?w=320"),
		env,
		{ key, size: 100, mimeType: "image/png", filename: "image.png" },
	);

	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Type")).toBe("image/webp");
	expect(await response.text()).toBe(cached);
	expect(head.mock.calls).toEqual([[key]]);
	expect(get.mock.calls).toEqual([[derivativeKey]]);
});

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
		const f = await fixture();
		const bytes = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0, 0, 0, 0]);
		const { ticket, receipts } = await f.upload(
			bytes.length,
			"audio/mpeg",
			bytes,
			"recording.mp3",
		);
		const ref = { workspaceId: W, resourceId: ticket.resourceId };
		const input = { ...ref, parts: receipts, document: true };
		for (let retry = 0; retry < 2; retry++)
			await expect(f.confirm(input)).resolves.toMatchObject({
				outputId: ref.resourceId,
			});
		expect(
			(await f.engine.query("SELECT id FROM os_gadgets")).rows,
		).toHaveLength(0);
		const library = await createRouterClient(osOutputProcedures.library, {
			context: f.context(),
			interceptors: [workspaceTestRequest],
		})({ workspaceId: W, limit: 10 });
		expect(library.items).toMatchObject([
			{ output: { id: ref.resourceId }, fileMediaKind: "audio" },
		]);
		const key = workspaceFileKey("fictional-a", W, ref.resourceId) + ".json";
		const manifest = JSON.parse(new TextDecoder().decode(f.objects.get(key)));
		manifest.mimeType = "application/octet-stream";
		f.objects.set(key, ascii(JSON.stringify(manifest)));
		expect((await f.get(ref)).mimeType).toBe("audio/mpeg");
		const partial = await f.serve(ref.resourceId, {
			headers: { Range: "bytes=0-1" },
		});
		expect(partial.status).toBe(206);
		expect(partial.headers.get("Content-Type")).toBe("audio/mpeg");
		expect(partial.headers.get("Content-Disposition")).toMatch(/^inline/);
	});

	it.each(signatures)(
		"previews a multipart %s upload using a bounded R2 range",
		async (mime, signature) => {
			const f = await fixture();
			const bytes = new Uint8Array(WORKSPACE_FILE_PART_BYTES + 1);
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
			const response = await f.serve(ticket.resourceId);
			expect(response.headers.get("Content-Type")).toBe(mime);
			expect(response.headers.get("Content-Disposition")).toMatch(/^inline/);
		},
	);

	it("rejects an oversized R2 image preview before reading its body", async () => {
		const f = await fixture();
		const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
		const { ticket, receipts } = await f.upload(png.length, "image/png", png);
		const ref = { workspaceId: W, resourceId: ticket.resourceId };
		await f.confirm({ ...ref, parts: receipts });

		const key = workspaceFileKey("fictional-a", W, ref.resourceId);
		f.objects.set(key, new Uint8Array(512 * 1024 + 1));
		f.readArrayBuffer.mockClear();

		await expect(
			previewWorkspaceFileImage(f.context(), {
				...ref,
				canonicalUri: `tedix://workspace/${W}/files/${ref.resourceId}`,
			}),
		).resolves.toEqual({ status: "unavailable", reason: "body_too_large" });
		expect(f.readArrayBuffer).not.toHaveBeenCalled();
	});

	it.each(signatures)(
		"downloads spoofed %s as octet-stream, including on retry",
		async (mime, signature) => {
			expect(workspaceFileMimeMatches(mime, signature.slice(0, 2))).toBe(false);
			const f = await fixture();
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
			const response = await f.serve(ticket.resourceId);
			expect(response.headers.get("Content-Type")).toBe(
				"application/octet-stream",
			);
			expect(response.headers.get("Content-Disposition")).toMatch(
				/^attachment/,
			);
		},
	);

	it("serves a non-video octet-stream upload named .mov as an attachment", async () => {
		const f = await fixture();
		const bytes = ascii("Not a QuickTime movie");
		const { ticket, receipts } = await f.upload(
			bytes.length,
			"application/octet-stream",
			bytes,
			"clip.mov",
		);
		await f.confirm({
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
		});
		const response = await f.serve(ticket.resourceId);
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
		const f = await fixture();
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

	it("downloads active content with sanitized names in the manifest, Resource, Output and header", async () => {
		const f = await fixture();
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
		expect(
			(await f.get({ workspaceId: W, resourceId: ticket.resourceId })).filename,
		).toBe("ab.html");
		const response = await f.serve(ticket.resourceId);
		expect(response.headers.get("Content-Type")).toBe(
			"application/octet-stream",
		);
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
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
	const xlsx =
		"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

	it("leaves no unreadable rows when two confirmations in a batch are interrupted", async () => {
		const f = await fixture();
		const bytes = await buildXlsx({
			kind: "sheet",
			columns: ["Amount"],
			rows: [[42]],
		});
		const batch = await Promise.all(
			Array.from({ length: 6 }, async (_, index) => {
				const filename = `Batch ${index + 1}.xlsx`;
				const { ticket, receipts } = await f.upload(
					bytes.length,
					xlsx,
					bytes,
					filename,
				);
				return {
					filename,
					input: {
						workspaceId: W,
						resourceId: ticket.resourceId,
						parts: receipts,
						document: true,
					},
				};
			}),
		);
		const [beforeFile, beforeDocument, ...uninterrupted] = batch;
		const query = f.runtime.outputQuery.bind(f.runtime);
		const interruption = vi
			.spyOn(f.runtime, "outputQuery")
			.mockImplementation(async (scope, operation) => {
				if (
					(operation.op === "resources" &&
						operation.query.operation === "ensure" &&
						operation.query.params.id === beforeFile!.input.resourceId) ||
					(operation.op === "create" &&
						operation.output.id === beforeDocument!.input.resourceId)
				)
					throw new Error("Confirmation interrupted");
				return query(scope, operation);
			});
		const confirm = ({ input }: (typeof batch)[number]) => f.confirm(input);
		const reopen = async ({ filename, input }: (typeof batch)[number]) => {
			expect(await f.get(input)).toMatchObject({ filename, mimeType: xlsx });
			const response = await f.serve(input.resourceId);
			expect(response.status).toBe(200);
			expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
		};
		const results = await Promise.allSettled(batch.map(confirm));
		expect(results.map(({ status }) => status)).toEqual([
			"rejected",
			"rejected",
			"fulfilled",
			"fulfilled",
			"fulfilled",
			"fulfilled",
		]);
		const listedFiles = async () =>
			(
				await f.engine.query(
					"SELECT id FROM os_workspace_resources WHERE resource_type = 'file'",
				)
			).rows;
		// A new page can see four Documents and five files, all of which open.
		expect(count(f.objectSql, "os_outputs")).toBe(4);
		expect(await listedFiles()).toHaveLength(5);
		await expect(f.get(beforeFile!.input)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await Promise.all([beforeDocument!, ...uninterrupted].map(reopen));

		interruption.mockRestore();
		await Promise.all([beforeFile!, beforeDocument!].map(confirm));
		await Promise.all(batch.map(reopen));
		expect(count(f.objectSql, "os_outputs")).toBe(6);
		expect(await listedFiles()).toHaveLength(6);
	});

	it("stores a spreadsheet's cells on its document and validates its type", async () => {
		const f = await fixture();
		const bytes = await buildXlsx({
			kind: "sheet",
			columns: ["Item", "Count", "Price"],
			rows: [
				["Paper", 2, 3.5],
				["Ink", 1, 10],
			],
		});
		const { ticket, receipts } = await f.upload(
			bytes.length,
			xlsx,
			bytes,
			"Supplies.xlsx",
		);
		const result = await f.confirm({
			workspaceId: W,
			resourceId: ticket.resourceId,
			parts: receipts,
			document: true,
		});
		expect(result.resource.metadata?.mimeType).toBe(xlsx);
		const output = await createRouterClient(osOutputProcedures.get, {
			context: f.context(),
			interceptors: [workspaceTestRequest],
		})({ outputId: result.outputId! });
		const content = output.currentRevision.content;
		if (content.kind !== "document") throw new Error("expected a document");
		// The document stays a read-only preview; the text rides on the file.
		expect(content.blocks).toEqual([]);
		expect(
			content.file?.extract?.find((block) => block.type === "table"),
		).toMatchObject({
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
	});

	it("keeps an unreadable office file as a plain upload", async () => {
		const f = await fixture();
		const bytes = ascii("PK\u0003\u0004 not really a workbook");
		const { ticket, receipts } = await f.upload(
			bytes.length,
			xlsx,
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
			interceptors: [workspaceTestRequest],
		})({ outputId: result.outputId! });
		expect(output.currentRevision.content).toEqual({
			kind: "document",
			blocks: [],
			richText: { type: "doc", content: [] },
			file: { workspaceId: W, resourceId: ticket.resourceId },
		});
	});
});
