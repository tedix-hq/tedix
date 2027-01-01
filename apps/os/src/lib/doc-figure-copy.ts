import { germanCopy } from "@/shared/os-copy-de";
import type { DocFigureClaim } from "./doc-figure-claims";

export function docFigureSummary(claims: DocFigureClaim[]) {
	if (!claims.length)
		return germanCopy(
			"No figure claims found.",
			"Keine Zahlenangaben gefunden.",
		);
	const checked = claims.filter((claim) => claim.status === "checked");
	const differences = checked.filter((claim) => !claim.matches).length;
	const skipped = claims.length - checked.length;
	return germanCopy(
		`Checked: ${checked.length}. Differences to review: ${differences}. Not checked: ${skipped}.`,
		`Geprüft: ${checked.length}. Abweichungen: ${differences}. Nicht geprüft: ${skipped}.`,
	);
}

export function docFigureStatus(claim: DocFigureClaim) {
	switch (claim.status) {
		case "checked":
			return claim.matches
				? germanCopy("Matches source", "Stimmt mit der Quelle überein")
				: germanCopy("Differs from source", "Weicht von der Quelle ab");
		case "historical":
			return germanCopy(
				"Skipped: marked historical",
				"Übersprungen: als historisch markiert",
			);
		case "unsupported":
			return germanCopy(
				"Not checked: use a label and a plain number",
				"Nicht geprüft: verwende eine Bezeichnung und eine einfache Zahl",
			);
		case "ambiguous":
			return germanCopy(
				"Not checked: the source is ambiguous",
				"Nicht geprüft: die Quelle ist mehrdeutig",
			);
		case "nonNumeric":
			return germanCopy(
				"Not checked: source cell has no plain number",
				"Nicht geprüft: die Quellzelle enthält keine einfache Zahl",
			);
		case "missing":
			return germanCopy(
				"Not checked: no source label matches",
				"Nicht geprüft: keine passende Bezeichnung in den Quellen",
			);
	}
}
