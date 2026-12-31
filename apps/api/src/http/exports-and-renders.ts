import type { Hono } from "hono";
import {
	exportResponse,
	parseExportFilename,
	renderRangeNotSatisfiable,
	renderResponse,
} from "./exports-and-renders-response";
import { readMediaSession, resolveMediaRouteOrgId } from "./shared";

export function registerExportsAndRenders(
	app: Hono<{ Bindings: CloudflareEnv }>,
) {
	app.get("/video-renders/:renderId/media", async (c) => {
		const renderId = c.req.param("renderId");
		if (
			!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
				renderId,
			)
		) {
			return c.text("Not found", 404);
		}
		const payload = await readMediaSession(
			c.req.raw,
			c.env,
			"api:video-renders",
		);
		if (!payload) return c.text("Unauthorized", 401);
		const { coreDb } = await import("@tedix/db/core-store/scope");
		const orgId = await resolveMediaRouteOrgId(
			coreDb(c.env),
			payload,
			c.req.header("X-Tedix-Tenant-Id") ?? undefined,
		);
		if (!orgId) return c.text("No organization context", 403);

		// Historical renders from the retired video-renderer Worker. The MP4 was
		// written once, on completion, under the organization's own prefix.
		const bucket = c.env.TEDI_R2_BUCKET;
		const key = `video-renders/${orgId}/${renderId}/output.mp4`;
		let object: R2ObjectBody | null;
		try {
			object = await bucket.get(key, { range: c.req.raw.headers });
		} catch (error) {
			// R2 rejects unsatisfiable ranges before returning the object metadata.
			if (!(error instanceof Error) || !error.message.endsWith("(10039)")) {
				throw error;
			}
			const metadata = await bucket.head(key);
			return metadata
				? renderRangeNotSatisfiable(metadata.size)
				: c.text("Not found", 404);
		}
		if (!object) return c.text("Not found", 404);
		const range = c.req.header("Range") ? object.range : undefined;
		return renderResponse(object, range);
	});

	// Bulk portable snapshots use a scoped bearer minted by the governed oRPC
	// procedure. The byte path stays outside Code Mode's bounded result envelope.
	app.get("/portable/tedis/:tediId/snapshot/:section", async (c) => {
		const authorization = c.req.header("Authorization");
		if (!authorization?.startsWith("Bearer ")) {
			return c.text("Unauthorized", 401);
		}
		const { verifyPortableSnapshotTicket } =
			await import("../lib/portable-snapshot-ticket");
		const ticket = await verifyPortableSnapshotTicket({
			secret: c.env.SECRETS_MASTER_KEY,
			token: authorization.slice("Bearer ".length),
			nowMs: Date.now(),
		});
		if (!ticket || ticket.tediId !== c.req.param("tediId")) {
			return c.text("Unauthorized", 401);
		}
		const { PortableTediSnapshotSectionSchema } =
			await import("@tedix/api-contract/schemas/portable-tedi");
		const section = PortableTediSnapshotSectionSchema.safeParse(
			c.req.param("section"),
		);
		const limitText = c.req.query("limit") ?? "500";
		const limit = Number(limitText);
		const afterId = c.req.query("afterId");
		if (
			!section.success ||
			!/^\d{1,3}$/.test(limitText) ||
			!Number.isInteger(limit) ||
			limit < 1 ||
			limit > 500 ||
			(afterId !== undefined && (afterId.length < 1 || afterId.length > 200))
		) {
			return c.text("Invalid portable snapshot page", 400);
		}
		const { coreDb, coreQueryDb } = await import("@tedix/db/core-store/scope");
		const { EVERYONE_READER } =
			await import("@tedix/db/queries/rationale-records/readable-by");
		const { readPortableSnapshotPageForOrganization } =
			await import("../rpc/routers/tedis/portable-snapshot");
		try {
			const page = await readPortableSnapshotPageForOrganization(
				coreDb(c.env),
				ticket.organizationId,
				{ tediId: ticket.tediId, section: section.data, limit, afterId },
				// The ticket names no person, so the file holds what all may read.
				EVERYONE_READER,
			);
			c.header("Cache-Control", "no-store");
			return c.json(page);
		} catch (error) {
			if (
				error instanceof Error &&
				"code" in error &&
				error.code === "NOT_FOUND"
			) {
				return c.text("Not found", 404);
			}
			throw error;
		}
	});

	// Import pages use a different HMAC purpose from export reads. The token is
	// issued only to an interactive org user and the target stays paused.
	app.post("/portable/tedis/:tediId/import/:section", async (c) => {
		const authorization = c.req.header("Authorization");
		if (!authorization?.startsWith("Bearer ")) {
			return c.text("Unauthorized", 401);
		}
		const { verifyPortableImportTicket } =
			await import("../lib/portable-import-ticket");
		const ticket = await verifyPortableImportTicket({
			secret: c.env.SECRETS_MASTER_KEY,
			token: authorization.slice("Bearer ".length),
			nowMs: Date.now(),
		});
		if (
			!ticket ||
			ticket.tediId !== c.req.param("tediId") ||
			c.req.header("X-Tedix-Portable-Manifest") !== ticket.manifestSha256
		) {
			return c.text("Unauthorized", 401);
		}
		const maxBytes = 32 * 1024 * 1024;
		const declaredBytes = Number(c.req.header("Content-Length") ?? "0");
		if (declaredBytes > maxBytes) return c.text("Import page too large", 413);
		const stream = c.req.raw.body;
		if (!stream) return c.text("Missing portable import page", 400);
		const reader = stream.getReader();
		const chunks: Uint8Array[] = [];
		let byteLength = 0;
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			byteLength += value.byteLength;
			if (byteLength > maxBytes) {
				await reader.cancel();
				return c.text("Import page too large", 413);
			}
			chunks.push(value);
		}
		const bytes = new Uint8Array(byteLength);
		let offset = 0;
		for (const chunk of chunks) {
			bytes.set(chunk, offset);
			offset += chunk.byteLength;
		}
		let raw: unknown;
		try {
			raw = JSON.parse(new TextDecoder().decode(bytes));
		} catch {
			return c.text("Invalid portable import JSON", 400);
		}
		const { PortableTediImportPageSchema } =
			await import("@tedix/api-contract/schemas/portable-tedi");
		const page = PortableTediImportPageSchema.safeParse(raw);
		if (!page.success || page.data.section !== c.req.param("section")) {
			return c.text("Invalid portable import page", 400);
		}
		const { coreDb, coreQueryDb } = await import("@tedix/db/core-store/scope");
		const { writePortableImportPage } =
			await import("../rpc/routers/tedis/portable-import");
		try {
			const acceptedRows = await writePortableImportPage(
				coreDb(c.env),
				ticket,
				page.data,
			);
			c.header("Cache-Control", "no-store");
			return c.json({ acceptedRows });
		} catch (error) {
			if (error instanceof Error && "code" in error) {
				if (error.code === "NOT_FOUND") return c.text("Not found", 404);
				if (error.code === "CONFLICT") return c.text(error.message, 409);
			}
			throw error;
		}
	});

	app.get("/os-output-zip", async (c) => {
		const { call, ORPCError } = await import("@orpc/server");
		const { createContext } = await import("../rpc/orpc");
		const { outputZipAttachment } =
			await import("../rpc/routers/os-output-zip");
		const { workspaceId, folderPath, outputIds } = c.req.query();
		c.header("Cache-Control", "private, no-store");
		try {
			return await call(
				outputZipAttachment,
				{
					workspaceId,
					folderPath,
					outputIds: outputIds?.split(","),
				},
				{
					context: createContext(c.req.raw, c.env),
				},
			);
		} catch (error) {
			if (!(error instanceof ORPCError)) throw error;
			switch (error.code) {
				case "BAD_REQUEST":
					return c.text(error.message, 400);
				case "UNAUTHORIZED":
					return c.text("Sign in to download files.", 401);
				case "FORBIDDEN":
					return c.text("You do not have access to this download.", 403);
				case "NOT_FOUND":
					return c.text(error.message, 404);
				case "SERVICE_UNAVAILABLE":
					return c.text("Could not prepare the ZIP. Try again shortly.", 503);
				default:
					return c.text("Could not prepare the ZIP.", 500);
			}
		}
	});

	/**
	 * Tedix OS output exports: stream a governed PDF/PNG produced by
	 * `osWorkspaces.outputs.export` from R2. Auth mirrors /skill-runs media above:
	 * Bearer JWT or browser session cookie (DS), org resolved through
	 * the membership-gated `resolveMediaRouteOrgId`, and the output must belong to
	 * the caller's org — a foreign output id is indistinguishable from "not
	 * found". The R2 key embeds the resolved org id, so a caller can never address
	 * another tenant's bytes even with a guessed output id.
	 */
	app.get("/os-exports/:outputId/:file", async (c) => {
		const outputId = c.req.param("outputId");
		const file = parseExportFilename(c.req.param("file"));
		if (!file) return c.text("Not found", 404);

		const payload = await readMediaSession(c.req.raw, c.env, "api:os-exports");
		if (!payload) return c.text("Unauthorized", 401);

		const { coreDb, coreQueryDb } = await import("@tedix/db/core-store/scope");
		const orgId = await resolveMediaRouteOrgId(
			coreDb(c.env),
			payload,
			c.req.header("X-Tedix-Tenant-Id") ?? undefined,
		);
		if (!orgId) return c.text("No organization context", 403);

		const { getOsOutput } =
			await import("../services/workspace-output-storage-reads");
		const { readFullOutputRevision } =
			await import("../services/workspace-output-revisions");
		const db = coreQueryDb(c.env);
		const output = await getOsOutput(db, {
			organizationId: orgId,
			outputId,
		});
		if (!output) return c.text("Not found", 404);
		if (output.workspaceId) {
			const { getOsWorkspace, isOsWorkspaceVisibleTo } =
				await import("@tedix/db/queries/os-workspaces/workspaces");
			const workspace = await getOsWorkspace(db, {
				organizationId: orgId,
				workspaceId: output.workspaceId,
			});
			if (
				workspace &&
				!isOsWorkspaceVisibleTo(workspace, {
					userIds: typeof payload.sub === "string" ? [payload.sub] : [],
				})
			)
				return c.text("Not found", 404);
		}
		const revision = await readFullOutputRevision(db, {
			organizationId: orgId,
			outputId,
			revision: Number(file.revision),
		});
		if (!revision) return c.text("Export not found", 404);
		const { parseDerivedAccessEnvelope } =
			await import("../services/os-derived-resource-access");
		const accessEnvelope = parseDerivedAccessEnvelope(revision.accessEnvelope);
		if (!accessEnvelope) return c.text("Forbidden", 403);
		const { authorizeOsOutputExportRecipient } =
			await import("../rpc/os-share-authorization");
		if (
			!(await authorizeOsOutputExportRecipient(c.req.raw, c.env, {
				organizationId: orgId,
				accessEnvelope,
				...(file.withComments ? { commentOutputId: outputId } : {}),
			}))
		) {
			return c.text("Forbidden", 403);
		}

		const object = await c.env.R2_BUCKET.get(
			`os-exports/${orgId}/${outputId}/${file.name}`,
		);
		if (!object) return c.text("Export not found", 404);
		return exportResponse(object, file, output.title, output.kind);
	});
}
