import { errorMessage } from "@/lib/orpc-error";
import { Activity, useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { OsAppDraftContentSchema } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import type { OsAppDraftContent } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { hasAppConflictMarkers } from "@tedix/api-contract/utils/app-draft-merge";
import { AppCodeEditor } from "@/components/app-code-editor-lazy";
import { Alert } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Skeleton } from "@/components/kumo/skeleton";
import { Textarea } from "@/components/kumo/textarea";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import { workspaceOpenQueryOptions } from "@/lib/query-options/workspace-apps";

export function AppDraftEditor({
	manifest,
	files,
	selectedFile,
	onSave,
	onTextsChange,
}: {
	manifest: string;
	files: Record<string, string>;
	selectedFile?: string;
	onSave: (content: OsAppDraftContent) => Promise<unknown>;
	/** The files as edited so far, or null once the editor has closed. */
	onTextsChange?: (texts: Record<string, string> | null) => void;
}) {
	const [texts, setTexts] = useState<Record<string, string>>({
		...files,
		"manifest.json": manifest,
	});
	const [selection, setSelection] = useState("manifest.json");
	useEffect(() => {
		onTextsChange?.(texts);
		return () => onTextsChange?.(null);
	}, [onTextsChange, texts]);
	const path = selectedFile ?? selection;
	const save = useMutation({
		mutationFn: async () => {
			if (Object.values(texts).some(hasAppConflictMarkers))
				throw new Error("Resolve all conflict markers before saving.");
			const { "manifest.json": manifestText, ...draftFiles } = texts;
			const content = OsAppDraftContentSchema.parse({
				manifest: JSON.parse(manifestText ?? ""),
				files: draftFiles,
			});
			await onSave(content);
		},
	});
	const saveButton = (
		<Button size="sm" disabled={save.isPending} onClick={() => save.mutate()}>
			{save.isPending ? "Saving…" : "Save as draft"}
		</Button>
	);
	const error = save.error && (
		<Text as="p" tone="error" role="label" className="m-0">
			{errorMessage(save.error)}
		</Text>
	);
	// In the Code view the file list sits beside the editor: show the open file
	// and its one action in a header row, and let the text fill the rest.
	if (selectedFile)
		return (
			<div className="canvas-code-file" data-app-draft-editor>
				<div className="canvas-code-file-header">
					<code className="canvas-code-file-name">{path}</code>
					<div className="canvas-code-file-actions">
						{error}
						{saveButton}
					</div>
				</div>
				<AppCodeEditor
					path={path}
					value={texts[path] ?? ""}
					onChange={(value) =>
						setTexts((current) => ({ ...current, [path]: value }))
					}
					readOnly={save.isPending}
				/>
			</div>
		);
	return (
		<div className="grid min-w-0 gap-2 p-3" data-app-draft-editor>
			<div className="flex flex-wrap gap-1">
				{Object.keys(texts).map((file) => (
					<Button
						key={file}
						size="sm"
						variant={file === path ? "secondary" : "ghost"}
						onClick={() => setSelection(file)}
					>
						{file}
					</Button>
				))}
			</div>
			<Textarea
				aria-label={`Edit ${path}`}
				className="font-mono"
				rows={16}
				value={texts[path] ?? ""}
				onChange={(event) => setTexts({ ...texts, [path]: event.target.value })}
				disabled={save.isPending}
			/>
			<div className="flex flex-wrap gap-2">
				{saveButton}
				{path !== "manifest.json" && (
					<Button
						size="sm"
						variant="ghost"
						disabled={save.isPending}
						onClick={() => {
							const next = { ...texts };
							delete next[path];
							setTexts(next);
							setSelection("manifest.json");
						}}
					>
						Delete file
					</Button>
				)}
			</div>
			{error}
		</div>
	);
}

export function AppCodeDraftEditor({
	workspaceId,
	gadgetId,
	revisionId,
	content,
	selectedFile,
	onSaved,
	onTextsChange,
}: {
	workspaceId: string;
	gadgetId: string;
	revisionId: string;
	content: OsAppDraftContent;
	selectedFile: string;
	onSaved: () => void;
	onTextsChange?: (texts: Record<string, string> | null) => void;
}) {
	const queryClient = useQueryClient();
	const access = useQuery(workspaceOpenQueryOptions(workspaceId, gadgetId));
	const [base] = useState({ revisionId, content });
	if (access.isPending)
		return (
			<Skeleton
				className="m-4 min-h-40 flex-1"
				role="status"
				aria-label="Loading app editor access"
			/>
		);
	const loadError = access.isError && (
		<Alert
			className="m-4 w-auto"
			variant="destructive"
			title="Could not load app editor access"
			description={errorMessage(access.error)}
			action={
				<Button
					type="button"
					size="sm"
					variant="outline"
					disabled={access.isFetching}
					onClick={() => void access.refetch()}
				>
					{access.isFetching ? "Trying again…" : "Try again"}
				</Button>
			}
		/>
	);
	if (access.data?.capability.role !== "build")
		return (
			loadError || (
				<div className="canvas-code-file" data-app-draft-editor>
					<div className="canvas-code-file-header">
						<code className="canvas-code-file-name">{selectedFile}</code>
					</div>
					<AppCodeEditor
						path={selectedFile}
						value={
							selectedFile === "manifest.json"
								? JSON.stringify(content.manifest, null, 2)
								: (content.files[selectedFile] ?? "")
						}
						readOnly
					/>
				</div>
			)
		);
	return (
		<>
			{loadError}
			{/* Keep unsaved edits if a background access check fails. */}
			<Activity mode={access.isError ? "hidden" : "visible"}>
				<AppDraftEditor
					manifest={JSON.stringify(base.content.manifest, null, 2)}
					files={base.content.files}
					selectedFile={selectedFile}
					onTextsChange={onTextsChange}
					onSave={async (draft) => {
						await osApi.osAppRuntime.saveDraft({
							workspaceId,
							gadgetId,
							expectedRevisionId: base.revisionId,
							content: draft,
						});
						await queryClient.invalidateQueries({
							queryKey: osQueryKeys.collaborationProposals(),
						});
						onSaved();
					}}
				/>
			</Activity>
		</>
	);
}
