export const RECOVERY_CHECKPOINT_VERSION = 1;
export const MAX_CHECKPOINT_BYTES = 8 * 1024 * 1024;
export const CHECKPOINT_COMMIT = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const HASH = /^[a-f0-9]{64}$/;

export type RecoveryCheckpointProvenance = {
	taskId: string;
	workstationId: string;
	leaseId: string;
	containerPlacementId: string;
};

export type BundleDescriptor = {
	key: string;
	bytes: number;
	sha256: string;
	prerequisite: string;
};

export type RecoveryCheckpointManifest = {
	version: typeof RECOVERY_CHECKPOINT_VERSION;
	baseCommit: string;
	bytes: number;
	createdAt: string;
	patchKey: string;
	patchEncoding?: "base64";
	reason: string;
	workdir: string;
	provenance?: RecoveryCheckpointProvenance;
	preparedStartSha?: string;
	bundle?: BundleDescriptor;
	clean?: true;
};

export function byteLength(value: string): number {
	return new TextEncoder().encode(value).byteLength;
}

function validProvenance(value: RecoveryCheckpointProvenance): boolean {
	return (
		!!value &&
		[
			value.taskId,
			value.workstationId,
			value.leaseId,
			value.containerPlacementId,
		].every(
			(part) =>
				typeof part === "string" && part.length > 0 && part.length <= 256,
		)
	);
}

export function validateCheckpointIdentity(input: {
	preparedStartSha: string;
	provenance: RecoveryCheckpointProvenance;
	workdir: string;
}): void {
	if (
		!CHECKPOINT_COMMIT.test(input.preparedStartSha) ||
		!validProvenance(input.provenance) ||
		!input.workdir.startsWith("/")
	) {
		throw new Error("invalid checkpoint repository identity");
	}
}

export function parseCheckpointManifest(
	text: string,
): RecoveryCheckpointManifest {
	if (byteLength(text) > 16_384)
		throw new Error("recovery manifest is oversized");
	const value = JSON.parse(text) as RecoveryCheckpointManifest;
	if (
		!value ||
		value.version !== RECOVERY_CHECKPOINT_VERSION ||
		!CHECKPOINT_COMMIT.test(value.baseCommit) ||
		!Number.isSafeInteger(value.bytes) ||
		value.bytes < 0 ||
		value.bytes > MAX_CHECKPOINT_BYTES ||
		typeof value.createdAt !== "string" ||
		typeof value.reason !== "string" ||
		typeof value.workdir !== "string" ||
		(value.patchEncoding !== undefined && value.patchEncoding !== "base64") ||
		typeof value.patchKey !== "string" ||
		!/[a-f0-9]{64}\.patch$/.test(value.patchKey) ||
		(value.provenance !== undefined && !validProvenance(value.provenance)) ||
		(value.preparedStartSha !== undefined &&
			!CHECKPOINT_COMMIT.test(value.preparedStartSha)) ||
		(value.clean !== undefined && value.clean !== true)
	)
		throw new Error("invalid recovery checkpoint manifest");
	if (
		value.bundle !== undefined &&
		(!value.bundle ||
			!value.provenance ||
			!value.preparedStartSha ||
			value.bundle.prerequisite !== value.preparedStartSha ||
			!HASH.test(value.bundle.sha256) ||
			typeof value.bundle.key !== "string" ||
			!value.bundle.key.endsWith(`/${value.bundle.sha256}.bundle`) ||
			!CHECKPOINT_COMMIT.test(value.bundle.prerequisite) ||
			!Number.isSafeInteger(value.bundle.bytes) ||
			value.bundle.bytes <= 0 ||
			value.bundle.bytes + value.bytes > MAX_CHECKPOINT_BYTES)
	) {
		throw new Error("invalid recovery bundle descriptor");
	}
	if (
		value.clean &&
		(value.bytes !== 0 ||
			value.bundle ||
			!value.provenance ||
			value.baseCommit !== value.preparedStartSha)
	)
		throw new Error("invalid clean checkpoint");
	return value;
}
