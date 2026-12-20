export type Entry = {
	path: string;
	status: string;
	rawStatus: string;
	untracked: boolean;
};

type InspectionProvenance = {
	baselineSha: string;
	currentSha: string;
	generationId: string;
	observedAt: string;
};

export function sameInspectionProvenance(
	inventory: InspectionProvenance,
	file: InspectionProvenance,
): boolean {
	return (
		inventory.baselineSha === file.baselineSha &&
		inventory.currentSha === file.currentSha &&
		inventory.generationId === file.generationId &&
		Date.parse(file.observedAt) >= Date.parse(inventory.observedAt)
	);
}

export function statusLabel(entry: Entry): string {
	return entry.status
		.split("_")
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(" ");
}

export function decodeWorkstationInspectionText(value: string): string | null {
	try {
		const bytes = Uint8Array.from(atob(value), (character) =>
			character.charCodeAt(0),
		);
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
}

export function decodeWorkstationInventory(result: {
	files?: Entry[];
}): Entry[] | null {
	return result.files ?? null;
}
