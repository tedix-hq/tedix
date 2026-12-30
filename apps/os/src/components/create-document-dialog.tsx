import { workspaceCreationError } from "./workspace-creation-error";
import { CreateOutputAppDialog } from "./create-doc-app-dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLinkItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import {
	Plus,
	FileText,
	Table,
	PresentationChart,
	SquaresFour,
	UploadSimple,
	FolderOpen,
	FolderPlus,
	Layout,
	FilePlus,
} from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { OsGadget } from "@tedix/api-contract/schemas/os-gadgets";
import type { OsOutput } from "@tedix/api-contract/schemas/os-output-content";
import type { DocumentField } from "@tedix/api-contract/utils/os-document-template";
import { type ChangeEvent, lazy, Suspense, useState } from "react";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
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
import { Link } from "@/components/kumo/link";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import {
	documentFromTemplate,
	documentTemplates,
} from "@/lib/document-templates";
import { sentenceCase } from "@/lib/format";
import { dayKey, formatDateTime } from "@/lib/time";
import {
	activeWorkspacesQueryOptions,
	canvasOutputsQueryOptions,
} from "@/lib/query-options/workspaces";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";

const CreateAppDialog = lazy(() =>
	import("./create-app-dialog").then((module) => ({
		default: module.CreateAppDialog,
	})),
);

type Props = {
	workspaceId?: string;
	onCreated: (output: OsOutput) => void;
	onAppCreated?: (gadget: OsGadget) => void;
	onUpload?: () => void;
	onUploadFolder?: () => void;
	/** Workspace Files only: start a folder for the selected files. */
	onNewFolder?: () => void;
	/** A side panel uses a quiet button; a page keeps the filled one. */
	variant?: "default" | "ghost";
	/** A page header uses the standard size; panels keep the small one. */
	size?: "sm" | "default";
};

/** The document keeps the look it starts with. */
const KEEP_LOOK = "keep";

type CreationKind = "document" | "sheet" | "presentation";

export function NewResourceMenu(props: Props) {
	const [kind, setKind] = useState<CreationKind | null>(null);
	const [appKind, setAppKind] = useState<CreationKind | null>(null);
	const [starting, setStarting] = useState(false);
	const openApp = (gadget: OsGadget) => {
		if (props.onAppCreated) props.onAppCreated(gadget);
		else
			window.location.assign(
				`/workspace/${encodeURIComponent(gadget.workspaceId)}?${new URLSearchParams({ workpiece: `gadget:${gadget.id}`, pane: "workpiece" })}`,
			);
	};
	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Button
							size={props.size ?? "sm"}
							variant={props.variant ?? "default"}
						/>
					}
					disabled={appKind !== null}
				>
					<Plus size={16} />
					New
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					<DropdownMenuItem onClick={() => setAppKind("document")}>
						<FileText size={16} aria-hidden /> Doc
					</DropdownMenuItem>
					<DropdownMenuItem onClick={() => setAppKind("sheet")}>
						<Table size={16} aria-hidden /> Sheet
					</DropdownMenuItem>
					<DropdownMenuItem onClick={() => setAppKind("presentation")}>
						<PresentationChart size={16} aria-hidden /> Slides
					</DropdownMenuItem>
					{props.workspaceId && (
						<DropdownMenuItem onClick={() => setStarting(true)}>
							<SquaresFour size={16} aria-hidden /> App
						</DropdownMenuItem>
					)}
					{props.onNewFolder && (
						<DropdownMenuItem onClick={props.onNewFolder}>
							<FolderPlus size={16} aria-hidden /> Folder…
						</DropdownMenuItem>
					)}
					{(props.onUpload || props.onUploadFolder) && (
						<DropdownMenuSeparator />
					)}
					{props.onUpload && (
						<DropdownMenuItem onClick={props.onUpload}>
							<UploadSimple size={16} aria-hidden />
							Upload
						</DropdownMenuItem>
					)}
					{props.onUploadFolder && (
						<DropdownMenuItem onClick={props.onUploadFolder}>
							<FolderOpen size={16} aria-hidden /> Upload folder
						</DropdownMenuItem>
					)}
					<DropdownMenuSeparator />
					<DropdownMenuItem onClick={() => setKind("document")}>
						<FilePlus size={16} aria-hidden /> Document from a template
					</DropdownMenuItem>
					<DropdownMenuLinkItem href="/blueprints">
						<Layout size={16} aria-hidden /> Browse templates
					</DropdownMenuLinkItem>
				</DropdownMenuContent>
			</DropdownMenu>
			{appKind && (
				<CreateOutputAppDialog
					createImmediately
					workspaceId={props.workspaceId}
					kind={appKind}
					onCreated={openApp}
					onOpenOutput={props.onCreated}
					onClose={() => setAppKind(null)}
				/>
			)}
			{starting && props.workspaceId && (
				<Suspense fallback={null}>
					<CreateAppDialog
						workspaceId={props.workspaceId}
						onCreated={openApp}
						onClose={() => setStarting(false)}
					/>
				</Suspense>
			)}
			{kind && (
				<CreateDocumentDialog
					{...props}
					kind={kind}
					onClose={() => setKind(null)}
				/>
			)}
		</>
	);
}

export function CreateDocumentDialog({
	workspaceId,
	onCreated,
	onClose,
	kind = "document",
}: Props & { onClose: () => void; kind?: CreationKind }) {
	const label = kind === "presentation" ? "slides" : kind;
	const defaultTitle = `Untitled ${label}`;
	const queryClient = useQueryClient();
	const [title, setTitle] = useState("");
	const [templateId, setTemplateId] = useState<string>("blank");
	const [fields, setFields] = useState<Record<string, string>>({});
	const [pickedLook, setPickedLook] = useState<string>();
	const [pickedWorkspace, setPickedWorkspace] = useState<string>();
	const workspaces = useQuery({
		...activeWorkspacesQueryOptions(),
		enabled: !workspaceId,
	});
	const noActiveWorkspaces =
		workspaces.isSuccess && workspaces.data.items.length === 0;
	// Every file lives in a workspace; default to the first one listed.
	const workspaceItems = workspaces.data?.items;
	const selectedWorkspace =
		workspaceId ??
		(noActiveWorkspaces ? undefined : pickedWorkspace) ??
		workspaceItems?.[0]?.id;
	const savedInput = {
		workspaceId: selectedWorkspace,
		limit: 100,
	};
	const saved = kind === "document" && Boolean(selectedWorkspace);
	const savedTemplates = useQuery({
		...osQuery.osWorkspaces.outputs.list.queryOptions({
			input: { ...savedInput, savedAs: "template" },
		}),
		enabled: saved,
	});
	const savedLooks = useQuery({
		...osQuery.osWorkspaces.outputs.list.queryOptions({
			input: { ...savedInput, savedAs: "look" },
		}),
		enabled: saved,
	});
	const templates = savedTemplates.data?.saved ?? [];
	const looks = savedLooks.data?.saved ?? [];
	const own = templates.find((candidate) => candidate.id === templateId);
	const template =
		documentTemplates.find((candidate) => candidate.id === templateId) ??
		documentTemplates[0]!;
	// A company with one look writes in it unless somebody chooses otherwise; a
	// template already has its own.
	const lookId =
		pickedLook ?? (!own && looks.length === 1 ? looks[0]!.id : KEEP_LOOK);
	const today = dayKey(new Date().toISOString());
	const fieldValue = (field: DocumentField) =>
		fields[field.name] ?? (field.kind === "date" ? today : "");
	const suggestedTitle = own
		? [
				own.title,
				own.fields
					.filter(({ kind: type }) => type === "text")
					.map(fieldValue)
					.find((value) => value.trim()),
			]
				.filter(Boolean)
				.join(" ")
				.slice(0, 120)
		: kind !== "document" || templateId === "blank"
			? defaultTitle
			: template.name;
	const created = {
		onSuccess: ({ output }: { output: OsOutput }) => {
			// Canvas validates the URL against this list before opening a workpiece.
			// Reconcile the known create result before navigation: an async refetch
			// alone leaves the cached list able to reject the newly created ID.
			if (output.workspaceId) {
				queryClient.setQueryData(
					canvasOutputsQueryOptions(output.workspaceId).queryKey,
					(current) =>
						current
							? {
									...current,
									items: [
										output,
										...current.items.filter((item) => item.id !== output.id),
									],
								}
							: undefined,
				);
			}
			void queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() });
			onClose();
			onCreated(output);
		},
	};
	const createNew = useMutation({
		...osQuery.osWorkspaces.outputs.create.mutationOptions(),
		...created,
	});
	const createFromTemplate = useMutation({
		...osQuery.osWorkspaces.outputs.duplicate.mutationOptions(),
		...created,
	});
	const create = own ? createFromTemplate : createNew;
	const createDocument = () => {
		if (!selectedWorkspace) return;
		const cleanTitle = title.trim() || suggestedTitle;
		const lookOutputId = lookId === KEEP_LOOK ? undefined : lookId;
		if (own) {
			createFromTemplate.mutate({
				outputId: own.id,
				title: cleanTitle,
				lookOutputId,
				fields: Object.fromEntries(
					own.fields.map((field) => [
						field.name,
						field.kind === "date" && fieldValue(field)
							? formatDateTime(fieldValue(field), {
									dateStyle: "long",
									timeZone: "UTC",
								})
							: fieldValue(field),
					]),
				),
			});
			return;
		}
		createNew.mutate({
			lookOutputId,
			kind,
			title: cleanTitle,
			workspaceId: selectedWorkspace,
			content:
				kind === "sheet"
					? { kind: "sheet", columns: [], rows: [] }
					: kind === "presentation"
						? {
								kind: "presentation",
								slides: [{ title: cleanTitle, bullets: [] }],
							}
						: documentFromTemplate(template.id, cleanTitle),
		});
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !create.isPending) onClose();
			}}
		>
			<DialogContent showCloseButton={!create.isPending}>
				<DialogHeader>
					<DialogTitle>New {label}</DialogTitle>
					<DialogDescription>
						{kind === "document"
							? "Start from a blank page or a working template."
							: "Start with an editable blank file."}{" "}
						You can edit everything afterwards.
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (!create.isPending) createDocument();
					}}
				>
					<div className="grid gap-2">
						<Label htmlFor="new-document-title">Title</Label>
						<Input
							id="new-document-title"
							aria-label="Title"
							value={title}
							onChange={(event) => setTitle(event.target.value)}
							placeholder={suggestedTitle}
							maxLength={120}
							disabled={create.isPending}
							autoFocus
						/>
					</div>
					{kind === "document" && (
						<KumoSelect
							id="new-document-template"
							label="Template"
							description={
								own ? "Kept in this workspace." : template.description
							}
							value={templateId}
							items={[
								...templates.map(({ id, title: label }) => ({
									value: id,
									label,
								})),
								...documentTemplates.map(({ id, name }) => ({
									value: id as string,
									label: name,
								})),
							]}
							onValueChange={(value) => {
								if (value) setTemplateId(value);
							}}
							disabled={create.isPending}
						/>
					)}
					{own?.fields.map((field, index) => {
						const id = `new-document-field-${index}`;
						const shared = {
							id,
							value: fieldValue(field),
							maxLength: 2_000,
							disabled: create.isPending,
							onChange: (
								event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
							) =>
								setFields((current) => ({
									...current,
									[field.name]: event.target.value,
								})),
						};
						return (
							<div key={field.name} className="grid gap-2">
								<Label htmlFor={id}>{field.name}</Label>
								{field.kind === "lines" ? (
									<Textarea {...shared} />
								) : (
									<Input
										{...shared}
										type={field.kind === "date" ? "date" : "text"}
										inputMode={field.kind === "number" ? "decimal" : undefined}
									/>
								)}
							</div>
						);
					})}
					{own && own.fields.length > 0 && (
						<Text as="p" role="body" tone="secondary">
							A field you leave empty stays marked in the document.
						</Text>
					)}
					{looks.length > 0 && (
						<KumoSelect
							id="new-document-look"
							label="Look"
							value={lookId}
							items={[
								{
									value: KEEP_LOOK,
									label: own ? "As in the template" : "Plain",
								},
								...looks.map(({ id, title: label }) => ({ value: id, label })),
							]}
							onValueChange={(value) => {
								if (value) setPickedLook(value);
							}}
							disabled={create.isPending}
						/>
					)}
					{(savedTemplates.isError || savedLooks.isError) && (
						<LoadError
							title="Saved templates and looks could not be loaded"
							error={savedTemplates.error ?? savedLooks.error}
							onRetry={() => {
								void savedTemplates.refetch();
								void savedLooks.refetch();
							}}
							retrying={savedTemplates.isFetching || savedLooks.isFetching}
							help="You can still start from a blank page."
						/>
					)}
					{!workspaceId && (
						<div className="grid gap-2">
							<KumoSelect
								id="new-document-workspace"
								label="Workspace"
								placeholder="Choose a workspace"
								value={selectedWorkspace}
								items={workspaceItems?.map(({ id, name }) => ({
									value: id,
									label: name,
								}))}
								onValueChange={(value) => {
									if (!value) return;
									setPickedWorkspace(value);
									// Looks and templates belong to one workspace.
									setTemplateId("blank");
									setPickedLook(undefined);
								}}
								disabled={
									create.isPending || workspaces.isPending || noActiveWorkspaces
								}
							/>
							{noActiveWorkspaces && (
								<Text as="p" role="body" tone="secondary">
									Every file needs a workspace. Go to{" "}
									<Link href="/workspaces">Workspaces</Link> and choose{" "}
									<strong>New workspace</strong>.
								</Text>
							)}
							{workspaces.isError && (
								<LoadError
									title="Workspaces could not be loaded"
									error={workspaces.error}
									onRetry={() => void workspaces.refetch()}
									retrying={workspaces.isFetching}
									help="Every file belongs to a workspace. Try again to load them."
								/>
							)}
						</div>
					)}
					{create.isError && (
						<Alert variant="destructive">
							<AlertTitle>{sentenceCase(`${label} not created`)}</AlertTitle>
							<AlertDescription>
								{workspaceCreationError(
									create.error,
									"It could not be created. Try again.",
								)}
							</AlertDescription>
						</Alert>
					)}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							disabled={create.isPending}
							onClick={onClose}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							loading={create.isPending}
							disabled={!selectedWorkspace}
						>
							Create {label}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
