import { lazy, Suspense } from "react";
import type { CanvasCodeEditorProps } from "@/components/canvas-editor";
import { LoadingArea } from "@/components/loading-area";

const Editor = lazy(async () => ({
	default: (await import("@/components/canvas-editor")).CanvasCodeEditor,
}));

/** The shared code editor, fetched when code is first shown. */
export function CanvasCodeEditor(props: CanvasCodeEditorProps) {
	return (
		<Suspense fallback={<LoadingArea label="Loading code" />}>
			<Editor {...props} />
		</Suspense>
	);
}
