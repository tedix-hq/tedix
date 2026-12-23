import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import { Text } from "@/components/kumo/text";
import { useOsFormattingPreferences, formatCount } from "@/lib/format";

/**
 * One line describing exactly what the revision pinned. It counts declarations
 * — it never claims any of them resolved; that is the preflight verb's answer.
 */
export function requirementsSummaryText(
	requirements: OsBlueprintDefinition["requirements"],
): string {
	if (!requirements) return "no saved requirements";
	const parts = [
		`${formatCount(requirements.skills.length)} saved skills`,
		`${formatCount(requirements.connections.length)} connections`,
		`${formatCount(requirements.policies.length)} rules`,
	];
	if ((requirements.resources ?? []).length > 0) {
		parts.push(
			`${formatCount(requirements.resources?.length ?? 0)} saved resources`,
		);
	}
	if (requirements.steward) {
		parts.push(`maintained by ${requirements.steward.tediSlug}`);
	}
	if (requirements.runtime) parts.push("run limits");
	if (requirements.layout) {
		parts.push(
			`${formatCount(requirements.layout.placements.length)} app positions`,
		);
	}
	if (requirements.outputs.length > 0) {
		parts.push(`${formatCount(requirements.outputs.length)} documents`);
	}
	return parts.join(" · ");
}

export function RequirementsSummary({
	requirements,
}: {
	requirements: OsBlueprintDefinition["requirements"];
}) {
	useOsFormattingPreferences();
	return (
		<Text role="label" tone="secondary" className="m-0">
			{requirementsSummaryText(requirements)}
			{requirements
				? ". Saved requirements stay with this version. Check the setup before creating a workspace."
				: "."}
		</Text>
	);
}

/** Comma- or newline-separated operator input → trimmed, non-empty entries. */
export function parseListInput(value: string): string[] {
	return value
		.split(/[\n,]/)
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
}

export interface GadgetDraft {
	/** Local-only React key; never sent to the API. */
	id: string;
	name: string;
	entry: string;
	capabilities: string;
	notes: string;
	// Keep recursive manifest config out of TanStack Form's field-path types.
	sourceJson?: string;
}

export interface DefinitionDraft {
	gadgets: GadgetDraft[];
	/**
	 * The revision's version-pinned dependency declaration, carried through the
	 * editor untouched. Pins are authored through the API/MCP `revise` verb (they
	 * are structured `skillId`+`revision` / `(scope, slug, version)` references,
	 * not operator free text), so this surface preserves them verbatim rather
	 * than round-tripping them through comma-separated inputs that could not
	 * express a pin.
	 */
	requirements: OsBlueprintDefinition["requirements"];
	/** Skills the blueprint carries as source; preserved verbatim, like requirements. */
	skills?: OsBlueprintDefinition["skills"];
}

let gadgetDraftSeq = 0;

export function newGadgetDraft(): GadgetDraft {
	gadgetDraftSeq += 1;
	return {
		id: `gadget-draft-${gadgetDraftSeq}`,
		name: "",
		entry: "",
		capabilities: "",
		notes: "",
	};
}

export function definitionToDraft(
	definition: OsBlueprintDefinition | null,
): DefinitionDraft {
	if (!definition) {
		return { gadgets: [], requirements: null };
	}
	return {
		gadgets: definition.gadgets.map((gadget) => ({
			...newGadgetDraft(),
			sourceJson: JSON.stringify(gadget),
			name: gadget.name,
			entry: gadget.manifest.entry,
			capabilities: gadget.manifest.capabilities.join(", "),
			notes: gadget.manifest.notes ?? "",
		})),
		requirements: definition.requirements,
		...(definition.skills ? { skills: definition.skills } : {}),
	};
}

export function draftToDefinition(
	draft: DefinitionDraft,
): OsBlueprintDefinition {
	return {
		gadgets: draft.gadgets.map((gadget) => {
			const notes = gadget.notes.trim();
			const source: OsBlueprintDefinition["gadgets"][number] | undefined =
				gadget.sourceJson ? JSON.parse(gadget.sourceJson) : undefined;
			const manifest = {
				...source?.manifest,
				capabilities: parseListInput(gadget.capabilities),
				entry: gadget.entry.trim(),
				...(notes ? { notes } : {}),
			};
			if (!notes) delete manifest.notes;
			return {
				name: gadget.name.trim(),
				manifest,
				...(source?.files ? { files: source.files } : {}),
			};
		}),
		...(draft.skills ? { skills: draft.skills } : {}),
		requirements: draft.requirements,
	};
}
