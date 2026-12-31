import type { CSSProperties } from "react";
import { Loader } from "@/components/kumo/loader";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { type OsThemeMode, useWorkspaceGadgetTheme } from "@/lib/theme";

/**
 * What an app shows while it starts: a centered spinner, not a grey block.
 * It fills a sized parent so the spinner stays where the pane's own loader
 * and the app frame's loader put it; in an unsized parent it is 160px tall.
 */
export function AppLoading({
	className = "h-full min-h-40 flex-1",
	style,
	label = "Loading app",
}: {
	className?: string;
	style?: CSSProperties;
	label?: string;
}) {
	return <LoadingArea className={className} style={style} label={label} />;
}

/** The same surface from file selection through the editor's ready signal. */
export function EditorOpening({
	workspaceId,
	colorMode,
	label = "Loading the file and editor…",
}: {
	workspaceId: string;
	colorMode?: OsThemeMode;
	label?: string;
}) {
	const { mode } = useWorkspaceGadgetTheme(workspaceId);
	return (
		<div
			data-mode={colorMode ?? mode}
			role="status"
			className="flex h-full min-h-40 flex-1 flex-col items-center justify-center gap-3 bg-(--background) p-4 text-center"
		>
			<Loader size="lg" />
			<Text as="p" role="body" tone="secondary">
				{label}
			</Text>
		</div>
	);
}
