import { sha256Hex } from "@tedix/worker-kit/crypto";

export async function deterministicArtifactReleaseId(
	prefix: string,
	fields: string[],
) {
	const digest = await sha256Hex(
		new TextEncoder().encode(JSON.stringify(fields)),
	);
	return `${prefix}:${digest}`;
}
