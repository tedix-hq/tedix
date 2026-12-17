import { CanvasCodeEditor } from "@/components/canvas-editor";
import { ChatMarkdown } from "@/components/chat-markdown";
import { LoadError } from "@/components/kumo/alert";
import { Text } from "@/components/kumo/text";
import { Surface } from "@/components/kumo/surface";
import { LoadingArea } from "@/components/loading-area";
import { COLLAB_DOC_PATH } from "@/collab/protocol";
import { AppCodeEditor } from "@/components/app-code-editor-lazy";
import { AppCodeDraftEditor } from "@/components/app-draft-editor";
import { CanvasCodeFiles } from "@/components/canvas-code-files";
import { canonicalJsonText } from "@/lib/diff/canonical-json";
import { CanvasDocSaveControls } from "@/components/canvas-doc-toolbar";
import type { useCanvasDoc } from "@/components/use-canvas-doc";

type CanvasDocState = ReturnType<typeof useCanvasDoc>;

export function CanvasCodeWorkbench({
	d,
	workspaceId,
	docId,
	onAppDraftSaved,
}: {
	d: CanvasDocState;
	workspaceId: string;
	docId: string;
	onAppDraftSaved?: () => void;
}) {
	const {
		session,
		gadgetDetail,
		live,
		saveFooter,
		setGadgetView,
		codeFile,
		setCodeFile,
		setCodeShown,
		isRuntimeApp,
		codeHidden,
		runtimeCode,
		codeFiles,
		appReadme,
		setEditedCodeTexts,
		codeFileText,
	} = d;
	return (
		<Surface
			className="canvas-code-workbench"
			data-canvas-code-workbench
			style={codeHidden ? { display: "none" } : undefined}
		>
			<CanvasCodeFiles
				files={codeFiles}
				current={codeFile}
				onSelect={setCodeFile}
				textFor={codeFileText}
			/>
			{codeFile === "README.md" &&
			!Object.hasOwn(runtimeCode.data?.code?.files ?? {}, "README.md") ? (
				<div className="canvas-code-file" data-canvas-app-readme>
					<div className="canvas-code-file-header">
						<code className="canvas-code-file-name">README.md</code>
						<Text as="span" role="label" tone="secondary">
							Generated from manifest.json
						</Text>
					</div>
					<div className="overflow-y-auto px-4 py-3">
						<ChatMarkdown content={appReadme} />
					</div>
				</div>
			) : isRuntimeApp ? (
				<div className="canvas-code-file" data-canvas-app-code-file>
					{runtimeCode.data?.code && gadgetDetail.data?.currentRevision ? (
						<AppCodeDraftEditor
							key={docId}
							workspaceId={workspaceId}
							gadgetId={docId}
							revisionId={runtimeCode.data.code.revisionId}
							content={{
								manifest: gadgetDetail.data.currentRevision.manifest,
								files: runtimeCode.data.code.files,
							}}
							selectedFile={codeFile}
							onTextsChange={setEditedCodeTexts}
							onSaved={() => {
								setCodeShown(true);
								setGadgetView("drafts");
								onAppDraftSaved?.();
							}}
						/>
					) : runtimeCode.isError ? (
						<LoadError
							title="Could not load app code"
							error={runtimeCode.error}
							onRetry={() => {
								void runtimeCode.refetch();
							}}
							retrying={runtimeCode.isFetching}
						/>
					) : (
						<LoadingArea label="Loading app code" />
					)}
				</div>
			) : codeFile !== "manifest.json" ? (
				<div className="canvas-code-file" data-canvas-app-code-file>
					<div className="canvas-code-file-header">
						<code className="canvas-code-file-name">{codeFile}</code>
						<Text as="span" role="label" tone="secondary">
							Revision{" "}
							{runtimeCode.data?.code?.revision ??
								gadgetDetail.data?.currentRevision?.revision}
						</Text>
					</div>
					<AppCodeEditor
						path={codeFile}
						value={runtimeCode.data?.code?.files[codeFile] ?? ""}
						readOnly
					/>
				</div>
			) : (
				<div className="canvas-code-file">
					<div className="canvas-code-file-header">
						<code className="canvas-code-file-name">manifest.json</code>
						<div
							ref={saveFooter}
							className="canvas-code-file-actions"
							data-canvas-code-save
						>
							<CanvasDocSaveControls d={d} />
						</div>
					</div>
					{session ? (
						<CanvasCodeEditor
							session={session}
							path={COLLAB_DOC_PATH}
							readOnly={!live}
						/>
					) : (
						<pre
							className="m-0 overflow-auto px-4 py-3 text-xs leading-relaxed"
							data-canvas-app-manifest-readonly
						>
							{gadgetDetail.data?.currentRevision
								? canonicalJsonText(gadgetDetail.data.currentRevision.manifest)
								: ""}
						</pre>
					)}
				</div>
			)}
		</Surface>
	);
}
