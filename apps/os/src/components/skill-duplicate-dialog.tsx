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
import { useSkillCatalog } from "@/hooks/use-skill-catalog";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { skillDetailQueryOptions } from "@/lib/query-options/skills";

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
	const catalog = useSkillCatalog();
	const title = name.trim();
	const slug = skillSlug(title);
	const taken = catalog.entries.find(
		(entry) =>
			entry.title.trim().toLowerCase() === title.toLowerCase() ||
			(slug !== "" && entry.slug === slug),
	);

	const duplicate = useMutation({
		mutationFn: async (source: SkillEntry) => {
			const input = skillDuplicateInput(source, title);
			// Validation refuses fields it does not check, so name each one here.
			const checked = await osApi.skills.validate({
				title: input.title,
				description: input.description,
				summary: input.summary,
				content: input.content,
				files: input.files,
			});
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
		: catalog.isError
			? "The names of your other skills could not be checked. Close this and try again."
			: null;
	const ready = Boolean(source && title && catalog.complete && !taken);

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
						if (!source || !ready) return;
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
						<Button type="submit" disabled={!ready || busy}>
							<Copy size={14} />
							{busy ? "Duplicating…" : "Duplicate"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
