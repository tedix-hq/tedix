import type { TediArtifactRow } from "@tedix/db/queries/kernel-runtime-events/artifact-reads";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { readMediaSession } from "./shared";

type MediaSession = NonNullable<Awaited<ReturnType<typeof readMediaSession>>>;

export type SignedArtifactRequest = {
	tediId: string;
	artifactId: string;
	approvalId: string;
	contentDigest: string;
	version: string;
	exp: number;
	sig: string;
};

/**
 * Bundle subpath from the RAW pathname by position: segment 0 is "" (leading
 * slash); `skip` names how many known segments precede the subpath. Positional
 * split sidesteps how the artifactId segment was percent-encoded by the
 * caller; `resolveBundleObject` decodes the remaining segments itself.
 */
export function artifactSubpath(url: string, skip: number): string {
	return new URL(url).pathname.split("/").slice(skip).join("/");
}

/** Read a signed share link. Only reviewed-release (v=2) links exist; an unversioned bearer URL is dead. */
export function readSignedArtifactRequest(req: {
	param: (k: string) => string;
	query: (k: string) => string | undefined;
}): SignedArtifactRequest | null {
	const version = req.query("v");
	if (version === undefined) return null;
	return {
		tediId: req.param("tediId"),
		artifactId: req.param("artifactId"),
		approvalId: req.query("approval") ?? "",
		contentDigest: req.query("digest") ?? "",
		version,
		exp: Number(req.query("exp")),
		sig: req.query("sig") ?? "",
	};
}

export async function verifySignedArtifactRequest(
	env: CloudflareEnv,
	signed: SignedArtifactRequest,
): Promise<boolean> {
	if (signed.version !== "2") return false;
	const { verifyArtifactReleaseToken } = await import("../lib/artifact-url");
	return verifyArtifactReleaseToken({
		secret: env.SECRETS_MASTER_KEY,
		tediId: signed.tediId,
		artifactId: signed.artifactId,
		approvalId: signed.approvalId,
		contentDigest: signed.contentDigest,
		exp: signed.exp,
		sig: signed.sig,
		nowMs: Date.now(),
	});
}

export async function getActiveSignedArtifactRelease(
	db: DbQueryClient,
	artifact: Pick<TediArtifactRow, "organizationId" | "id">,
	signed: SignedArtifactRequest,
) {
	const { getActiveArtifactReleaseApproval } =
		await import("@tedix/db/queries/artifact-policy/releases");
	return getActiveArtifactReleaseApproval(db, {
		organizationId: artifact.organizationId,
		childArtifactId: artifact.id,
		approvalId: signed.approvalId,
		childContentDigest: signed.contentDigest,
	});
}

export function releaseMatchesArtifact(
	active: Awaited<ReturnType<typeof getActiveSignedArtifactRelease>>,
	artifact: Pick<
		TediArtifactRow,
		"organizationId" | "tediId" | "id" | "contentDigest"
	>,
	contentDigest: string,
): boolean {
	return (
		!!active &&
		artifact.contentDigest === contentDigest &&
		active.candidate.organizationId === artifact.organizationId &&
		active.candidate.tediId === artifact.tediId &&
		active.candidate.childArtifactId === artifact.id
	);
}

export function privateTextArtifactResponse(bytes: Uint8Array): Response {
	return new Response(bytes, {
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			"Content-Length": String(bytes.byteLength),
			"Cache-Control": "private, no-store",
			"X-Content-Type-Options": "nosniff",
			"Content-Security-Policy": "default-src 'none'; sandbox",
		},
	});
}

/** Classified artifacts need an access decision beyond org ownership. */
export async function authorizeSessionArtifactBytes(
	request: Request,
	env: CloudflareEnv,
	organizationId: string,
	payload: MediaSession,
	artifact: TediArtifactRow,
): Promise<boolean> {
	if (artifact.accessClassification === null) return true;
	const { createContext } = await import("../rpc/orpc");
	const { authorizeAuthenticatedArtifactBytes } =
		await import("../lib/artifact-access");
	const artifactContext = createContext(request, env);
	artifactContext.organizationId = organizationId;
	artifactContext.authType = "user";
	artifactContext.user = payload;
	artifactContext.descopeUserId = payload.sub;
	return (await authorizeAuthenticatedArtifactBytes(artifactContext, artifact))
		.allowed;
}

export async function ownsArtifactUri(artifact: {
	organizationId: string;
	tediId: string;
	uri: string | null;
}): Promise<boolean> {
	const { isOwnedArtifactR2Uri } =
		await import("../lib/artifact-uri-ownership");
	return isOwnedArtifactR2Uri(artifact);
}

/** Resolve the streamable target for an artifact row + optional bundle subpath. */
export async function streamArtifactRow(
	env: CloudflareEnv,
	artifact: {
		organizationId: string;
		tediId: string;
		uri: string | null;
		mimeType: string | null;
		metadata: unknown;
	},
	subpath: string,
	rangeHeader: string | null,
	requestUrl: string,
): Promise<Response> {
	const { isBundleArtifact, resolveBundleObject, streamArtifactObject } =
		await import("../lib/artifact-serve");
	const { isOwnedArtifactR2Uri } =
		await import("../lib/artifact-uri-ownership");
	const ownsUri = (uri: string | null) =>
		isOwnedArtifactR2Uri({
			uri,
			organizationId: artifact.organizationId,
			tediId: artifact.tediId,
		});
	if (!ownsUri(artifact.uri)) {
		return new Response("Not found", { status: 404 });
	}
	if (isBundleArtifact(artifact.metadata)) {
		// Browser base-URL correctness: the entrypoint must be served from a
		// trailing-slash URL, else relative refs (`js/app.js`, `data.json`)
		// resolve one level above the bundle. Relative Location is legal
		// (RFC 9110) and survives the Tedix OS proxy unchanged.
		const url = new URL(requestUrl);
		if (subpath === "" && !url.pathname.endsWith("/")) {
			return new Response(null, {
				status: 302,
				headers: { Location: `${url.pathname}/${url.search}` },
			});
		}
		const target = resolveBundleObject(artifact, subpath);
		if (!target || !ownsUri(target.uri)) {
			return new Response("Not found", { status: 404 });
		}
		return streamArtifactObject(env, target, rangeHeader);
	}
	if (subpath) {
		// Subpaths only exist on bundles; a single-file artifact has none.
		return new Response("Not found", { status: 404 });
	}
	return streamArtifactObject(
		env,
		{ uri: artifact.uri, mimeType: artifact.mimeType },
		rangeHeader,
	);
}
