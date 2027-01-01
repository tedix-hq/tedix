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
import { useWorkspaceFileUploads } from "@/components/workspace-file-upload";
import { googleShortcutProblem } from "@/lib/cloud-shortcut-file";
import { activeWorkspacesQueryOptions } from "@/lib/query-options/workspaces";
import { isWorkspaceZip } from "@/lib/workspace-file-upload";
import { useWorkspaceRole } from "@/lib/workspace-view-only";
import { germanCopy } from "@/shared/os-copy-de";
import { useQuery } from "@tanstack/react-query";
import {
	WORKSPACE_FILE_MAX_BYTES,
	WorkspaceFileMetadataSchema,
} from "@tedix/api-contract/schemas/workspace-files";
import { workspaceUploadKind } from "@tedix/api-contract/utils/workspace-file-text";
import { useEffect, useRef, useState } from "react";

function fileProblem(file: File) {
	const shortcut = googleShortcutProblem(file.name);
	if (shortcut) return shortcut;
	if (file.size > WORKSPACE_FILE_MAX_BYTES)
		return germanCopy(
			"This file is too large. Choose a file up to 200 MiB.",
			"Diese Datei ist zu groß. Wähle eine Datei bis 200 MiB.",
		);
	if (file.size === 0)
		return germanCopy(
			"This file is empty. Choose a file with content.",
			"Diese Datei ist leer. Wähle eine Datei mit Inhalt.",
		);
	if (!WorkspaceFileMetadataSchema.shape.filename.safeParse(file.name).success)
		return germanCopy(
			"This file name is invalid. Rename the file and choose it again.",
			"Dieser Dateiname ist ungültig. Benenne die Datei um und wähle sie erneut aus.",
		);
	if (
		!isWorkspaceZip(file.name) &&
		workspaceUploadKind(file.type, file.name) === "file"
	)
		return germanCopy(
			"This file type cannot be previewed in Files. Choose an Office file (.docx, .xlsx or .pptx), PDF, text, image, audio or video.",
			"Für diesen Dateityp gibt es keine Vorschau. Wähle eine Office-Datei (.docx, .xlsx oder .pptx), ein PDF, eine Text-, Bild-, Audio- oder Videodatei.",
		);
}

export function FilesUploadDialog({
	files,
	onClose,
	onUploaded,
}: {
	files: File[];
	onClose: () => void;
	onUploaded: (outputId: string) => void;
}) {
	const [open, setOpen] = useState(true);
	const [workspaceId, setWorkspaceId] = useState<string | null>(null);
	const [started, setStarted] = useState(false);
	const [preparing, setPreparing] = useState(false);
	const lookup = useRef<AbortController | null>(null);
	useEffect(() => () => lookup.current?.abort(), []);

	const single = files.length === 1;
	const opensAfterUpload = single && !isWorkspaceZip(files[0]!.name);
	const selected = files.map((file) => ({ file, problem: fileProblem(file) }));
	const ready = selected.filter(({ problem }) => !problem);
	const workspaces = useQuery({
		...activeWorkspacesQueryOptions(),
		enabled: ready.length > 0,
	});
	const role = useWorkspaceRole(workspaceId);
	const readOnly = role === "use";
	const noWorkspaces =
		workspaces.isSuccess && workspaces.data.items.length === 0;
	const uploads = useWorkspaceFileUploads(workspaceId, {
		keepCompleted: true,
		onStarted: () => setStarted(true),
		onUploaded: opensAfterUpload ? onUploaded : undefined,
	});
	const pending = preparing || uploads.conflictPending;
	const cannotClose = uploads.uploading && !preparing;
	const close = () => {
		if (cannotClose) return;
		lookup.current?.abort();
		setOpen(false);
	};
	const start = async () => {
		if (lookup.current) return;
		const controller = new AbortController();
		lookup.current = controller;
		setPreparing(true);
		try {
			await uploads.prepareBatch(ready, controller.signal);
		} finally {
			lookup.current = null;
			if (!controller.signal.aborted) setPreparing(false);
		}
	};
	const shown = selected.filter(({ problem }) => problem || !started);

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => !next && close()}
			onOpenChangeComplete={(next) => !next && onClose()}
		>
			<DialogContent size="sm" showCloseButton={!cannotClose}>
				<DialogHeader>
					<DialogTitle>
						{single
							? germanCopy("Upload file", "Datei hochladen")
							: germanCopy("Upload files", "Dateien hochladen")}
					</DialogTitle>
					<DialogDescription>
						{single
							? germanCopy(
									"Choose where to upload your file.",
									"Wähle aus, wohin du deine Datei hochladen möchtest.",
								)
							: germanCopy(
									`${files.length} files selected`,
									`${files.length} Dateien ausgewählt`,
								)}
					</DialogDescription>
				</DialogHeader>
				{ready.length > 0 && (
					<KumoSelect
						label={germanCopy("Workspace", "Arbeitsbereich")}
						placeholder={
							workspaces.isPending
								? germanCopy(
										"Loading workspaces…",
										"Arbeitsbereiche werden geladen …",
									)
								: germanCopy("Choose a workspace", "Arbeitsbereich auswählen")
						}
						value={workspaceId}
						items={workspaces.data?.items.map(({ id, name }) => ({
							value: id,
							label: name,
						}))}
						disabled={
							workspaces.isPending || noWorkspaces || pending || started
						}
						onValueChange={setWorkspaceId}
					/>
				)}
				{ready.length > 0 && workspaces.isError && (
					<LoadError
						title={germanCopy(
							"Workspaces could not be loaded",
							"Arbeitsbereiche konnten nicht geladen werden",
						)}
						error={workspaces.error}
						onRetry={() => void workspaces.refetch()}
						retrying={workspaces.isFetching}
					/>
				)}
				{ready.length > 0 && (readOnly || noWorkspaces) && (
					<Alert variant="destructive" role="alert">
						<AlertDescription>
							{readOnly
								? germanCopy(
										"You can view this workspace. Choose one where you have build access.",
										"Diesen Arbeitsbereich kannst du ansehen. Wähle einen, in dem du Dateien erstellen darfst.",
									)
								: germanCopy(
										"Create a workspace before uploading files.",
										"Erstelle zuerst einen Arbeitsbereich, um Dateien hochzuladen.",
									)}
						</AlertDescription>
					</Alert>
				)}
				{shown.length > 0 && (
					<ul className="m-0 max-h-40 list-none space-y-1 overflow-y-auto px-2 py-1">
						{shown.map(({ file, problem }, index) => (
							<li key={index} className="wrap-anywhere">
								<Text as="p" role="label">
									{file.name}
								</Text>
								{problem && (
									<Text as="p" role="label" tone="error">
										{problem}
									</Text>
								)}
							</li>
						))}
					</ul>
				)}
				{preparing && !uploads.uploading && (
					<Text as="p" role="body" aria-live="polite">
						{germanCopy(
							"Checking for files with the same name…",
							"Gleichnamige Dateien werden gesucht …",
						)}
					</Text>
				)}
				{uploads.picker}
				{uploads.progress}
				<DialogFooter>
					<Button variant="outline" disabled={cannotClose} onClick={close}>
						{started || ready.length === 0
							? germanCopy("Close", "Schließen")
							: germanCopy("Cancel", "Abbrechen")}
					</Button>
					{!started && ready.length > 0 && (
						<Button
							disabled={!workspaceId || readOnly || pending}
							onClick={() => void start()}
						>
							{single
								? germanCopy("Upload and open", "Hochladen und öffnen")
								: germanCopy("Upload files", "Dateien hochladen")}
						</Button>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
