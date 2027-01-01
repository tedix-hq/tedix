import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { OsGadget } from "@tedix/api-contract/schemas/os-gadgets";
import type {
	OsOutput,
	OsOutputContentInput,
} from "@tedix/api-contract/schemas/os-output-content";
import { Button } from "@/components/kumo/button";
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
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
	DialogDescription,
	DialogFooter,
} from "@/components/kumo/dialog";
import { sendKeys } from "@/lib/send-key";
import {
	canvasGadgetsQueryOptions,
	canvasOutputsQueryOptions,
	activeWorkspacesQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { workspaceCreationError } from "./workspace-creation-error";

export function CreateOutputAppDialog({
	createImmediately = false,
	workspaceId,
	kind = "document",
	sheetTemplate,
	onCreated,
	onOpenOutput,
	onClose,
}: {
	createImmediately?: boolean;
	workspaceId?: string;
	kind?: "document" | "sheet" | "presentation";
	sheetTemplate?: "yearly-budget";
	onCreated: (gadget: OsGadget) => void;
	onOpenOutput: (output: OsOutput) => void;
	onClose: () => void;
}) {
	const client = useQueryClient();
	const workspaces = useQuery({
		...activeWorkspacesQueryOptions(),
		enabled: !workspaceId,
	});
	// The person's own Chats workspace, unless they pick another.
	const own = useQuery({
		...osQuery.osWorkspaces.workspaces.personal.queryOptions({
			input: { create: false, defaultChats: true },
		}),
		enabled: !workspaceId,
	});
	const [selectedWorkspace, setSelectedWorkspace] = useState("");
	const targetWorkspace =
		workspaceId ||
		selectedWorkspace ||
		(workspaces.data?.items.length === 1
			? workspaces.data.items[0]!.id
			: (workspaces.data?.items.find(
					(row) => row.id === own.data?.workspace?.id,
				)?.id ?? ""));
	const label =
		kind === "document" ? "Doc" : kind === "sheet" ? "Sheet" : "Slides";
	const placeholder = sheetTemplate ? "Yearly budget" : `Untitled ${kind}`;
	const [title, setTitle] = useState("");
	const content: OsOutputContentInput =
		kind === "document"
			? { kind, blocks: [] }
			: kind === "sheet"
				? { kind, columns: [], rows: [] }
				: {
						kind,
						slides: [{ title: title.trim() || "Untitled slide", bullets: [] }],
					};
	const submitting = useRef(false);
	const [sends] = useState(sendKeys);
	const started = useRef(false);
	const [output, setOutput] = useState<OsOutput | null>(null);
	const [error, setError] = useState<string | null>(null);
	const create = useMutation(
		osQuery.osWorkspaces.outputs.create.mutationOptions(),
	);
	const install = useMutation(
		osQuery.osWorkspaces.gadgets.installOutputEditor.mutationOptions(),
	);
	const pending = create.isPending || install.isPending;
	const reconcileOutput = (document: OsOutput) => {
		client.setQueryData(
			canvasOutputsQueryOptions(targetWorkspace).queryKey,
			(current) =>
				current
					? {
							...current,
							items: [
								document,
								...current.items.filter((item) => item.id !== document.id),
							],
						}
					: undefined,
		);
	};
	const submit = async () => {
		if (submitting.current || !targetWorkspace) return;
		submitting.current = true;
		setError(null);
		try {
			const document =
				output ??
				(
					await create.mutateAsync(
						sends.keyed({
							workspaceId: targetWorkspace,
							title:
								title.trim() || (createImmediately ? "Untitled" : placeholder),
							kind,
							...(sheetTemplate ? { sheetTemplate } : { content }),
						}),
					)
				).output;
			setOutput(document);
			const { gadget } = await install.mutateAsync({
				workspaceId: targetWorkspace,
				outputId: document.id,
				kind,
			});
			reconcileOutput(document);
			client.setQueryData(
				canvasGadgetsQueryOptions(targetWorkspace).queryKey,
				(current) =>
					current
						? {
								...current,
								items: [
									gadget,
									...current.items.filter((item) => item.id !== gadget.id),
								],
							}
						: undefined,
			);
			void client.invalidateQueries({ queryKey: osQueryKeys.blueprints() });
			void client.invalidateQueries({ queryKey: osQueryKeys.outputs() });
			void client.invalidateQueries({ queryKey: osQueryKeys.gadgets() });
			void client.invalidateQueries({
				queryKey: workspaceResourcesQueryOptions(targetWorkspace).queryKey,
			});
			onCreated(gadget);
			onClose();
		} catch (failure) {
			setError(
				workspaceCreationError(
					failure,
					`Could not create ${label}. Try again.`,
				),
			);
		} finally {
			submitting.current = false;
		}
	};
	const createInWorkspace = useEffectEvent(() => {
		if (!createImmediately || !workspaceId || started.current) return;
		started.current = true;
		void submit();
	});
	useEffect(() => {
		createInWorkspace();
	}, []);
	if (createImmediately && workspaceId && !error) return null;
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !pending) onClose();
			}}
		>
			<DialogContent showCloseButton={!pending}>
				<DialogHeader>
					<DialogTitle>
						{sheetTemplate ? "New yearly budget" : `New ${label}`}
					</DialogTitle>
					<DialogDescription>
						{sheetTemplate
							? "Name your cost groups and set monthly amounts on Plan. Record spending on Actual. Enter 0 for no spending. Summary shows what is left, with negative amounts for overspending."
							: !createImmediately
								? "Create a file you can edit in this workspace."
								: workspaceId
									? "Try creating or opening the file again."
									: "Name the file and choose the workspace that keeps it."}
					</DialogDescription>
				</DialogHeader>
				{(!createImmediately || !workspaceId) && (
					<Label className="grid gap-1">
						Title
						<Input
							aria-label="Title"
							value={title}
							onChange={(event) => setTitle(event.target.value)}
							placeholder={createImmediately ? "Untitled" : placeholder}
							disabled={pending || !!output}
						/>
					</Label>
				)}
				{!workspaceId && (
					<Label className="grid gap-1">
						Workspace
						<Select
							value={targetWorkspace}
							onValueChange={(value) => {
								if (value) setSelectedWorkspace(value);
							}}
							disabled={pending || !!output || workspaces.isPending}
						>
							<SelectTrigger aria-label="Workspace">
								<SelectValue placeholder="Choose a workspace">
									{workspaces.data?.items.find(
										(row) => row.id === targetWorkspace,
									)?.name ?? "Choose a workspace"}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{workspaces.data?.items.map((row) => (
									<SelectItem key={row.id} value={row.id}>
										{row.name}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</Label>
				)}
				{!workspaceId && workspaces.isError && (
					<p role="alert">
						Workspaces could not be loaded.{" "}
						<Button
							variant="secondary"
							onClick={() => void workspaces.refetch()}
						>
							Try again
						</Button>
					</p>
				)}
				{!workspaceId &&
					workspaces.isSuccess &&
					!workspaces.data.items.length && (
						<p>Create a workspace first to save your file.</p>
					)}
				{error && (
					<p role="alert">
						{error}
						{output
							? " Your file was created. Try opening it for editing again, or open it read-only."
							: ""}
					</p>
				)}
				<DialogFooter>
					{output && error && (
						<Button
							variant="secondary"
							onClick={() => {
								reconcileOutput(output);
								onOpenOutput(output);
								onClose();
							}}
						>
							Open file read-only
						</Button>
					)}
					<Button
						disabled={pending || !targetWorkspace}
						onClick={() => void submit()}
					>
						{pending ? "Creating…" : output ? "Try again" : `Create ${label}`}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
