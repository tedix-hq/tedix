function stringArrayFromUnknown(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: [];
}

export function workstationProcessArtifactRefs(
	jobRefs: unknown,
	evidenceRefs: unknown,
): string[] {
	const refs = stringArrayFromUnknown(jobRefs);
	return refs.length > 0 ? refs : stringArrayFromUnknown(evidenceRefs);
}

export function findWorkstationTerminalEvidenceRef(
	refs: unknown,
): string | undefined {
	return Array.isArray(refs)
		? refs.find(
				(ref): ref is string =>
					typeof ref === "string" &&
					ref.startsWith("r2://") &&
					ref.endsWith("/evidence.json"),
			)
		: undefined;
}
