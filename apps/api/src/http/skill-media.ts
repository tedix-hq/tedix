import { isInertContentType } from "../lib/artifact-serve";

/**
 * RFC 6266 attachment header: an ASCII `filename` for old clients and the
 * exact UTF-8 name in `filename*`. A raw non-Latin-1 name would make the
 * Response constructor throw, and a raw quote would end the parameter early.
 */
export function attachmentDisposition(name: string): string {
	const fallback =
		name
			.normalize("NFKD")
			.replace(/[^\x20-\x7e]|["\\]/g, "_")
			.trim() || "download";
	const encoded = encodeURIComponent(name).replace(
		/['()*]/g,
		(char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
	);
	return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/**
 * A skill chooses its artifact's media type, and these bytes can be opened on a
 * signed-in origin. The declared type is never second-guessed by the browser,
 * and anything that can carry script (SVG, HTML, unknown types) opens in a
 * sandbox with no script and no access to the origin's cookies or storage.
 */
export function skillMediaSecurityHeaders(
	mimeType: string,
): Record<string, string> {
	return {
		"X-Content-Type-Options": "nosniff",
		...(isInertContentType(mimeType)
			? {}
			: { "Content-Security-Policy": "default-src 'none'; sandbox" }),
	};
}

interface StoredSkillMediaArtifact {
	mimeType: string;
	contentInline: string | null;
	contentR2Key: string | null;
}

export async function readSkillMedia(
	env: CloudflareEnv,
	artifact: StoredSkillMediaArtifact,
): Promise<
	| {
			bytes: ArrayBuffer | Uint8Array<ArrayBufferLike>;
			mimeType: string;
	  }
	| null
	| undefined
> {
	const { extractMediaBytes, isMediaMimeType } =
		await import("../lib/skill-media-url");
	if (
		artifact.contentR2Key &&
		isMediaMimeType(artifact.mimeType) &&
		/^(?:audio|image|video)\//.test(artifact.mimeType)
	) {
		const object = await (
			env as unknown as { SKILL_ARTIFACTS?: R2Bucket }
		).SKILL_ARTIFACTS?.get(artifact.contentR2Key);
		return object
			? { bytes: await object.arrayBuffer(), mimeType: artifact.mimeType }
			: undefined;
	}

	let content = artifact.contentInline;
	if (content == null && artifact.contentR2Key) {
		const object = await (
			env as unknown as { SKILL_ARTIFACTS?: R2Bucket }
		).SKILL_ARTIFACTS?.get(artifact.contentR2Key);
		content = object ? await object.text() : null;
	}
	if (content == null) return undefined;
	return extractMediaBytes(content);
}
