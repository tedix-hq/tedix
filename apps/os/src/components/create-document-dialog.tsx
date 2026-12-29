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
import { Plus } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { OsGadget } from "@tedix/api-contract/schemas/os-gadgets";
import type { OsOutput } from "@tedix/api-contract/schemas/os-output-content";
import { lazy, Suspense, useState } from "react";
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
import {
	documentFromTemplate,
	documentTemplates,
	type DocumentTemplateId,
} from "@/lib/document-templates";
import { sentenceCase } from "@/lib/format";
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
						Doc
					</DropdownMenuItem>
					<DropdownMenuItem onClick={() => setAppKind("sheet")}>
						Sheet
					</DropdownMenuItem>
					<DropdownMenuItem onClick={() => setAppKind("presentation")}>
						Slides
					</DropdownMenuItem>
					{props.workspaceId && (
						<DropdownMenuItem onClick={() => setStarting(true)}>
							App
						</DropdownMenuItem>
					)}
					{props.onUpload && (
						<DropdownMenuItem onClick={props.onUpload}>Upload</DropdownMenuItem>
					)}
					{props.onUploadFolder && (
						<DropdownMenuItem onClick={props.onUploadFolder}>
							Upload folder
						</DropdownMenuItem>
					)}
					{props.onNewFolder && (
						<DropdownMenuItem onClick={props.onNewFolder}>
							Folder…
						</DropdownMenuItem>
					)}
					<DropdownMenuLinkItem href="/blueprints">
						Browse templates
					</DropdownMenuLinkItem>
					<DropdownMenuSeparator />
					<DropdownMenuItem onClick={() => setKind("document")}>
						Document from a template
					</DropdownMenuItem>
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
	const [templateId, setTemplateId] = useState<DocumentTemplateId>("blank");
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
	const template = documentTemplates.find(
		(candidate) => candidate.id === templateId,
	)!;
	const create = useMutation({
		...osQuery.osWorkspaces.outputs.create.mutationOptions(),
		onSuccess: ({ output }) => {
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
	});
	const createDocument = () => {
		if (!selectedWorkspace) return;
		const cleanTitle =
			title.trim() ||
			(kind !== "document" || templateId === "blank"
				? defaultTitle
				: template.name);
		create.mutate({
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
						: documentFromTemplate(templateId, cleanTitle),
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
							placeholder={
								kind !== "document" || templateId === "blank"
									? defaultTitle
									: template.name
							}
							maxLength={120}
							disabled={create.isPending}
							autoFocus
						/>
					</div>
					{kind === "document" && (
						<KumoSelect
							id="new-document-template"
							label="Template"
							description={template.description}
							value={templateId}
							items={documentTemplates.map(({ id, name }) => ({
								value: id,
								label: name,
							}))}
							onValueChange={(value) => {
								if (value) setTemplateId(value);
							}}
							disabled={create.isPending}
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
									if (value) setPickedWorkspace(value);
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
