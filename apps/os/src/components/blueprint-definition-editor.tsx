import { Plus, Trash } from "@phosphor-icons/react";
import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import type { OsBlueprintRevision } from "@tedix/api-contract/schemas/os-blueprints";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useForm, useStore } from "@tanstack/react-form";
import type { ReactNode } from "react";
import { useEffect, useMemo } from "react";
import { FormInput } from "@/components/forms/form-input";
import { FormTextarea } from "@/components/forms/form-textarea";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { errorMessage, isConflictError } from "@/lib/orpc-error";
import { FormField } from "@/components/kumo/forms/form-field";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { blueprintDetailQueryOptions } from "@/lib/query-options/workspaces";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	useOsFormattingPreferences,
	formatCount,
	sentenceCase,
} from "@/lib/format";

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

function RequirementsSummary({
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
function parseListInput(value: string): string[] {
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

function newGadgetDraft(): GadgetDraft {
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

/** The contract requires a non-empty name and entry on every declared gadget. */
function draftValidationError(draft: DefinitionDraft): string | null {
	for (const [index, gadget] of draft.gadgets.entries()) {
		if (!gadget.name.trim()) return `App ${index + 1} needs a name`;
		if (!gadget.entry.trim()) return `App ${index + 1} needs an entry point`;
	}
	return null;
}

export function EditorLabel({ children }: { children: ReactNode }) {
	return (
		<Text as="span" className="text-kumo-subtle" role="label">
			{children}
		</Text>
	);
}

export function DefinitionEditor({
	blueprintId,
	currentRevision,
}: {
	blueprintId: string;
	currentRevision: OsBlueprintRevision | null;
}) {
	const queryClient = useQueryClient();
	const defaultValues = useMemo(
		() => definitionToDraft(currentRevision?.definition ?? null),
		[currentRevision],
	);
	const form = useForm({
		defaultValues,
		onSubmit: ({ value }) => revise.mutate(draftToDefinition(value)),
	});
	useEffect(() => {
		form.reset(defaultValues);
	}, [defaultValues, form]);
	const draft = useStore(form.store, (state) => state.values);
	const validationError = draftValidationError(draft);

	const revise = useMutation({
		mutationFn: (definition: OsBlueprintDefinition) =>
			osApi.osWorkspaces.blueprints.revise({
				blueprintId,
				definition,
				expectedRevision: currentRevision?.revision ?? 0,
			}),
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: blueprintDetailQueryOptions(blueprintId).queryKey,
			});
			queryClient.invalidateQueries({ queryKey: osQueryKeys.blueprints() });
		},
	});

	const reloadLatest = () => {
		revise.reset();
		queryClient.invalidateQueries({
			queryKey: blueprintDetailQueryOptions(blueprintId).queryKey,
		});
	};

	return (
		<form
			className="grid gap-3"
			onSubmit={(event) => {
				event.preventDefault();
				event.stopPropagation();
				void form.handleSubmit();
			}}
		>
			<EditorLabel>Definition</EditorLabel>
			{draft.gadgets.length === 0 && (
				<Text role="label" tone="secondary" className="m-0">
					No apps declared yet.
				</Text>
			)}
			<form.Field name="gadgets" mode="array">
				{(gadgetsField) =>
					draft.gadgets.length > 0 && (
						<ul className="m-0 grid list-none gap-3 p-0">
							{draft.gadgets.map((gadget, index) => (
								<Surface
									render={<li />}
									key={gadget.id}
									className="grid gap-2 p-3"
								>
									<div className="flex items-center justify-between gap-2">
										<Text as="span" role="label" tone="secondary">
											App {index + 1}
										</Text>
										<Button
											size="icon-sm"
											variant="ghost"
											aria-label={`Remove app ${index + 1}`}
											onClick={() => gadgetsField.removeValue(index)}
										>
											<Trash size={14} />
										</Button>
									</div>
									{(["name", "entry", "capabilities"] as const).map((key) => (
										<FormField
											key={key}
											form={form}
											name={`gadgets[${index}].${key}`}
											label={
												key === "entry" ? "Entry point" : sentenceCase(key)
											}
										>
											{(field, meta) => (
												<FormInput
													field={field}
													{...meta}
													aria-label={`App ${index + 1} ${key}`}
													placeholder={
														key === "entry" ? "gadgets/report.tsx" : undefined
													}
												/>
											)}
										</FormField>
									))}
									<FormField
										form={form}
										name={`gadgets[${index}].notes`}
										label="Notes"
										optional
									>
										{(field, meta) => (
											<FormTextarea
												field={field}
												{...meta}
												aria-label={`App ${index + 1} notes`}
											/>
										)}
									</FormField>
								</Surface>
							))}
						</ul>
					)
				}
			</form.Field>
			<Button
				size="sm"
				variant="outline"
				className="w-fit"
				onClick={() => form.pushFieldValue("gadgets", newGadgetDraft())}
			>
				<Plus size={14} />
				Add app
			</Button>
			<div className="grid gap-1">
				<EditorLabel>Pinned requirements</EditorLabel>
				<RequirementsSummary requirements={draft.requirements} />
			</div>
			<div className="flex flex-wrap items-center gap-2">
				<Button
					size="sm"
					disabled={validationError !== null || revise.isPending}
					type="submit"
				>
					{revise.isPending ? "Saving…" : "Save definition"}
				</Button>
				{validationError && (
					<Text as="span" role="label" tone="secondary">
						{validationError}
					</Text>
				)}
			</div>
			{revise.isError &&
				(isConflictError(revise.error) ? (
					<Alert variant="destructive">
						<AlertTitle>A newer version was saved</AlertTitle>
						<AlertDescription>
							A newer revision was recorded while you were editing — reload the
							latest definition and re-apply your changes.
						</AlertDescription>
						<Button
							size="sm"
							variant="outline"
							className="mt-2 w-fit"
							onClick={reloadLatest}
						>
							Reload latest
						</Button>
					</Alert>
				) : (
					<Alert variant="destructive">
						<AlertTitle>Saving the definition failed</AlertTitle>
						<AlertDescription>
							{errorMessage(
								revise.error,
								"Could not save your template changes.",
							)}
						</AlertDescription>
					</Alert>
				))}
		</form>
	);
}
