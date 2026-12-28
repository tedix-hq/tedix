/**
 * Names and ids for a cloud Computer's process log artifacts. The tedi edge and
 * the tedi runtime both build the same artifact rows, so both must use these.
 */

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
