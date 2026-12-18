import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import {
	TEDI_MEMORY_NOTE_DESCRIPTION_LIMIT,
	TEDI_MEMORY_NOTE_LIMIT,
	type TediCoreMemory,
	TediMemoryNoteNameSchema,
} from "@tedix/api-contract/schemas/tedi-memory";
import { useMemo, useState } from "react";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Input } from "@/components/kumo/input";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { formatCount } from "@/lib/format";
import { errorMessage, isAuthorizationError } from "@/lib/orpc-error";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import { memberDirectoryQueryOptions } from "@/lib/query-options/admin";
import { osQuery } from "@/lib/os-query-options";
import {
	tediCoreMemoryQueryOptions,
	tediCoreMemoryRevisionsQueryOptions,
	tediCoreMemoryVersionsQueryOptions,
	tediMemoryNoteQueryOptions,
	tediMemoryNoteRevisionsQueryOptions,
} from "@/lib/query-options/memory";
import { useCanManageTedis } from "@/lib/tedi-permissions";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { absoluteTime, relativeTime } from "@/lib/time";

/** How many earlier versions the history shows; the server keeps up to 100. */
export const CORE_MEMORY_VERSIONS_SHOWN = 20;

type CoreVersion = Awaited<
	ReturnType<typeof osApi.tediMemory.listCoreVersions>
>["versions"][number];
type Revision = Awaited<
	ReturnType<typeof osApi.tediMemory.listRevisions>
>["revisions"][number];
type Author = CoreVersion["changedBy"];
type SectionKey = TediCoreMemory["sections"][number]["key"];

/**
 * The newest version that changed each section, from versions listed newest
 * first. A section untouched within the listed versions has no entry unless
 * the list reaches back to the very first version.
 */
export function sectionChanges(
	versions: readonly CoreVersion[],
): Partial<Record<SectionKey, CoreVersion>> {
	const changes: Partial<Record<SectionKey, CoreVersion>> = {};
	versions.forEach((version, index) => {
		const older = versions[index + 1];
		if (!older && version.version !== 1) return;
		for (const section of version.sections) {
			if (changes[section.key]) continue;
			const before =
				older?.sections.find((s) => s.key === section.key)?.text ?? "";
			if (before !== section.text) changes[section.key] = version;
		}
	});
	return changes;
}

export function usePersonNames(enabled: boolean): ReadonlyMap<string, string> {
	const context = useOsOperationalContext();
	const organizationId = context.data?.organization?.id;
	const members = useInfiniteQuery({
		...memberDirectoryQueryOptions(organizationId ?? ""),
		enabled: enabled && Boolean(organizationId),
		retry: false,
	});
	useLoadRemainingPages({
		...members,
		hasNextPage: enabled && Boolean(organizationId) && members.hasNextPage,
	});
	return useMemo(() => {
		const names = new Map<string, string>();
		for (const page of members.data?.pages ?? []) {
			for (const member of page.data) {
				const name = member.name || member.email;
				names.set(member.descopeUserId, name);
				if (member.userId) names.set(member.userId, name);
			}
		}
		return names;
	}, [members.data]);
}

function authorName(author: Author, people: ReadonlyMap<string, string>) {
	if (author.type === "tedi") return "This tedi";
	if (author.type === "reflection")
		return "This tedi, looking back on finished work";
	return people.get(author.id) ?? "A teammate";
}

export function When({ iso }: { iso: string }) {
	return (
		<time dateTime={iso} title={absoluteTime(iso)}>
			{relativeTime(iso)}
		</time>
	);
}

export function ReviewBadge({
	review,
}: {
	review: Revision["review"] | undefined;
}) {
	if (review === "approved") return <Badge variant="success">Approved</Badge>;
	if (review === "rejected") return <Badge variant="error">Rejected</Badge>;
	if (review === "pending") return <Badge variant="info">To review</Badge>;
	return null;
}

/**
 * A tedi's core memory: the short sections it reads on every turn and the
 * its notes. A person who may update tedis can change them and use their
 * history. Everyone else who may read the tedi sees its memory read-only.
 */
export function CoreMemory({ tediId }: { tediId: string }) {
	const canEdit = useCanManageTedis();
	const queryClient = useQueryClient();
	const core = useQuery(tediCoreMemoryQueryOptions(tediId));
	const versions = useQuery({
		...tediCoreMemoryVersionsQueryOptions(tediId, CORE_MEMORY_VERSIONS_SHOWN),
		enabled: canEdit,
	});
	const revisions = useQuery({
		...tediCoreMemoryRevisionsQueryOptions(tediId),
		enabled: canEdit,
	});
	const people = usePersonNames(canEdit);
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: osQuery.tediMemory.key() });

	const listed = useMemo(() => versions.data?.versions ?? [], [versions.data]);
	const changes = useMemo(() => sectionChanges(listed), [listed]);
	const reviews = useMemo(() => {
		const byVersion = new Map<number, Revision>();
		for (const revision of revisions.data?.revisions ?? [])
			byVersion.set(revision.revision, revision);
		return byVersion;
	}, [revisions.data]);
	const waiting = (revisions.data?.revisions ?? []).filter(
		(revision) => revision.review === "pending",
	).length;
	const notes = core.data?.notes ?? [];

	return (
		<>
			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>Core memory</SectionTitle>
						<SectionDescription>
							What this tedi keeps in mind on every task: how the team works,
							the project, lessons and open threads.
						</SectionDescription>
					</SectionHeading>
					{core.data ? (
						<Badge variant="secondary">
							{formatCount(core.data.usedChars)} of{" "}
							{formatCount(core.data.limitChars)} characters
						</Badge>
					) : null}
				</SectionHeader>
				{core.isPending && <ListSkeleton rows={2} />}
				{core.isError && (
					<LoadError
						title={
							isAuthorizationError(core.error)
								? "Core memory is not readable with your access"
								: "Core memory is unavailable"
						}
						error={core.error}
						onRetry={() => {
							void core.refetch();
						}}
						retrying={core.isFetching}
					/>
				)}
				{core.data && !canEdit && (
					<Text as="p" role="label" tone="secondary" className="m-0">
						You can read this memory. Changing it needs the Update tedis
						permission.
					</Text>
				)}
				{core.data && (
					<ul className="m-0 grid list-none gap-1 p-0">
						{core.data.sections.map((section) => (
							<CoreSection
								key={section.key}
								tediId={tediId}
								memory={core.data}
								sectionKey={section.key}
								changedBy={changes[section.key]}
								people={people}
								canEdit={canEdit}
								onSaved={refresh}
							/>
						))}
					</ul>
				)}
				{core.data && (canEdit || notes.length > 0) && (
					<div className="grid gap-1">
						<Text as="h3" role="label" tone="strong" className="m-0">
							Notes
						</Text>
						{canEdit && (
							<AddNote
								key={tediId}
								tediId={tediId}
								notes={notes}
								onSaved={refresh}
							/>
						)}
						{notes.length > 0 && (
							<ul className="m-0 grid list-none gap-1 p-0">
								{notes.map((note) => (
									<NoteRow
										key={note.name}
										tediId={tediId}
										canEdit={canEdit}
										onChanged={refresh}
										{...note}
									/>
								))}
							</ul>
						)}
					</div>
				)}
			</PageSection>

			{canEdit && (
				<PageSection>
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>Memory history</SectionTitle>
							<SectionDescription>
								Each change to core memory, who made it, and whether it was
								approved. Restoring a version saves it as the newest one.
							</SectionDescription>
						</SectionHeading>
						{waiting > 0 ? (
							<Badge variant="info">{formatCount(waiting)} to review</Badge>
						) : null}
					</SectionHeader>
					{versions.isPending && <ListSkeleton rows={2} />}
					{(versions.isError || revisions.isError) && (
						<LoadError
							title="Memory history is unavailable"
							error={versions.error ?? revisions.error}
							onRetry={() => {
								void versions.refetch();
								void revisions.refetch();
							}}
							retrying={versions.isFetching || revisions.isFetching}
						/>
					)}
					{versions.data && listed.length === 0 && (
						<Text as="p" role="body" tone="secondary" className="m-0">
							Core memory has not changed yet.
						</Text>
					)}
					{listed.length > 0 && (
						<ul className="m-0 grid list-none gap-1 p-0">
							{listed.map((version, index) => (
								<VersionRow
									key={version.version}
									tediId={tediId}
									version={version}
									current={index === 0}
									revision={reviews.get(version.version)}
									people={people}
									onChanged={refresh}
								/>
							))}
						</ul>
					)}
				</PageSection>
			)}
		</>
	);
}

function CoreSection({
	tediId,
	memory,
	sectionKey,
	changedBy,
	people,
	canEdit,
	onSaved,
}: {
	tediId: string;
	memory: TediCoreMemory;
	sectionKey: SectionKey;
	changedBy: CoreVersion | undefined;
	people: ReadonlyMap<string, string>;
	canEdit: boolean;
	onSaved: () => Promise<unknown>;
}) {
	const section = memory.sections.find((s) => s.key === sectionKey)!;
	const [draft, setDraft] = useState<string | null>(null);
	const [refusal, setRefusal] = useState<string | null>(null);
	const save = useMutation({
		mutationFn: (text: string) =>
			osApi.tediMemory.editCore({
				tediId,
				section: sectionKey,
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
	const titleId = `core-memory-${sectionKey}`;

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
				<label className="grid gap-1">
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

function VersionRow({
	tediId,
	version,
	current,
	revision,
	people,
	onChanged,
}: {
	tediId: string;
	version: CoreVersion;
	current: boolean;
	revision: Revision | undefined;
	people: ReadonlyMap<string, string>;
	onChanged: () => Promise<unknown>;
}) {
	const [failure, setFailure] = useState<string | null>(null);
	const review = useMutation({
		mutationFn: (decision: "approve" | "reject") =>
			osApi.tediMemory.reviewRevision({
				tediId,
				revisionId: revision!.revisionId,
				decision,
			}),
		onSuccess: () => {
			setFailure(null);
			return onChanged();
		},
		onError: (error) => setFailure(errorMessage(error)),
	});
	const restore = useMutation({
		mutationFn: () =>
			osApi.tediMemory.restoreCoreVersion({
				tediId,
				version: version.version,
			}),
		onSuccess: () => {
			setFailure(null);
			return onChanged();
		},
		onError: (error) => setFailure(errorMessage(error)),
	});
	const busy = review.isPending || restore.isPending;

	return (
		<Surface
			render={<li aria-label={`Version ${version.version}`} />}
			className="grid min-w-0 gap-1.5 overflow-hidden border-kumo-hairline px-3 py-2.5"
		>
			<span className="flex flex-wrap items-center gap-1.5">
				<Text as="span" role="body" tone="strong" weight="medium">
					Version {version.version}
				</Text>
				{current && <Badge variant="secondary">Current</Badge>}
				<ReviewBadge review={revision?.review} />
			</span>
			<Text as="p" role="label" tone="secondary" className="m-0">
				{authorName(version.changedBy, people)} ·{" "}
				<When iso={version.createdAt} />
				{version.change ? ` · ${version.change}` : ""}
			</Text>
			{revision?.reviewedBy && revision.reviewedAt && (
				<Text as="p" role="label" tone="secondary" className="m-0">
					{revision.review === "approved" ? "Approved" : "Rejected"} by{" "}
					{people.get(revision.reviewedBy) ?? "a teammate"}{" "}
					<When iso={revision.reviewedAt} />
				</Text>
			)}
			<Collapsible>
				<CollapsibleDefaultTrigger className="min-h-11">
					Show this version
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<dl className="m-0 grid gap-1.5">
						{version.sections.map((section) => (
							<div key={section.key} className="grid gap-0.5">
								<Text as="dt" role="label" tone="strong">
									{section.title}
								</Text>
								<Text
									as="dd"
									role="body"
									tone={section.text ? undefined : "secondary"}
									className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]"
								>
									{section.text || "Nothing here."}
								</Text>
							</div>
						))}
					</dl>
				</CollapsibleDefaultContent>
			</Collapsible>
			{(revision?.review === "pending" || !current) && (
				<span className="flex flex-wrap gap-2">
					{revision?.review === "pending" && (
						<>
							<Button
								size="sm"
								variant="secondary"
								disabled={busy}
								onClick={() => review.mutate("approve")}
							>
								Approve
							</Button>
							<Button
								size="sm"
								variant="ghost"
								disabled={busy}
								onClick={() => review.mutate("reject")}
							>
								Reject
							</Button>
						</>
					)}
					{!current && (
						<Button
							size="sm"
							variant="outline"
							disabled={busy}
							onClick={() => restore.mutate()}
						>
							{restore.isPending ? "Restoring…" : "Restore this version"}
						</Button>
					)}
				</span>
			)}
			{failure && (
				<Text as="p" role="label" tone="error" className="m-0">
					{failure}
				</Text>
			)}
		</Surface>
	);
}
