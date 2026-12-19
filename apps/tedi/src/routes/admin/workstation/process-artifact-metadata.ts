export function sanitizeArtifactIdPart(value: string): string {
	return (
		value
			.trim()
			.replace(/[^A-Za-z0-9._:-]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 96) || "unknown"
	);
}

export function compactArtifactMetadata(
	input: Record<string, unknown>,
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(input)) {
		if (value === undefined || value === null || value === "") continue;
		out[key] = value;
	}
	return out;
}

export function workstationSourceArtifactRefs(
	refs: readonly string[],
): string[] {
	return Array.from(
		new Set(
			refs.map((ref) => ref.trim()).filter((ref) => ref.startsWith("r2://")),
		),
	);
}

export function resolveWorkstationArtifactScopeRunId(input: {
	kernelRunId?: string | null;
	workItemId?: string | null;
}): string | null {
	const kernelRunId = input.kernelRunId?.trim();
	if (kernelRunId) return kernelRunId;
	const workItemId = input.workItemId?.trim();
	return workItemId ? `work-item:${workItemId}` : null;
}

export function workstationArtifactDescriptor(
	ref: string,
	index: number,
): { idPart: string; mimeType: string; name: string; refType: string } {
	const fileName = ref.split(/[/?#]/).filter(Boolean).at(-1) ?? `log-${index}`;
	if (fileName === "evidence.json") {
		return {
			idPart: "evidence",
			mimeType: "application/json",
			name: "evidence.json",
			refType: "evidence",
		};
	}
	if (fileName === "stdout.log") {
		return {
			idPart: "stdout",
			mimeType: "text/plain; charset=utf-8",
			name: "stdout.log",
			refType: "stdout",
		};
	}
	if (fileName === "stderr.log") {
		return {
			idPart: "stderr",
			mimeType: "text/plain; charset=utf-8",
			name: "stderr.log",
			refType: "stderr",
		};
	}
	const idPart = sanitizeArtifactIdPart(fileName || `log-${index}`);
	return {
		idPart,
		mimeType: "application/octet-stream",
		name: fileName || `log-${index}`,
		refType: "other",
	};
}
