import { CreateOutputAppDialog } from "./create-doc-app-dialog";
import { Text } from "@/components/kumo/text";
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
import type {
	OsGadget,
	OsOutput,
} from "@tedix/api-contract/schemas/os-workspaces";
import { useState } from "react";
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
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import {
	documentFromTemplate,
	documentTemplates,
	type DocumentTemplateId,
} from "@/lib/document-templates";
import {
	activeWorkspacesQueryOptions,
	canvasOutputsQueryOptions,
	osQuery,
	osQueryKeys,
} from "@/lib/os-query-options";

type Props = {
	workspaceId?: string;
	onCreated: (output: OsOutput) => void;
	onAppCreated?: (gadget: OsGadget) => void;
	onUpload?: () => void;
	/** A side panel uses a quiet button; a page keeps the filled one. */
	variant?: "default" | "ghost";
};

type CreationKind = "document" | "sheet" | "presentation";

export function NewResourceMenu(props: Props) {
	const [kind, setKind] = useState<CreationKind | null>(null);
	const [appKind, setAppKind] = useState<CreationKind | null>(null);
	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger
					render={<Button size="sm" variant={props.variant ?? "default"} />}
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
					{props.onUpload && (
						<DropdownMenuItem onClick={props.onUpload}>Upload</DropdownMenuItem>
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
					onCreated={(gadget) => {
						if (props.onAppCreated) props.onAppCreated(gadget);
						else
							window.location.assign(
								`/workspace/${encodeURIComponent(gadget.workspaceId)}?${new URLSearchParams({ workpiece: `gadget:${gadget.id}`, pane: "workpiece" })}`,
							);
					}}
					onOpenOutput={props.onCreated}
					onClose={() => setAppKind(null)}
				/>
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
	// Every file lives in a workspace; default to the first one listed.
	const selectedWorkspace =
		workspaceId ?? pickedWorkspace ?? workspaces.data?.items[0]?.id;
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
					? { kind: "sheet", columns: ["A", "B", "C"], rows: [] }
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
						<div className="grid gap-2">
							<Label htmlFor="new-document-template">Template</Label>
							<Select
								value={templateId}
								onValueChange={(value) => {
									if (value) setTemplateId(value as DocumentTemplateId);
								}}
								disabled={create.isPending}
							>
								<SelectTrigger id="new-document-template">
									<SelectValue>{template.name}</SelectValue>
								</SelectTrigger>
								<SelectContent>
									{documentTemplates.map((item) => (
										<SelectItem key={item.id} value={item.id}>
											{item.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							<Text role="label" tone="secondary">
								{template.description}
							</Text>
						</div>
					)}
					{!workspaceId && (
						<div className="grid gap-2">
							<Label htmlFor="new-document-workspace">Workspace</Label>
							<Select
								value={selectedWorkspace}
								onValueChange={(value) => {
									if (value) setPickedWorkspace(value);
								}}
								disabled={create.isPending || workspaces.isPending}
							>
								<SelectTrigger id="new-document-workspace">
									<SelectValue>
										{workspaces.data?.items.find(
											(item) => item.id === selectedWorkspace,
										)?.name ?? "Choose a workspace"}
									</SelectValue>
								</SelectTrigger>
								<SelectContent>
									{workspaces.data?.items.map((item) => (
										<SelectItem key={item.id} value={item.id}>
											{item.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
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
							<AlertTitle>{label} not created</AlertTitle>
							<AlertDescription>{create.error.message}</AlertDescription>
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
