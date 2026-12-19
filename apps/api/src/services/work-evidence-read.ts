import type { WorkEvidence } from "@tedix/db/schema/work-evidence";
import {
	resolveBundleObject,
	streamArtifactObject,
} from "../lib/artifact-serve";
import { isOwnedArtifactR2Uri } from "../lib/artifact-uri-ownership";
import type { BaseContext } from "../rpc/orpc";
import {
	type EvidenceReference,
	resolveWorkEvidenceReference,
} from "./work-evidence-resolution";

const MAX_PREVIEW_BYTES = 50 * 1024;
const WORKSPACE_FILE_REF =
	/^tedix:\/\/workspaces\/([0-9a-f-]{36})\/files\/([0-9a-f-]{36})$/i;

function decodeUtf8Preview(
	bytes: Uint8Array,
	truncated: boolean,
): string | null {
	const maxTrim = truncated ? 3 : 0;
	for (let trim = 0; trim <= maxTrim && trim <= bytes.length; trim += 1) {
		try {
			return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
				bytes.slice(0, bytes.length - trim),
			);
		} catch {}
	}
	return null;
}

export async function resolveWorkEvidenceRow(
	context: BaseContext,
	row: WorkEvidence,
) {
	let resolved;
	try {
		resolved = await resolveWorkEvidenceReference(context, row.uri);
	} catch {
		resolved = {
			reference: {
				kind: "unsupported",
				status: "unavailable",
				digest: null,
				reason: "resolution_failed",
			} as EvidenceReference,
		};
	}
	return { ...row, reference: resolved.reference };
}

export async function previewWorkEvidence(
	context: BaseContext,
	row: WorkEvidence,
	agentRunScreenshot?: true,
) {
	const file = WORKSPACE_FILE_REF.exec(row.uri);
	if (file?.[1] && file[2]) {
		const { previewWorkspaceFileImage } =
			await import("../lib/workspace-file-routes");
		return previewWorkspaceFileImage(
			context,
			{ canonicalUri: row.uri, workspaceId: file[1], resourceId: file[2] },
			agentRunScreenshot,
		);
	}
	let resolved;
	try {
		resolved = await resolveWorkEvidenceReference(context, row.uri);
	} catch {
		return { status: "unavailable" as const, reason: "resolution_failed" };
	}
	const reference = resolved.reference;
	if (reference.kind === "external_https")
		return {
			status: "external" as const,
			href: reference.href,
			trust: "unverified_external" as const,
		};
	if (reference.status !== "available")
		return {
			status: "unavailable" as const,
			reason:
				"reason" in reference
					? (reference.reason ?? "unavailable")
					: "unavailable",
		};
	if (reference.kind === "output_revision" && "revision" in resolved) {
		const bytes = new TextEncoder().encode(resolved.revision.content);
		const truncated = bytes.byteLength > MAX_PREVIEW_BYTES;
		const text = decodeUtf8Preview(
			bytes.slice(0, MAX_PREVIEW_BYTES),
			truncated,
		);
		if (text === null)
			return { status: "unavailable" as const, reason: "non_utf8" };
		return {
			status: "available" as const,
			canonicalUri: reference.canonicalUri!,
			mediaType: reference.mediaType!,
			digest: reference.digest!,
			text,
			truncated,
		};
	}
	if (reference.kind === "artifact" && "artifact" in resolved) {
		if ("releasedText" in resolved && resolved.releasedText !== undefined)
			return {
				status: "available" as const,
				canonicalUri: reference.canonicalUri!,
				mediaType: "text/plain; charset=utf-8",
				digest: reference.digest!,
				text: resolved.releasedText,
				truncated: false,
			};
		const artifact = resolved.artifact;
		if (!artifact)
			return { status: "unavailable" as const, reason: "not_found" };
		if (
			!isOwnedArtifactR2Uri({
				uri: artifact.uri,
				organizationId: artifact.organizationId,
				tediId: artifact.tediId,
			})
		)
			return { status: "unavailable" as const, reason: "unowned_body" };
		const streamable = resolved.validatedBundle
			? resolveBundleObject(artifact, "")
			: artifact;
		if (!streamable)
			return { status: "unavailable" as const, reason: "body_unavailable" };
		const imageType = streamable.mimeType?.split(";")[0];
		if (
			imageType &&
			/^(?:image\/png|image\/jpeg|image\/webp)$/.test(imageType) &&
			reference.bundleDigestKind === "bytes"
		) {
			const response = await streamArtifactObject(
				context.env,
				streamable,
				"bytes=0-524288",
			);
			if (!response.ok)
				return { status: "unavailable" as const, reason: "body_unavailable" };
			const bytes = new Uint8Array(await response.arrayBuffer());
			if (bytes.byteLength > 524288)
				return { status: "unavailable" as const, reason: "body_too_large" };
			const digest = Array.from(
				new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
				(byte) => byte.toString(16).padStart(2, "0"),
			).join("");
			if (digest !== reference.digest)
				return { status: "unavailable" as const, reason: "digest_mismatch" };
			let binary = "";
			for (const byte of bytes) binary += String.fromCharCode(byte);
			return {
				status: "available" as const,
				canonicalUri: reference.canonicalUri!,
				mediaType: imageType,
				digest,
				text: "",
				truncated: false,
				imageDataUrl: `data:${imageType};base64,${btoa(binary)}`,
			};
		}
		const response = await streamArtifactObject(
			context.env,
			streamable,
			`bytes=0-${MAX_PREVIEW_BYTES}`,
		);
		if (!response.ok || response.status !== 206)
			return { status: "unavailable" as const, reason: "body_unavailable" };
		const bytes = new Uint8Array(await response.arrayBuffer());
		if (bytes.byteLength > MAX_PREVIEW_BYTES + 1)
			return { status: "unavailable" as const, reason: "body_too_large" };
		const truncated = bytes.byteLength > MAX_PREVIEW_BYTES;
		const text = decodeUtf8Preview(
			bytes.slice(0, MAX_PREVIEW_BYTES),
			truncated,
		);
		if (text === null) {
			return { status: "unavailable" as const, reason: "non_utf8" };
		}
		let digest = reference.digest!;
		if (reference.bundleDigestKind === "manifest") {
			const entry = resolved.validatedBundle?.files.find(
				(item) => item.path === resolved.validatedBundle?.entrypoint,
			);
			if (!entry)
				return {
					status: "unavailable" as const,
					reason: "entrypoint_digest_unavailable",
				};
			digest = entry.sha256;
		}
		return {
			status: "available" as const,
			canonicalUri: reference.canonicalUri!,
			mediaType: streamable.mimeType ?? "text/plain",
			digest,
			text,
			truncated,
		};
	}
	return { status: "unavailable" as const, reason: "unsupported_reference" };
}
