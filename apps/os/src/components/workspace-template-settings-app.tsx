import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { WorkspaceTemplateSet } from "@tedix/api-contract/schemas/control-plane";
import { type ReactNode, useId, useState } from "react";
import { ArchiveDefinitionButton } from "@/components/archive-definition-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import {
	Collection,
	PageSection,
	SectionActions,
	SectionHeader,
	SectionTitle,
} from "@/components/kumo/page";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { ListSkeleton } from "@/components/list-skeleton";
import { PolicyDiffList } from "@/components/tedi-policy-history";
import { osApi } from "@/lib/api";
import { errorMessage, orpcErrorCode } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import {
	tediRosterQueryOptions,
	workspaceTemplateSetDiffQueryOptions,
} from "@/lib/query-options/tedis";

const ROSTER_LIMIT = 100;
const BLANK_STARTER = "blank";
const BLANK_TEMPLATES = { files: {} };

function templatesText(templates: unknown): string {
	return JSON.stringify(templates, null, 2);
}

/** Parse the templates editor text; the error explains what to fix. */
export function parseTemplatesText(
	text: string,
):
	| { ok: true; templates: Record<string, unknown> }
	| { ok: false; message: string } {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		return {
			ok: false,
			message: `Templates are not valid JSON: ${error instanceof Error ? error.message : "check the syntax."}`,
		};
	}
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return {
			ok: false,
			message: 'Templates must be a JSON object, such as { "files": {} }.',
		};
	return { ok: true, templates: value as Record<string, unknown> };
}

function slugFromName(name: string): string {
	return name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

function invalidateTemplateSets(
	queryClient: ReturnType<typeof useQueryClient>,
) {
	return Promise.all([
		queryClient.invalidateQueries({
			queryKey: osQuery.controlPlane.listWorkspaceTemplateSets.key(),
		}),
		queryClient.invalidateQueries({
			queryKey: osQuery.controlPlane.listWorkspaceTemplateSetRevisions.key(),
		}),
	]);
}

function FieldError({ id, children }: { id: string; children: ReactNode }) {
	return (
		<p id={id} role="alert" className="type-tedix-caption text-kumo-danger">
			{children}
		</p>
	);
}

function TemplatesField({
	id,
	value,
	error,
	disabled,
	onChange,
}: {
	id: string;
	value: string;
	error: string | null;
	disabled: boolean;
	onChange: (value: string) => void;
}) {
	return (
		<div className="grid gap-2">
			<Label htmlFor={id}>Templates JSON</Label>
			<Textarea
				id={id}
				value={value}
				rows={10}
				spellCheck={false}
				className="font-mono"
				aria-invalid={error !== null}
				aria-describedby={error ? `${id}-error` : undefined}
				disabled={disabled}
				onChange={(event) => onChange(event.target.value)}
			/>
			{error && <FieldError id={`${id}-error`}>{error}</FieldError>}
		</div>
	);
}

export function WorkspaceTemplateSettingsApp({
	organizationId,
}: {
	organizationId: string;
}) {
	const sets = useQuery(
		osQuery.controlPlane.listWorkspaceTemplateSets.queryOptions({
			input: { includeSystem: true },
		}),
	);
	const [open, setOpen] = useState<{
		family: string;
		revisionId: string;
	} | null>(null);
	const [creating, setCreating] = useState(false);
	const [publishing, setPublishing] = useState<string | null>(null);

	return (
		<PageSection>
			<SectionHeader>
				<SectionTitle>Workspace template sets</SectionTitle>
				{!creating && sets.isSuccess && (
					<SectionActions>
						<Button size="sm" onClick={() => setCreating(true)}>
							New set
						</Button>
					</SectionActions>
				)}
			</SectionHeader>
			{creating && sets.isSuccess && (
				<NewTemplateSetForm
					starters={sets.data.data}
					onDone={() => setCreating(false)}
				/>
			)}
			{sets.isPending ? (
				<ListSkeleton />
			) : sets.isError ? (
				<LoadError
					title="Workspace template sets could not be loaded"
					error={sets.error}
					onRetry={() => void sets.refetch()}
					retrying={sets.isFetching}
				/>
			) : sets.data.data.length === 0 ? (
				<Text tone="secondary">There are no workspace template sets.</Text>
			) : (
				<Collection aria-label="Workspace template sets">
					{sets.data.data.map((set) => {
						const family = `${set.scope}:${set.slug}`;
						const expanded = open?.family === family;
						const editable =
							set.scope === "organization" &&
							set.organizationId === organizationId;
						return (
							<li className="grid min-w-0 gap-3 px-4 py-3" key={family}>
								<div className="flex items-start justify-between gap-3">
									<div className="min-w-0">
										<Text weight="medium">{set.name}</Text>
										<Text tone="secondary" role="label">
											{set.scope === "system" ? "System" : "Organization"} ·
											Version {set.version}
										</Text>
										{set.description && <Text>{set.description}</Text>}
									</div>
									<div className="flex shrink-0 gap-2">
										{editable && publishing !== family && (
											<Button
												size="sm"
												variant="outline"
												aria-label={`Publish revision of ${set.name}`}
												onClick={() => setPublishing(family)}
											>
												Publish revision
											</Button>
										)}
										<Button
											size="sm"
											variant="outline"
											aria-expanded={expanded}
											onClick={() =>
												setOpen(
													expanded ? null : { family, revisionId: set.id },
												)
											}
										>
											{expanded ? "Hide revisions" : "Revisions"}
										</Button>
										{editable && set.status === "active" && (
											<ArchiveDefinitionButton
												noun="workspace template set"
												name={set.name}
												archive={(acknowledgeDependents) =>
													osApi.controlPlane.deleteWorkspaceTemplateSet({
														id: set.id,
														acknowledgeDependents,
													})
												}
											/>
										)}
									</div>
								</div>
								{editable && publishing === family && (
									<PublishRevisionEditor
										head={set}
										onDone={() => setPublishing(null)}
									/>
								)}
								{expanded && (
									<TemplateSetRevisions
										revisionId={open.revisionId}
										canRestore={editable}
									/>
								)}
							</li>
						);
					})}
				</Collection>
			)}
		</PageSection>
	);
}

function NewTemplateSetForm({
	starters,
	onDone,
}: {
	starters: WorkspaceTemplateSet[];
	onDone: () => void;
}) {
	const id = useId();
	const queryClient = useQueryClient();
	const [name, setName] = useState("");
	const [slug, setSlug] = useState<string | null>(null);
	const [description, setDescription] = useState("");
	const [starter, setStarter] = useState(BLANK_STARTER);
	const [text, setText] = useState(templatesText(BLANK_TEMPLATES));
	const [submitted, setSubmitted] = useState(false);
	const create = useMutation(
		osQuery.controlPlane.createWorkspaceTemplateSet.mutationOptions({
			onSuccess: onDone,
			onSettled: () => invalidateTemplateSets(queryClient),
		}),
	);
	const effectiveSlug = slug ?? slugFromName(name);
	const parsed = parseTemplatesText(text);
	const nameError = name.trim() ? null : "Enter a name.";
	const slugError = !effectiveSlug
		? "Enter a slug."
		: starters.some(
					(set) =>
						set.scope === "organization" &&
						set.slug === effectiveSlug.toLowerCase(),
			  )
			? `A set with the slug “${effectiveSlug}” already exists.`
			: null;
	const starterItems = [
		{ value: BLANK_STARTER, label: "Blank" },
		...starters.map((set) => ({
			value: set.id,
			label: `${set.name} (${set.scope === "system" ? "System" : "Organization"}, version ${set.version})`,
		})),
	];

	return (
		<form
			aria-label="New workspace template set"
			className="grid gap-4 py-3"
			onSubmit={(event) => {
				event.preventDefault();
				setSubmitted(true);
				if (nameError || slugError || !parsed.ok) return;
				create.mutate({
					name: name.trim(),
					slug: effectiveSlug,
					...(description.trim() ? { description: description.trim() } : {}),
					scope: "organization",
					templates: parsed.templates,
				});
			}}
		>
			<div className="grid gap-2">
				<Label htmlFor={`${id}-name`}>Name</Label>
				<Input
					id={`${id}-name`}
					value={name}
					aria-invalid={submitted && nameError !== null}
					aria-describedby={
						submitted && nameError ? `${id}-name-error` : undefined
					}
					onChange={(event) => setName(event.target.value)}
				/>
				{submitted && nameError && (
					<FieldError id={`${id}-name-error`}>{nameError}</FieldError>
				)}
			</div>
			<div className="grid gap-2">
				<Label htmlFor={`${id}-slug`}>Slug</Label>
				<Input
					id={`${id}-slug`}
					value={effectiveSlug}
					aria-invalid={submitted && slugError !== null}
					aria-describedby={
						submitted && slugError ? `${id}-slug-error` : undefined
					}
					onChange={(event) => setSlug(event.target.value)}
				/>
				{submitted && slugError && (
					<FieldError id={`${id}-slug-error`}>{slugError}</FieldError>
				)}
			</div>
			<div className="grid gap-2">
				<Label htmlFor={`${id}-description`}>Description</Label>
				<Input
					id={`${id}-description`}
					value={description}
					onChange={(event) => setDescription(event.target.value)}
				/>
			</div>
			<KumoSelect
				label="Start from"
				value={starter}
				onValueChange={(value) => {
					if (!value) return;
					setStarter(value);
					const source = starters.find((set) => set.id === value);
					setText(templatesText(source ? source.templates : BLANK_TEMPLATES));
				}}
				items={starterItems}
			>
				{starterItems.map(({ value, label }) => (
					<KumoSelect.Option key={value} value={value}>
						{label}
					</KumoSelect.Option>
				))}
			</KumoSelect>
			<TemplatesField
				id={`${id}-templates`}
				value={text}
				error={parsed.ok ? null : parsed.message}
				disabled={create.isPending}
				onChange={setText}
			/>
			{create.isError && (
				<Alert variant="destructive">
					<AlertTitle>The set could not be created</AlertTitle>
					<AlertDescription className="break-words">
						{errorMessage(create.error)}
					</AlertDescription>
				</Alert>
			)}
			<div className="flex gap-2">
				<Button type="submit" loading={create.isPending}>
					Create set
				</Button>
				<Button
					variant="secondary"
					disabled={create.isPending}
					onClick={onDone}
				>
					Cancel
				</Button>
			</div>
		</form>
	);
}

function PublishRevisionEditor({
	head,
	onDone,
}: {
	head: WorkspaceTemplateSet;
	onDone: () => void;
}) {
	const id = useId();
	const queryClient = useQueryClient();
	// The version the edit started from; publishing is a compare-and-swap on it.
	const [base] = useState(head);
	const [text, setText] = useState(() => templatesText(head.templates));
	const [summary, setSummary] = useState("");
	const [submitted, setSubmitted] = useState(false);
	const publish = useMutation(
		osQuery.controlPlane.publishWorkspaceTemplateSetRevision.mutationOptions({
			onSuccess: onDone,
			onSettled: () => invalidateTemplateSets(queryClient),
		}),
	);
	const parsed = parseTemplatesText(text);
	const summaryError = summary.trim()
		? summary.trim().length > 500
			? "Keep the summary under 500 characters."
			: null
		: "Describe what changed.";
	const stale = head.version !== base.version;
	const conflict =
		stale || (publish.isError && orpcErrorCode(publish.error) === "CONFLICT");

	return (
		<form
			aria-label={`Publish revision of ${base.name}`}
			className="grid gap-4"
			onSubmit={(event) => {
				event.preventDefault();
				setSubmitted(true);
				if (summaryError || !parsed.ok || conflict) return;
				publish.mutate({
					id: base.id,
					expectedVersion: base.version,
					changeSummary: summary.trim(),
					templates: parsed.templates,
				});
			}}
		>
			<TemplatesField
				id={`${id}-templates`}
				value={text}
				error={parsed.ok ? null : parsed.message}
				disabled={publish.isPending}
				onChange={setText}
			/>
			<div className="grid gap-2">
				<Label htmlFor={`${id}-summary`}>Change summary</Label>
				<Input
					id={`${id}-summary`}
					value={summary}
					aria-invalid={submitted && summaryError !== null}
					aria-describedby={
						submitted && summaryError ? `${id}-summary-error` : undefined
					}
					onChange={(event) => setSummary(event.target.value)}
				/>
				{submitted && summaryError && (
					<FieldError id={`${id}-summary-error`}>{summaryError}</FieldError>
				)}
			</div>
			{conflict ? (
				<Alert variant="destructive">
					<AlertTitle>Someone published a newer version</AlertTitle>
					<AlertDescription className="break-words">
						{stale
							? `This edit started from version ${base.version}; version ${head.version} is now the latest.`
							: `Version ${base.version} is no longer the latest.`}{" "}
						Copy your changes, then reopen the editor to start from the latest
						version.
					</AlertDescription>
				</Alert>
			) : (
				publish.isError && (
					<Alert variant="destructive">
						<AlertTitle>The revision could not be published</AlertTitle>
						<AlertDescription className="break-words">
							{errorMessage(publish.error)}
						</AlertDescription>
					</Alert>
				)
			)}
			<div className="flex gap-2">
				<Button type="submit" loading={publish.isPending} disabled={conflict}>
					Publish version {base.version + 1}
				</Button>
				<Button
					variant="secondary"
					disabled={publish.isPending}
					onClick={onDone}
				>
					{conflict ? "Close" : "Cancel"}
				</Button>
			</div>
		</form>
	);
}

function TemplateSetDiff({
	from,
	to,
}: {
	from: WorkspaceTemplateSet;
	to: WorkspaceTemplateSet;
}) {
	const diff = useQuery(workspaceTemplateSetDiffQueryOptions(from.id, to.id));
	const label = `Changes from version ${from.version} to version ${to.version}`;
	const refused = orpcErrorCode(diff.error) === "BAD_REQUEST";
	return (
		<section aria-label={label} className="grid min-w-0 gap-1.5">
			<Text as="span" role="label" tone="secondary">
				{label}
			</Text>
			{diff.isPending ? (
				<div role="status" aria-label="Loading changes">
					<ListSkeleton rows={1} />
				</div>
			) : diff.isError ? (
				<LoadError
					title="The changes could not be loaded"
					help={refused ? errorMessage(diff.error) : undefined}
					error={refused ? undefined : diff.error}
					onRetry={refused ? undefined : () => void diff.refetch()}
					retrying={diff.isFetching}
				/>
			) : (
				<PolicyDiffList
					changes={diff.data.changes}
					label="Template changes"
					emptyLabel="These versions have the same templates."
				/>
			)}
		</section>
	);
}

function TemplateSetRevisions({
	revisionId,
	canRestore,
}: {
	revisionId: string;
	canRestore: boolean;
}) {
	const queryClient = useQueryClient();
	const [offset, setOffset] = useState(0);
	const [tediId, setTediId] = useState<string | null>(null);
	const [comparedId, setComparedId] = useState<string | null>(null);
	const [confirmation, setConfirmation] = useState<{
		tediId: string;
		tediName: string;
		current: WorkspaceTemplateSet;
		target: WorkspaceTemplateSet;
	} | null>(null);
	const revisions = useQuery(
		osQuery.controlPlane.listWorkspaceTemplateSetRevisions.queryOptions({
			input: { id: revisionId },
		}),
	);
	const list = revisions.data?.data ?? [];
	const head = list[0];
	const canChooseTedi = canRestore && list.length > 1;
	const roster = useQuery({
		...tediRosterQueryOptions(ROSTER_LIMIT, { offset }),
		enabled: canChooseTedi,
	});
	const eligible = (
		canChooseTedi && roster.isSuccess ? roster.data.data : []
	).flatMap((tedi) => {
		return head && tedi.workspaceTemplateSetId === head.id
			? [{ id: tedi.id, name: tedi.displayName ?? tedi.name, current: head }]
			: [];
	});
	const selected =
		eligible.find((tedi) => tedi.id === tediId) ??
		(eligible.length === 1 ? eligible[0] : undefined);

	const restore = useMutation(
		osQuery.controlPlane.rollbackWorkspaceTemplateSetRevision.mutationOptions({
			onSuccess: () => setConfirmation(null),
			onSettled: () =>
				Promise.all([
					invalidateTemplateSets(queryClient),
					queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
				]),
		}),
	);

	if (revisions.isPending) return <ListSkeleton rows={2} />;
	if (revisions.isError)
		return (
			<LoadError
				title="Revisions could not be loaded"
				error={revisions.error}
				onRetry={() => void revisions.refetch()}
				retrying={revisions.isFetching}
			/>
		);

	return (
		<>
			{canChooseTedi && (
				<div className="grid gap-2">
					{roster.isPending ? (
						<ListSkeleton rows={1} />
					) : roster.isError ? (
						<LoadError
							title="Tedis could not be loaded"
							error={roster.error}
							onRetry={() => void roster.refetch()}
							retrying={roster.isFetching}
						/>
					) : eligible.length > 0 ? (
						<KumoSelect
							label="Tedi to restore for"
							placeholder="Choose a tedi"
							value={selected?.id ?? null}
							onValueChange={setTediId}
							items={eligible.map(({ id, name }) => ({
								value: id,
								label: name,
							}))}
						>
							{eligible.map(({ id, name }) => (
								<KumoSelect.Option key={id} value={id}>
									{name}
								</KumoSelect.Option>
							))}
						</KumoSelect>
					) : (
						<Text tone="secondary">
							{offset || roster.data.pagination?.hasMore
								? "No tedis on this page use the latest revision."
								: "Restoring requires a tedi that uses the latest revision."}
						</Text>
					)}
					{(offset > 0 || roster.data?.pagination?.hasMore) && (
						<div className="flex gap-2">
							<Button
								size="sm"
								variant="ghost"
								disabled={offset === 0}
								onClick={() => setOffset(offset - ROSTER_LIMIT)}
							>
								Previous tedis
							</Button>
							<Button
								size="sm"
								variant="ghost"
								disabled={!roster.data?.pagination?.hasMore}
								onClick={() => setOffset(offset + ROSTER_LIMIT)}
							>
								More tedis
							</Button>
						</div>
					)}
				</div>
			)}
			<Collection aria-label="Revisions">
				{list.map((revision) => (
					<li className="grid min-w-0 gap-2 px-3 py-2" key={revision.id}>
						<div className="flex flex-wrap items-start justify-between gap-3">
							<div className="min-w-0">
								<Text weight="medium">Version {revision.version}</Text>
								{revision.changeSummary && (
									<Text role="label" tone="secondary">
										{revision.changeSummary}
									</Text>
								)}
							</div>
							{head && revision.id !== head.id && (
								<div className="flex gap-2">
									<Button
										size="sm"
										variant="outline"
										aria-label={`Compare version ${revision.version} with the latest`}
										aria-expanded={comparedId === revision.id}
										onClick={() =>
											setComparedId((id) =>
												id === revision.id ? null : revision.id,
											)
										}
									>
										Compare
									</Button>
									{selected && revision.version < selected.current.version && (
										<Button
											size="sm"
											variant="outline"
											aria-label={`Restore version ${revision.version}`}
											onClick={() => {
												restore.reset();
												setConfirmation({
													tediId: selected.id,
													tediName: selected.name,
													current: selected.current,
													target: revision,
												});
											}}
										>
											Restore
										</Button>
									)}
								</div>
							)}
						</div>
						{head && revision.id !== head.id && comparedId === revision.id && (
							<TemplateSetDiff from={revision} to={head} />
						)}
					</li>
				))}
			</Collection>
			{restore.isSuccess && (
				<p role="status">Restored as version {restore.data.version}.</p>
			)}
			<ConfirmDialog
				open={confirmation !== null}
				onOpenChange={(next) => {
					if (!next) setConfirmation(null);
				}}
				title={`Restore version ${confirmation?.target.version ?? ""}?`}
				description={
					confirmation &&
					`This publishes version ${confirmation.target.version} as a new revision and moves ${confirmation.tediName} from version ${confirmation.current.version} to it.`
				}
				confirmLabel="Restore"
				pendingLabel="Restoring…"
				retryLabel="Try again"
				isPending={restore.isPending}
				error={restore.error}
				confirmDisabled={
					roster.isFetching ||
					confirmation?.current.id !== selected?.current.id ||
					confirmation?.tediId !== selected?.id
				}
				onConfirm={() => {
					if (!confirmation) return;
					restore.mutate({
						id: confirmation.current.id,
						targetRevisionId: confirmation.target.id,
						tediId: confirmation.tediId,
						expectedVersion: confirmation.current.version,
					});
				}}
			/>
		</>
	);
}
