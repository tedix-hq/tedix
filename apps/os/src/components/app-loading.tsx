import type { CSSProperties } from "react";
import { LoadingArea } from "@/components/loading-area";
import { type OsThemeMode, useWorkspaceGadgetTheme } from "@/lib/theme";

/** What an app shows while it starts: a centered spinner, not a grey block. */
export function AppLoading({
	className,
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
}: {
	workspaceId: string;
	colorMode?: OsThemeMode;
}) {
	const { mode } = useWorkspaceGadgetTheme(workspaceId);
	return (
		<div
			data-mode={colorMode ?? mode}
			className="flex h-full min-h-40 flex-1 bg-(--background)"
		>
			<AppLoading className="flex-1" label="Opening editor" />
		</div>
	);
}
