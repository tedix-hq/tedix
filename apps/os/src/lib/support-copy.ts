import type { SupportStatus } from "@tedix/api-contract/schemas/support";
import { germanCopy } from "@/shared/os-copy-de";

export function supportStatusLabel(status: SupportStatus) {
	const labels = {
		received: ["Received", "Eingegangen"],
		triaging: ["Under review", "Wird geprüft"],
		"needs-info": ["More information needed", "Weitere Angaben nötig"],
		"in-progress": ["In progress", "In Bearbeitung"],
		answered: ["Answered", "Beantwortet"],
		resolved: ["Resolved", "Gelöst"],
		"closed-without-confirmation": [
			"Closed without confirmation",
			"Ohne Bestätigung geschlossen",
		],
	} satisfies Record<typeof status, [string, string]>;
	return germanCopy(...labels[status]);
}
