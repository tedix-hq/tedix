import type { Hono } from "hono";
import { registerCatalogAssets } from "./catalog-assets";
import { resolveUntrustedContentOrigin } from "../lib/untrusted-origin";
import {
	artifactSubpath,
	authorizeSessionArtifactBytes,
	getActiveSignedArtifactRelease,
	ownsArtifactUri,
	privateTextArtifactResponse,
	readSignedArtifactRequest,
	releaseMatchesArtifact,
	streamArtifactRow,
	verifySignedArtifactRequest,
} from "./artifact-route-helpers";
import {
	readMediaSession,
	resolveMediaRouteOrgId,
	untrustedContentRedirect,
} from "./shared";

export function registerArtifactRoutes(app: Hono<{ Bindings: CloudflareEnv }>) {
	registerCatalogAssets(app);
	// =============================================================================
	// ARTIFACT SERVING
	// =============================================================================
	// Open a durable tedi deliverable (`record_artifact` → `tedi_artifacts`) in the
	// browser. Two access modes mirror the skill-media routes above:
	//   - Signed share token (public; the URL IS the capability, org-checked at mint):
	//       GET /artifacts/s/:tediId/:artifactId?exp=&sig=
	//   - Operator session (DS cookie / Bearer JWT, org-scoped ownership):
	//       GET /artifacts/:tediId/:artifactId
	// Both stream the raw R2 object via streamArtifactObject() — HTML renders,
	// PDF/image open inline, CSV/blob download, video Range-scrubs.
	// BUNDLE artifacts (`metadata.bundle === true`, uri = r2 prefix) additionally
	// serve subpaths — `/artifacts[/s]/:tediId/:artifactId/js/app.js` — so a
	// multi-file interactive dashboard resolves its own subresources relative to
	// the artifact URL. The signed token covers (tediId, artifactId); subpaths
	// ride the same capability.

	const handleSignedArtifact = async (c: {
		env: CloudflareEnv;
		req: {
			param: (k: string) => string;
			query: (k: string) => string | undefined;
			header: (k: string) => string | undefined;
			url: string;
		};
		text: (body: string, status: 403 | 404) => Response;
	}) => {
		const bounce = untrustedContentRedirect(c.env, c.req.url);
		if (bounce) return bounce;
		const signed = readSignedArtifactRequest(c.req);
		if (!signed) return c.text("Not found", 404);
		if (!(await verifySignedArtifactRequest(c.env, signed)))
			return c.text("Invalid or expired artifact token", 403);

		const { coreDb } = await import("@tedix/db/core-store/scope");
		const { getTediArtifactById } =
			await import("@tedix/db/queries/kernel-runtime-events/artifact-reads");
		const db = coreDb(c.env);
		const { getTediById } = await import("@tedix/db/queries/tedi-reads");
		const tedi = await getTediById(db, signed.tediId);
		if (!tedi) return c.text("Artifact not found", 404);
		const artifact = await getTediArtifactById(db, {
			organizationId: tedi.organizationId,
			tediId: signed.tediId,
			artifactId: signed.artifactId,
		});
		if (!artifact) return c.text("Artifact not found", 404);
		if (artifactSubpath(c.req.url, 5) || c.req.header("Range"))
			return c.text("Artifact not found", 404);
		const active = await getActiveSignedArtifactRelease(db, artifact, signed);
		if (!releaseMatchesArtifact(active, artifact, signed.contentDigest))
			return c.text("Artifact not found", 404);
		const { readVerifiedPrivateTextArtifact } =
			await import("../services/artifact-immutable-publication");
		let body;
		try {
			body = await readVerifiedPrivateTextArtifact(
				c.env.TEDI_R2_BUCKET,
				artifact,
			);
		} catch {
			return c.text("Artifact not found", 404);
		}
		// Re-check after the read so a release revoked or expired mid-read never streams.
		const stillActive = await getActiveSignedArtifactRelease(
			db,
			artifact,
			signed,
		);
		const stillValid = await verifySignedArtifactRequest(c.env, signed);
		if (!stillActive || !stillValid) return c.text("Artifact not found", 404);
		return privateTextArtifactResponse(body.bytes);
	};

	app.get("/artifacts/s/:tediId/:artifactId/*", handleSignedArtifact);
	app.get("/artifacts/s/:tediId/:artifactId", handleSignedArtifact);

	const handleSessionArtifact = async (c: {
		env: CloudflareEnv;
		req: {
			param: (k: string) => string;
			header: (k: string) => string | undefined;
			url: string;
			raw: Request;
		};
		text: (body: string, status: 401 | 403 | 404) => Response;
	}) => {
		const tediId = c.req.param("tediId");
		const artifactId = c.req.param("artifactId");

		const payload = await readMediaSession(c.req.raw, c.env, "api:artifacts");
		if (!payload) return c.text("Unauthorized", 401);

		const { coreDb } = await import("@tedix/db/core-store/scope");
		const db = coreDb(c.env);
		const orgId = await resolveMediaRouteOrgId(
			db,
			payload,
			c.req.header("X-Tedix-Tenant-Id") ?? undefined,
		);
		if (!orgId) return c.text("No organization context", 403);

		const { getTediArtifactById } =
			await import("@tedix/db/queries/kernel-runtime-events/artifact-reads");
		const artifact = await getTediArtifactById(db, {
			organizationId: orgId,
			tediId,
			artifactId,
		});
		// Org-ownership is the real gate (any valid Descope subject in the owning org
		// may open it); a row from another org is indistinguishable from "not found".
		if (!artifact) {
			return c.text("Not found", 404);
		}
		if (
			!(await authorizeSessionArtifactBytes(
				c.req.raw,
				c.env,
				orgId,
				payload,
				artifact,
			))
		) {
			return c.text("Not found", 404);
		}
		if (!(await ownsArtifactUri(artifact))) {
			return c.text("Not found", 404);
		}

		// The cookie-isolated untrusted-content origin serves only reviewed-release
		// links, so a configured origin never streams session bytes here.
		if (resolveUntrustedContentOrigin(c.env).state === "configured")
			return c.text("Not found", 404);

		return streamArtifactRow(
			c.env,
			artifact,
			// ["", "artifacts", tediId, artifactId, ...subpath] → skip 4.
			artifactSubpath(c.req.url, 4),
			c.req.header("Range") ?? null,
			c.req.url,
		);
	};

	app.get("/artifacts/:tediId/:artifactId/*", handleSessionArtifact);
	app.get("/artifacts/:tediId/:artifactId", handleSessionArtifact);
}
