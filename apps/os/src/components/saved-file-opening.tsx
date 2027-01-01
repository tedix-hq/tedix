import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { useEffect, useState } from "react";
import { EditorOpening } from "@/components/app-loading";
import { Text } from "@/components/kumo/text";
import { SavedOutputContentView } from "@/components/saved-output-content";
import type { OsThemeMode } from "@/lib/theme";

/** An editor that starts sooner than this takes the spinner's place directly. */
const EDITOR_STARTS_SOON_MS = 200;

/**
 * The saved file, to read while its editor starts. It takes no clicks or
 * keys: the editor replaces it, and anything done here would be lost.
 */
export function SavedFileOpening({
	workspaceId,
	outputId,
	content,
	colorMode,
}: {
	workspaceId: string;
	outputId: string;
	content: OsOutputContent;
	colorMode: OsThemeMode;
}) {
	const [slow, setSlow] = useState(false);
	useEffect(() => {
		const timer = setTimeout(() => setSlow(true), EDITOR_STARTS_SOON_MS);
		return () => clearTimeout(timer);
	}, []);
	if (!slow)
		return (
			<EditorOpening
				workspaceId={workspaceId}
				colorMode={colorMode}
				label="Starting the editor…"
			/>
		);
	return (
		<div
			data-mode={colorMode}
			data-saved-file-opening=""
			className="h-full min-h-40 flex-1 overflow-auto bg-(--background)"
		>
			<div
				role="status"
				className="sticky top-0 z-10 border-b border-kumo-line bg-(--background) px-4 py-2"
			>
				<Text as="p" role="body" tone="secondary">
					You can read the saved copy while the editor starts.
				</Text>
			</div>
			<div
				inert
				className={content.kind === "presentation" ? "p-4" : undefined}
			>
				<SavedOutputContentView
					outputId={outputId}
					content={content}
					openingPreview
				/>
			</div>
		</div>
	);
}
