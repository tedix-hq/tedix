import { germanCopy } from "@/shared/os-copy-de";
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
import type { OsOutputContentDraft } from "@tedix/api-contract/utils/os-output-content";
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
import { OsRouterLink } from "@/components/kumo/link-provider";
import { Radio } from "@/components/kumo/radio";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { sendKeys } from "@/lib/send-key";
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
const starters = documentTemplates.filter(({ id }) => id !== "blank");

type CreationKind = "document" | "sheet" | "presentation";

export function NewResourceMenu(props: Props) {
	const [kind, setKind] = useState<CreationKind | null>(null);
	const [appKind, setAppKind] = useState<CreationKind | "yearly-budget" | null>(
		null,
	);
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
					{germanCopy("New", "Neu")}
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					<DropdownMenuItem onClick={() => setAppKind("document")}>
						<FileText size={16} aria-hidden /> {germanCopy("Doc", "Dokument")}
					</DropdownMenuItem>
					<DropdownMenuItem onClick={() => setAppKind("sheet")}>
						<Table size={16} aria-hidden /> {germanCopy("Sheet", "Tabelle")}
					</DropdownMenuItem>
					<DropdownMenuItem onClick={() => setAppKind("presentation")}>
						<PresentationChart size={16} aria-hidden />{" "}
						{germanCopy("Slides", "Präsentationen")}
					</DropdownMenuItem>
					{props.workspaceId && (
						<DropdownMenuItem onClick={() => setStarting(true)}>
							<SquaresFour size={16} aria-hidden /> App
						</DropdownMenuItem>
					)}
					{props.onNewFolder && (
						<DropdownMenuItem onClick={props.onNewFolder}>
							<FolderPlus size={16} aria-hidden />{" "}
							{germanCopy("Folder…", "Ordner …")}
						</DropdownMenuItem>
					)}
					{(props.onUpload || props.onUploadFolder) && (
						<DropdownMenuSeparator />
					)}
					{props.onUpload && (
						<DropdownMenuItem onClick={props.onUpload}>
							<UploadSimple size={16} aria-hidden />
							{germanCopy("Upload", "Hochladen")}
						</DropdownMenuItem>
					)}
					{props.onUploadFolder && (
						<DropdownMenuItem onClick={props.onUploadFolder}>
							<FolderOpen size={16} aria-hidden />{" "}
							{germanCopy("Upload folder", "Ordner hochladen")}
						</DropdownMenuItem>
					)}
					<DropdownMenuSeparator />
					<DropdownMenuItem onClick={() => setKind("document")}>
						<FilePlus size={16} aria-hidden /> Document from a template
					</DropdownMenuItem>
					<DropdownMenuItem onClick={() => setAppKind("yearly-budget")}>
						<Table size={16} aria-hidden />{" "}
						{germanCopy("Yearly budget", "Jahresbudget")}
					</DropdownMenuItem>
					<DropdownMenuLinkItem
						render={
							<OsRouterLink
								to="/blueprints"
								search={{ view: "explore" }}
								state={{ templateReturnWorkspaceId: props.workspaceId }}
							/>
						}
					>
						<Layout size={16} aria-hidden />{" "}
						{germanCopy("Browse templates", "Vorlagen durchsuchen")}
					</DropdownMenuLinkItem>
				</DropdownMenuContent>
			</DropdownMenu>
			{appKind && (
				<CreateOutputAppDialog
					createImmediately={appKind !== "yearly-budget"}
					workspaceId={props.workspaceId}
					{...(appKind === "yearly-budget"
						? { kind: "sheet", sheetTemplate: appKind }
						: { kind: appKind })}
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
	const [templateId, setTemplateId] = useState("");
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
	const template = starters.find((candidate) => candidate.id === templateId);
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
		: (template?.name ?? defaultTitle);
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
	const [sends] = useState(sendKeys);
	const needsTemplate = kind === "document" && !own && !template;
	const createDocument = () => {
		if (!selectedWorkspace || needsTemplate) return;
		const cleanTitle = title.trim() || suggestedTitle;
		const lookOutputId = lookId === KEEP_LOOK ? undefined : lookId;
		if (own) {
			const copy = {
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
			};
			createFromTemplate.mutate(sends.keyed(copy));
			return;
		}
		const content: OsOutputContentDraft | undefined =
			kind === "sheet"
				? { kind, columns: [], rows: [] }
				: kind === "presentation"
					? { kind, slides: [{ title: cleanTitle, bullets: [] }] }
					: template && documentFromTemplate(template.id, cleanTitle);
		if (!content) return;
		createNew.mutate(
			sends.keyed({
				lookOutputId,
				kind,
				title: cleanTitle,
				workspaceId: selectedWorkspace,
				content,
			}),
		);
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
					<DialogTitle>
						{germanCopy("New", "Neu")} {label}
					</DialogTitle>
					<DialogDescription>
						{kind === "document"
							? "Choose a template to get started."
							: "Start with an editable blank file."}{" "}
						You can edit everything afterwards.
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid grid-cols-1 gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (!create.isPending) createDocument();
					}}
				>
					{kind === "document" && (
						<Radio.Group
							legend={germanCopy("Template", "Vorlage")}
							appearance="card"
							className="min-w-0 [&_[data-kumo-part=items]]:max-h-64 [&_[data-kumo-part=items]]:overflow-y-auto"
							value={templateId}
							onValueChange={setTemplateId}
							disabled={create.isPending}
						>
							{templates.map(({ id, title }) => (
								<Radio.Item
									key={id}
									value={id}
									label={<span className="wrap-anywhere">{title}</span>}
									description="Kept in this workspace."
								/>
							))}
							{starters.map(({ id, name, description }) => (
								<Radio.Item
									key={id}
									value={id}
									label={name}
									description={description}
								/>
							))}
						</Radio.Group>
					)}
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
							autoFocus={kind !== "document"}
						/>
					</div>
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
							label={germanCopy("Look", "Design")}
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
							help="You can still choose a built-in template."
						/>
					)}
					{!workspaceId && (
						<div className="grid gap-2">
							<KumoSelect
								id="new-document-workspace"
								label={germanCopy("Workspace", "Arbeitsbereich")}
								placeholder={germanCopy(
									"Choose a workspace",
									"Arbeitsbereich auswählen",
								)}
								value={selectedWorkspace}
								items={workspaceItems?.map(({ id, name }) => ({
									value: id,
									label: name,
								}))}
								onValueChange={(value) => {
									if (!value) return;
									setPickedWorkspace(value);
									// Looks and templates belong to one workspace.
									setTemplateId("");
									setFields({});
									setPickedLook(undefined);
								}}
								disabled={
									create.isPending || workspaces.isPending || noActiveWorkspaces
								}
							/>
							{noActiveWorkspaces && (
								<Text as="p" role="body" tone="secondary">
									Every file needs a workspace. Go to{" "}
									<Link href="/workspaces">
										{germanCopy("Workspaces", "Arbeitsbereiche")}
									</Link>{" "}
									and choose{" "}
									<strong>
										{germanCopy("New workspace", "Neuer Arbeitsbereich")}
									</strong>
									.
								</Text>
							)}
							{workspaces.isError && (
								<LoadError
									title={germanCopy(
										"Workspaces could not be loaded",
										"Arbeitsbereiche konnten nicht geladen werden",
									)}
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
							{germanCopy("Cancel", "Abbrechen")}
						</Button>
						<Button
							type="submit"
							loading={create.isPending}
							disabled={!selectedWorkspace || needsTemplate}
						>
							Create {label}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
