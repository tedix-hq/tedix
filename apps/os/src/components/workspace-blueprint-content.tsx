import { useMutation, useQuery } from "@tanstack/react-query";
import type { OsBlueprintStarterContent } from "@tedix/api-contract/schemas/os-blueprint-starter-content";
import type { OsDocumentBlock } from "@tedix/api-contract/schemas/os-output-document";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Checkbox } from "@/components/kumo/checkbox";
import { Input } from "@/components/kumo/input";
import { Textarea } from "@/components/kumo/textarea";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { workItemListQueryOptions } from "@/lib/query-options/work";

export type StarterTaskDraft = {
	title: string;
	day: string;
	link: string;
	ask: string;
};

export type StarterSelection = {
	documents: Record<string, OsBlueprintStarterContent["documents"][number]>;
	tasks: Record<string, StarterTaskDraft>;
};

/** What the template saves: only the fields the person filled in. */
export function starterTaskInput({ title, day, link, ask }: StarterTaskDraft) {
	return {
		title,
		...(day.trim() && { day: Number(day) }),
		...(link.trim() && { link: link.trim() }),
		...(ask.trim() && { ask: ask.trim() }),
	};
}

function blockText(block: OsDocumentBlock): string {
	switch (block.type) {
		case "checklist":
			return block.items.map(({ text }) => `- [ ] ${text}`).join("\n");
		case "heading":
			return `${"#".repeat(block.level)} ${block.text}`;
		case "list":
			return block.items.join("\n");
		case "table":
			return [block.headers, ...block.rows]
				.map((row) => row.join(" | "))
				.join("\n");
		case "toggle":
			return `${block.summary}\n${block.text}`;
		case "workspaceFile":
		case "divider":
		case "tableOfContents":
			return "";
		default:
			return block.text;
	}
}

function StarterTaskFields({
	draft,
	onChange,
}: {
	draft: StarterTaskDraft;
	onChange: (draft: StarterTaskDraft) => void;
}) {
	const field = (
		key: keyof StarterTaskDraft,
		label: string,
		props: Record<string, string | number>,
	) => (
		<label className="grid min-w-0 gap-1">
			{label}
			<Input
				aria-label={label}
				value={draft[key]}
				onChange={(event) => onChange({ ...draft, [key]: event.target.value })}
				{...props}
			/>
		</label>
	);
	return (
		<div className="grid min-w-0 gap-2 pl-5">
			{field("title", "Starter task title", { maxLength: 200 })}
			{field("day", "Due on day (1 is the first day)", {
				type: "number",
				min: 1,
				max: 365,
			})}
			{field("link", "Handbook section link", {
				maxLength: 2000,
				placeholder: "https://… or /outputs/…",
			})}
			{field("ask", "Person to ask", {
				maxLength: 120,
				placeholder: "The buddy, if empty",
			})}
		</div>
	);
}

export function WorkspaceBlueprintContent({
	workspaceId,
	selection,
	onChange,
}: {
	workspaceId: string;
	selection: StarterSelection;
	onChange: (selection: StarterSelection) => void;
}) {
	const documents = useQuery(
		osQuery.osWorkspaces.outputs.list.queryOptions({
			input: { workspaceId, kind: "document", status: "active", limit: 200 },
		}),
	);
	const tasks = useQuery(workItemListQueryOptions({ workspaceId, limit: 100 }));
	const loadDocument = useMutation({
		mutationFn: async (outputId: string) => {
			const { output, currentRevision } = await osApi.osWorkspaces.outputs.get({
				outputId,
				workspaceId,
			});
			const { content, accessEnvelope } = currentRevision;
			if (
				output.status !== "active" ||
				content.kind !== "document" ||
				content.file ||
				!accessEnvelope ||
				accessEnvelope.sources.length
			)
				throw new Error(
					"This document has restricted or unknown source access. Use a document you wrote in this workspace.",
				);
			return {
				title: output.title,
				text: content.blocks.map(blockText).filter(Boolean).join("\n"),
			};
		},
	});
	const busy = loadDocument.isPending;
	return (
		<section className="grid min-w-0 gap-3" aria-label="Choose starter content">
			<p className="text-sm">
				Choose documents and tasks to reuse. Edit the preview to remove names,
				dates, and private details from the text before saving. Checklists start
				unchecked. Task assignments, dates, comments, and access aren’t copied.
				For each task you can set the day it’s due, a handbook section and who
				to ask.
			</p>
			{(documents.isPending || tasks.isPending) && (
				<p role="status">Loading documents and tasks…</p>
			)}
			{(documents.isError || tasks.isError || loadDocument.isError) && (
				<Alert variant="destructive">
					<AlertDescription>
						{errorMessage(
							loadDocument.error ?? documents.error ?? tasks.error,
							"Could not load starter content.",
						)}
					</AlertDescription>
				</Alert>
			)}
			{(documents.data?.truncated || tasks.data?.pagination.hasMore) && (
				<p className="text-sm">
					Only the first page of documents and tasks is shown.
				</p>
			)}
			<fieldset disabled={busy} className="grid min-w-0 gap-2">
				<legend>Documents</legend>
				{documents.data?.items.map(({ id, title }) => {
					const document = selection.documents[id];
					return (
						<div key={id} className="grid min-w-0 gap-2">
							<Checkbox
								label={title}
								checked={Boolean(document)}
								onCheckedChange={() => {
									if (!document) {
										loadDocument.mutate(id, {
											onSuccess: (document) =>
												onChange({
													...selection,
													documents: { ...selection.documents, [id]: document },
												}),
										});
										return;
									}
									const { [id]: _removed, ...remaining } = selection.documents;
									onChange({ ...selection, documents: remaining });
								}}
								disabled={
									!document && Object.keys(selection.documents).length >= 10
								}
							/>
							{document && (
								<div className="grid min-w-0 gap-2 pl-5">
									<label className="grid gap-1">
										Starter document title
										<Input
											aria-label="Starter document title"
											value={document.title}
											maxLength={200}
											onChange={(event) =>
												onChange({
													...selection,
													documents: {
														...selection.documents,
														[id]: { ...document, title: event.target.value },
													},
												})
											}
										/>
									</label>
									<label className="grid gap-1">
										Starter document preview
										<Textarea
											aria-label="Starter document preview"
											value={document.text}
											maxLength={20_000}
											rows={5}
											onChange={(event) =>
												onChange({
													...selection,
													documents: {
														...selection.documents,
														[id]: { ...document, text: event.target.value },
													},
												})
											}
										/>
									</label>
								</div>
							)}
						</div>
					);
				})}
				{documents.isSuccess && !documents.data.items.length && (
					<p>No documents in this workspace.</p>
				)}
			</fieldset>
			<fieldset disabled={busy} className="grid min-w-0 gap-2">
				<legend>Tasks</legend>
				{tasks.data?.data.map(({ id, title }) => {
					const checked = id in selection.tasks;
					return (
						<div key={id} className="grid min-w-0 gap-2">
							<Checkbox
								label={title}
								checked={checked}
								onCheckedChange={() => {
									const { [id]: _removed, ...remaining } = selection.tasks;
									onChange({
										...selection,
										tasks: checked
											? remaining
											: {
													...remaining,
													[id]: { title, day: "1", link: "", ask: "" },
												},
									});
								}}
								disabled={!checked && Object.keys(selection.tasks).length >= 25}
							/>
							{checked && (
								<StarterTaskFields
									draft={selection.tasks[id]!}
									onChange={(draft) =>
										onChange({
											...selection,
											tasks: { ...selection.tasks, [id]: draft },
										})
									}
								/>
							)}
						</div>
					);
				})}
				{tasks.isSuccess && !tasks.data.data.length && (
					<p>No tasks in this workspace.</p>
				)}
			</fieldset>
			{busy && <p role="status">Loading document preview…</p>}
		</section>
	);
}
