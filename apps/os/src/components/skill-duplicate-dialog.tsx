import { Copy } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	skillCatalogQueryOptions,
	skillDetailQueryOptions,
} from "@/lib/query-options/skills";

/** The skill address the server mints from a title (skill-validation slugify). */
function skillSlug(title: string): string {
	return title
		.toLowerCase()
		.replace(/[^a-z0-9\s-]/g, "")
		.replace(/\s+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 64)
		.replace(/-$/, "");
}

/** What the copy is recorded with: the source's current version under a new name. */
export function skillDuplicateInput(source: SkillEntry, title: string) {
	const { "SKILL.md": _skillDoc, ...files } = source.files ?? {};
	return {
		title,
		description: source.description ?? undefined,
		summary: source.summary ?? undefined,
		content: source.content,
		files,
		inputSchema: source.inputSchema ?? undefined,
		tediId: source.tediId ?? undefined,
		folderPath: source.folderPath ?? undefined,
		tags: source.tags ?? undefined,
		visibility: source.visibility,
		sourceSkillId: source.id,
		sourceRevision: source.revision,
	};
}

type ValidationIssue = { code: string; message: string };

/**
 * Asks for a name, then records a draft copy of a skill with its current
 * instructions, files and inputs, and opens the copy.
 */
export function SkillDuplicateDialog({
	skillId,
	sourceTitle,
	onClose,
}: {
	skillId: string;
	sourceTitle: string;
	onClose: () => void;
}) {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const [name, setName] = useState(`${sourceTitle} copy`);
	const [issues, setIssues] = useState<ValidationIssue[]>([]);
	// The list shows shortened instructions, so copy from the full skill.
	const detail = useQuery(skillDetailQueryOptions(skillId));
	const catalog = useQuery(
		skillCatalogQueryOptions({
			limit: 500,
			offset: 0,
			excludeArchived: true,
			excludeImprovements: true,
		}),
	);
	const title = name.trim();
	const slug = skillSlug(title);
	const taken = (catalog.data?.entries ?? []).find(
		(entry) =>
			entry.title.trim().toLowerCase() === title.toLowerCase() ||
			(slug !== "" && entry.slug === slug),
	);

	const duplicate = useMutation({
		mutationFn: async (source: SkillEntry) => {
			const input = skillDuplicateInput(source, title);
			// Folder and lineage are not part of what validation checks.
			const {
				folderPath: _folderPath,
				sourceSkillId: _sourceSkillId,
				sourceRevision: _sourceRevision,
				...checkable
			} = input;
			const checked = await osApi.skills.validate(checkable);
			if (checked.errors.length > 0) {
				setIssues(checked.errors);
				return null;
			}
			return osApi.skills.record({
				...input,
				lifecycleState: "draft",
				validate: "error",
			});
		},
		onSuccess: async (result) => {
			if (!result) return;
			await queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() });
			onClose();
			void navigate({
				to: "/skills/$skillId",
				params: { skillId: result.entry.id },
			});
		},
	});
	const source = detail.data?.entry;
	const busy = duplicate.isPending;
	const loadError = detail.isError
		? "The skill could not be read, so it cannot be copied."
		: null;

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Duplicate {sourceTitle}</DialogTitle>
					<DialogDescription>
						Makes a separate draft skill with the same instructions, files and
						inputs. The original does not change.
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (!source || !title || taken) return;
						setIssues([]);
						duplicate.reset();
						duplicate.mutate(source);
					}}
				>
					<div className="grid gap-1.5">
						<Label htmlFor="skill-duplicate-name">Name of the copy</Label>
						<Input
							id="skill-duplicate-name"
							value={name}
							disabled={busy}
							onChange={(event) => {
								setName(event.target.value);
								setIssues([]);
								duplicate.reset();
							}}
						/>
						{taken ? (
							<Text role="label" tone="error">
								Another skill is already called {taken.title}. Choose a
								different name.
							</Text>
						) : null}
					</div>
					{loadError || duplicate.isError ? (
						<Alert variant="destructive">
							<AlertTitle>The skill could not be duplicated</AlertTitle>
							<AlertDescription>
								{loadError ??
									errorMessage(
										duplicate.error,
										"The skill could not be duplicated. Try again.",
									)}
							</AlertDescription>
						</Alert>
					) : null}
					{issues.length ? (
						<Alert variant="destructive">
							<AlertTitle>Validation failed</AlertTitle>
							<AlertDescription>
								{issues.map((issue) => issue.message).join(" · ")}
							</AlertDescription>
						</Alert>
					) : null}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							disabled={busy}
							onClick={onClose}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							disabled={!source || !title || Boolean(taken) || busy}
						>
							<Copy size={14} />
							{busy ? "Duplicating…" : "Duplicate"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
