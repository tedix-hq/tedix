import { createHash } from "node:crypto";
import { UUID } from "./hooks/hook-identifiers";
import { isObject } from "./hooks/hook-json";

export const CHUNK_BYTES = 18_000;
export const MAX_BYTES = 3_000_000;
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
export const TRANSFER_SCHEMA = "commit-handoff-v1";
export const PART_SCHEMA = "commit-handoff-part-v1";

export interface CommitHandoff {
	version: 1;
	workItemId: string;
	projectId: string;
	repository: string;
	sourceCommit: string;
	sha256: string;
	size: number;
	parts: number;
	checks: string;
}

export function parseHandoff(value: unknown): CommitHandoff {
	if (
		!isObject(value) ||
		value.version !== 1 ||
		typeof value.workItemId !== "string" ||
		!UUID.test(value.workItemId) ||
		typeof value.projectId !== "string" ||
		!UUID.test(value.projectId) ||
		typeof value.repository !== "string" ||
		!value.repository ||
		value.repository.length > 500 ||
		typeof value.sourceCommit !== "string" ||
		!SHA.test(value.sourceCommit) ||
		typeof value.sha256 !== "string" ||
		!DIGEST.test(value.sha256) ||
		typeof value.size !== "number" ||
		!Number.isSafeInteger(value.size) ||
		value.size < 1 ||
		value.size > MAX_BYTES ||
		value.parts !== Math.ceil(value.size / CHUNK_BYTES) ||
		typeof value.checks !== "string" ||
		!value.checks.trim() ||
		value.checks.length > 4000
	)
		throw new Error("Invalid commit handoff manifest");
	return value as unknown as CommitHandoff;
}

export function verifyHandoff(handoff: CommitHandoff, parts: string[]): Buffer {
	if (parts.length !== handoff.parts)
		throw new Error("Missing commit handoff part");
	const chunks = parts.map((part, index) => {
		const bytes = Buffer.from(part, "base64");
		if (
			bytes.toString("base64") !== part ||
			bytes.length !== Math.min(CHUNK_BYTES, handoff.size - index * CHUNK_BYTES)
		)
			throw new Error("Invalid commit handoff part");
		return bytes;
	});
	const bytes = Buffer.concat(chunks);
	if (createHash("sha256").update(bytes).digest("hex") !== handoff.sha256)
		throw new Error("Commit handoff SHA-256 mismatch");
	if (
		!bytes
			.subarray(0, 80)
			.toString()
			.startsWith(`From ${handoff.sourceCommit} Mon Sep 17 00:00:00 2001\n`)
	)
		throw new Error("Commit handoff source commit mismatch");
	if (
		(
			bytes
				.toString()
				.match(/^From [a-f0-9]{40} Mon Sep 17 00:00:00 2001$/gm) ?? []
		).length !== 1
	)
		throw new Error("Commit handoff must contain exactly one commit");
	return bytes;
}
