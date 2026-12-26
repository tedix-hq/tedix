import { useMutation, useQuery } from "@tanstack/react-query";
import {
	TEDI_MEMORY_NOTE_DESCRIPTION_LIMIT,
	TEDI_MEMORY_NOTE_LIMIT,
	type TediCoreMemory,
	TediMemoryNoteNameSchema,
} from "@tedix/api-contract/schemas/tedi-memory";
import { useState } from "react";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Input } from "@/components/kumo/input";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { ListSkeleton } from "@/components/list-skeleton";
import { When } from "@/components/memory-revision-details";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import {
	tediMemoryNoteQueryOptions,
	tediMemoryNoteRevisionsQueryOptions,
} from "@/lib/query-options/memory";

export function CoreMemoryNotes({
	tediId,
	notes = [],
	canEdit,
	onChanged,
}: {
	tediId: string;
	notes: TediCoreMemory["notes"];
	canEdit: boolean;
	onChanged: () => Promise<unknown>;
}) {
	if (!canEdit && notes.length === 0) return null;

	return (
		<div className="mt-3 grid gap-2">
			<Text as="h3" role="body" tone="strong" weight="medium" className="m-0">
				Notes
			</Text>
			{canEdit && (
				<AddNote
					key={tediId}
					tediId={tediId}
					notes={notes}
					onSaved={onChanged}
				/>
			)}
			{notes.length > 0 && (
				<ul className="m-0 grid list-none gap-2 p-0">
					{notes.map((note) => (
						<NoteRow
							key={note.name}
							tediId={tediId}
							canEdit={canEdit}
							onChanged={onChanged}
							{...note}
						/>
					))}
				</ul>
			)}
		</div>
	);
}

function AddNote({
	tediId,
	notes,
	onSaved,
}: {
	tediId: string;
	notes: NonNullable<TediCoreMemory["notes"]>;
	onSaved: () => Promise<unknown>;
}) {
	const [open, setOpen] = useState(false);
	const [failure, setFailure] = useState<string | null>(null);
	const save = useMutation({
		mutationFn: (input: Parameters<typeof osApi.tediMemory.writeNote>[0]) =>
			osApi.tediMemory.writeNote(input),
		onSuccess: async (result) => {
			if (result.status !== "saved") {
				setFailure(result.reason ?? "The note could not be saved.");
				return;
			}
			await onSaved();
			setOpen(false);
		},
		onError: (error) => setFailure(errorMessage(error)),
	});

	if (!open)
		return (
			<div>
				<Button size="sm" variant="outline" onClick={() => setOpen(true)}>
					Add note
				</Button>
			</div>
		);

	return (
		<form
			className="grid gap-2"
			onSubmit={(event) => {
				event.preventDefault();
				if (save.isPending) return;
				const fields = new FormData(event.currentTarget);
				const name = TediMemoryNoteNameSchema.safeParse(fields.get("name"));
				if (!name.success) {
					setFailure(
						"Use up to 48 lowercase letters, numbers or hyphens, starting with a letter or number.",
					);
					return;
				}
				if (notes.some((note) => note.name === name.data)) {
					setFailure("A note with that name already exists.");
					return;
				}
				const content = String(fields.get("content") ?? "").trim();
				if (!content) {
					setFailure("Enter some note text.");
					return;
				}
				setFailure(null);
				save.mutate({
					tediId,
					name: name.data,
					description: String(fields.get("description") ?? "").trim(),
					content,
				});
			}}
		>
			<fieldset disabled={save.isPending} className="grid min-w-0 gap-2">
				<Input
					label="Note name"
					name="name"
					required
					maxLength={48}
					placeholder="release-notes"
				/>
				<Input
					label="Description (optional)"
					name="description"
					maxLength={TEDI_MEMORY_NOTE_DESCRIPTION_LIMIT}
				/>
				<label className="grid gap-1 type-tedix-body">
					Note text
					<Textarea
						name="content"
						required
						maxLength={TEDI_MEMORY_NOTE_LIMIT}
						rows={4}
					/>
				</label>
				<div className="flex flex-wrap gap-2">
					<Button type="submit" size="sm">
						{save.isPending ? "Saving…" : "Save note"}
					</Button>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						onClick={() => {
							setOpen(false);
							setFailure(null);
						}}
					>
						Cancel
					</Button>
				</div>
			</fieldset>
			{failure && (
				<Alert variant="warning">
					<AlertDescription>{failure}</AlertDescription>
				</Alert>
			)}
		</form>
	);
}

function NoteRow({
	tediId,
	name,
	description,
	canEdit,
	onChanged,
}: {
	tediId: string;
	name: string;
	description: string;
	canEdit: boolean;
	onChanged: () => Promise<unknown>;
}) {
	const [open, setOpen] = useState(false);
	const note = useQuery({
		...tediMemoryNoteQueryOptions(tediId, name),
		enabled: open,
	});
	const history = useQuery({
		...tediMemoryNoteRevisionsQueryOptions(tediId, name),
		enabled: open && canEdit,
	});
	const rollback = useMutation({
		mutationFn: (revisionId: string) =>
			osApi.tediMemory.rollbackRevision({ tediId, name, revisionId }),
		onSuccess: onChanged,
	});
	const earlier = history.data?.revisions.filter(
		(revision) => note.data && revision.revision < note.data.version,
	);
	return (
		<Surface
			render={<li />}
			className="grid min-w-0 gap-1 overflow-hidden border-kumo-hairline px-3 py-2"
		>
			<Collapsible open={open} onOpenChange={setOpen}>
				<CollapsibleDefaultTrigger className="min-h-11">
					{name}
					{description ? ` · ${description}` : ""}
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					{note.isPending && <ListSkeleton rows={1} />}
					{note.isError && (
						<LoadError
							title="This note could not be read."
							error={note.error}
							onRetry={() => void note.refetch()}
							retrying={note.isFetching}
						/>
					)}
					{note.data && (
						<Text
							as="p"
							role="body"
							className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]"
						>
							{note.data.content}
						</Text>
					)}
					{canEdit && history.isError && (
						<LoadError
							title="Note history is unavailable"
							error={history.error}
							onRetry={() => void history.refetch()}
							retrying={history.isFetching}
						/>
					)}
					{canEdit && earlier && earlier.length > 0 && (
						<div className="mt-2 grid gap-1">
							<Text as="h4" role="label" tone="strong" className="m-0">
								Earlier revisions
							</Text>
							<ul className="m-0 grid list-none gap-1 p-0">
								{earlier.map((revision) => (
									<li
										key={revision.revisionId}
										className="flex flex-wrap items-center gap-2"
									>
										<Text as="span" role="label" tone="secondary">
											<When iso={revision.writtenAt} />
										</Text>
										<Button
											variant="outline"
											size="sm"
											disabled={rollback.isPending}
											onClick={() => rollback.mutate(revision.revisionId)}
										>
											Restore revision {revision.revision}
										</Button>
									</li>
								))}
							</ul>
						</div>
					)}
					{canEdit && rollback.isError && (
						<Alert variant="warning">
							<AlertDescription>
								{errorMessage(rollback.error)}
							</AlertDescription>
						</Alert>
					)}
				</CollapsibleDefaultContent>
			</Collapsible>
		</Surface>
	);
}
