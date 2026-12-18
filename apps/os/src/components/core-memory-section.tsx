import { useMutation } from "@tanstack/react-query";
import type { TediCoreMemory } from "@tedix/api-contract/schemas/tedi-memory";
import { useState } from "react";
import type { CoreVersion } from "@/components/core-memory-diff";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { authorName, When } from "@/components/memory-revision-details";
import { osApi } from "@/lib/api";
import { formatCount } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";

export function CoreMemorySection({
	tediId,
	memory,
	section,
	changedBy,
	people,
	canEdit,
	onSaved,
}: {
	tediId: string;
	memory: TediCoreMemory;
	section: TediCoreMemory["sections"][number];
	changedBy: CoreVersion | undefined;
	people: ReadonlyMap<string, string>;
	canEdit: boolean;
	onSaved: () => Promise<unknown>;
}) {
	const [draft, setDraft] = useState<string | null>(null);
	const [refusal, setRefusal] = useState<string | null>(null);
	const save = useMutation({
		mutationFn: (text: string) =>
			osApi.tediMemory.editCore({
				tediId,
				section: section.key,
				mode: "replace",
				text,
			}),
		onSuccess: async (result) => {
			if (result.status === "refused") {
				setRefusal(result.reason ?? "The change was refused.");
				return;
			}
			setDraft(null);
			setRefusal(null);
			await onSaved();
		},
		onError: (error) => setRefusal(errorMessage(error)),
	});
	const projected =
		draft === null
			? memory.usedChars
			: memory.usedChars - section.text.length + draft.length;
	const overLimit = projected > memory.limitChars;
	const titleId = `core-memory-${section.key}`;

	return (
		<Surface
			render={<li aria-labelledby={titleId} />}
			className="grid min-w-0 gap-1.5 overflow-hidden border-kumo-hairline px-3 py-2.5"
		>
			<span className="flex flex-wrap items-center justify-between gap-2">
				<Text as="h3" id={titleId} role="body" tone="strong" weight="medium">
					{section.title}
				</Text>
				{canEdit && draft === null && (
					<Button
						variant="ghost"
						size="sm"
						onClick={() => {
							setDraft(section.text);
							setRefusal(null);
						}}
					>
						Edit
					</Button>
				)}
			</span>
			{draft === null ? (
				section.text ? (
					<Text
						as="p"
						role="body"
						className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]"
					>
						{section.text}
					</Text>
				) : (
					<Text as="p" role="body" tone="secondary" className="m-0">
						Nothing here yet.
					</Text>
				)
			) : (
				<div className="grid gap-2">
					<Textarea
						aria-label={section.title}
						value={draft}
						rows={4}
						onChange={(event) => setDraft(event.target.value)}
					/>
					<Text
						as="p"
						role="label"
						tone={overLimit ? "error" : "secondary"}
						className="m-0"
					>
						{overLimit
							? `Core memory holds at most ${formatCount(memory.limitChars)} characters across all sections, and this would make it ${formatCount(projected)}. Shorten this or another section, or move detail into a note.`
							: `${formatCount(projected)} of ${formatCount(memory.limitChars)} characters across all sections`}
					</Text>
					<span className="flex flex-wrap gap-2">
						<Button
							size="sm"
							disabled={overLimit || save.isPending}
							onClick={() => save.mutate(draft)}
						>
							{save.isPending ? "Saving…" : "Save"}
						</Button>
						<Button
							variant="ghost"
							size="sm"
							disabled={save.isPending}
							onClick={() => {
								setDraft(null);
								setRefusal(null);
							}}
						>
							Cancel
						</Button>
					</span>
				</div>
			)}
			{refusal && (
				<Alert variant="warning">
					<AlertDescription>Not saved: {refusal}</AlertDescription>
				</Alert>
			)}
			{changedBy ? (
				<Text as="p" role="label" tone="secondary" className="m-0">
					Changed by {authorName(changedBy.changedBy, people)}{" "}
					<When iso={changedBy.createdAt} />
				</Text>
			) : null}
		</Surface>
	);
}
