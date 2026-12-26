import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { WorkspaceTemplateSet } from "@tedix/api-contract/schemas/control-plane";
import { type ReactNode, useId, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { KumoSelect } from "@/components/kumo/select";
import { Textarea } from "@/components/kumo/textarea";
import { errorMessage, orpcErrorCode } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import {
	parseTemplatesText,
	templatesText,
} from "./workspace-template-settings-json";
import { invalidateTemplateSets } from "./workspace-template-settings-queries";

const BLANK_STARTER = "blank";
const BLANK_TEMPLATES = { files: {} };

function slugFromName(name: string): string {
	return name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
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

export function NewTemplateSetForm({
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
	const effectiveSlug = slugFromName(slug ?? name);
	const parsed = parseTemplatesText(text);
	const nameError = name.trim() ? null : "Enter a name.";
	const slugError = !effectiveSlug
		? "Enter a short name."
		: starters.some(
					(set) =>
						set.scope === "organization" &&
						set.slug.toLowerCase() === effectiveSlug,
			  )
			? `A set with the short name “${effectiveSlug}” already exists.`
			: null;
	const visibleSlugError = submitted || effectiveSlug ? slugError : null;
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
				<Label htmlFor={`${id}-slug`}>Short name</Label>
				<Input
					id={`${id}-slug`}
					value={slug ?? effectiveSlug}
					aria-invalid={visibleSlugError !== null}
					aria-describedby={visibleSlugError ? `${id}-slug-error` : undefined}
					onChange={(event) => setSlug(event.target.value)}
				/>
				{visibleSlugError && (
					<FieldError id={`${id}-slug-error`}>{visibleSlugError}</FieldError>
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

export function PublishRevisionEditor({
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
