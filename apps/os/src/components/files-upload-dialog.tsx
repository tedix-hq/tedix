import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import {
	findUploadVersions,
	refreshWorkspaceFileLists,
	UploadConflictDialog,
} from "@/components/workspace-file-upload";
import { formatPercentPoints } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { activeWorkspacesQueryOptions } from "@/lib/query-options/workspaces";
import {
	uploadWorkspaceFile,
	WAITING_FOR_CONNECTION,
} from "@/lib/workspace-file-upload";
import { useWorkspaceRole } from "@/lib/workspace-view-only";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { WORKSPACE_FILE_MAX_BYTES } from "@tedix/api-contract/schemas/workspace-files";
import { workspaceUploadKind } from "@tedix/api-contract/utils/workspace-file-text";
import { useEffect, useRef, useState } from "react";

function fileProblem(file: File) {
	if (file.size > WORKSPACE_FILE_MAX_BYTES)
		return "This file is too large. Choose a file up to 200 MiB.";
	if (file.size === 0) return "This file is empty. Choose a file with content.";
	if (workspaceUploadKind(file.type, file.name) === "file")
		return "This file type cannot be previewed in Files. Choose an Office file (.docx, .xlsx or .pptx), PDF, text, image, audio or video.";
}

export function FilesUploadDialog({
	file,
	onClose,
	onUploaded,
}: {
	file: File;
	onClose: () => void;
	onUploaded: (outputId: string) => void;
}) {
	const problem = fileProblem(file);
	const workspaces = useQuery({
		...activeWorkspacesQueryOptions(),
		enabled: !problem,
	});
	const client = useQueryClient();
	const [workspaceId, setWorkspaceId] = useState<string>();
	const role = useWorkspaceRole(workspaceId ?? null);
	const [status, setStatus] = useState<string | null>(null);
	const [failure, setFailure] = useState<string>();
	const [match, setMatch] = useState<string>();
	const transfer = useRef<{
		controller: AbortController;
		saving: boolean;
	} | null>(null);
	useEffect(() => () => transfer.current?.controller.abort(), []);

	const [waiting, setWaiting] = useState(false);
	const saving = status === "Saving file…";
	const readOnly = role === "use";
	const noWorkspaces =
		workspaces.isSuccess && workspaces.data.items.length === 0;
	const cancel = () => {
		if (transfer.current?.saving) return;
		transfer.current?.controller.abort();
		if (!problem) toast.info("Upload cancelled");
		onClose();
	};

	async function upload(choice?: { versionOfOutputId?: string }) {
		if (!workspaceId || readOnly || problem || transfer.current) return;
		const attempt = { controller: new AbortController(), saving: false };
		transfer.current = attempt;
		const { signal } = attempt.controller;
		setFailure(undefined);
		setStatus(
			choice ? "Uploading 0%" : "Checking for files with the same name…",
		);
		try {
			if (!choice) {
				const [target] = await findUploadVersions(client, workspaceId, [
					{ file },
				]);
				signal.throwIfAborted();
				if (target?.versionOfOutputId) {
					setMatch(target.versionOfOutputId);
					return;
				}
			}
			const result = await uploadWorkspaceFile(
				workspaceId,
				file,
				(percent) => setStatus(`Uploading ${formatPercentPoints(percent)}`),
				{
					document: true,
					versionOfOutputId: choice?.versionOfOutputId,
					signal,
					onWaiting: setWaiting,
					onSaving: () => {
						attempt.saving = true;
						setStatus("Saving file…");
					},
				},
			);
			void refreshWorkspaceFileLists(client, workspaceId).catch(() => {});
			if (signal.aborted) return;
			if (!result.outputId)
				throw new Error("The file was saved, but it could not be opened.");
			toast.success(`Uploaded ${result.resource.name}`);
			onUploaded(result.outputId);
		} catch (error) {
			if (!signal.aborted)
				setFailure(
					errorMessage(error, "The file could not be uploaded. Try again."),
				);
		} finally {
			transfer.current = null;
			if (!signal.aborted) setStatus(null);
		}
	}

	return (
		<Dialog open onOpenChange={(open) => !open && cancel()}>
			<DialogContent size="sm">
				<DialogHeader>
					<DialogTitle>Upload file</DialogTitle>
					<DialogDescription className="wrap-anywhere">
						{file.name}
					</DialogDescription>
				</DialogHeader>
				{!problem && (
					<KumoSelect
						label="Workspace"
						placeholder={
							workspaces.isPending
								? "Loading workspaces…"
								: "Choose a workspace"
						}
						value={workspaceId}
						items={workspaces.data?.items.map(({ id, name }) => ({
							value: id,
							label: name,
						}))}
						disabled={workspaces.isPending || noWorkspaces || status !== null}
						onValueChange={(value) => {
							setWorkspaceId(value ?? undefined);
							setFailure(undefined);
						}}
					/>
				)}
				{!problem && workspaces.isError && (
					<LoadError
						title="Workspaces could not be loaded"
						error={workspaces.error}
						onRetry={() => void workspaces.refetch()}
						retrying={workspaces.isFetching}
					/>
				)}
				{(problem || failure || readOnly || noWorkspaces) && (
					<Alert variant="destructive" role="alert">
						<AlertDescription className="wrap-anywhere">
							{problem ??
								failure ??
								(readOnly
									? "You can view this workspace. Choose one where you have build access."
									: "Create a workspace before uploading a file.")}
						</AlertDescription>
					</Alert>
				)}
				{status && (
					<Text as="p" role="body" aria-live="polite">
						{waiting ? WAITING_FOR_CONNECTION : status}
					</Text>
				)}
				<DialogFooter>
					<Button variant="outline" disabled={saving} onClick={cancel}>
						{problem ? "Close" : "Cancel"}
					</Button>
					{!problem && (
						<Button
							disabled={!workspaceId || readOnly || status !== null}
							onClick={() => void upload()}
						>
							Upload and open
						</Button>
					)}
				</DialogFooter>
				<UploadConflictDialog
					files={match ? [{ file, versionOfOutputId: match }] : []}
					onChoose={(choice) => {
						setMatch(undefined);
						if (choice === "cancel") toast.info("Upload cancelled");
						else
							void upload({
								versionOfOutputId: choice === "version" ? match : undefined,
							});
					}}
				/>
			</DialogContent>
		</Dialog>
	);
}
