import type { ReactNode } from "react";
import { AppLoading } from "@/components/app-loading";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	useAppRuntimeFrameBridge,
	type AppRuntimeBridgeOptions,
} from "./app-runtime-frame-bridge";

export interface AppRuntimeFrameProps extends AppRuntimeBridgeOptions {
	/** Saved content stays readable until the client reports app.ready. */
	loadingContent?: ReactNode;
	overlay?: ReactNode;
	/** Tedix draws this app's view beside the frame, so an empty app page takes no space. */
	hostDrawsView?: boolean;
	/** A view that requires visible content from the host or the app. */
	emptyError?: string;
}

/**
 * Mounts the runtime app through the same-origin proxy and opaque-origin guest
 * used by MCP widgets. App calls reach the host through `onCall`.
 */
export function AppRuntimeFrame({
	loadingContent,
	overlay,
	hostDrawsView = false,
	emptyError,
	...options
}: AppRuntimeFrameProps) {
	const { title, layout = "content" } = options;
	const {
		frameRoot,
		container,
		state,
		presenting,
		contentReady,
		contentEmpty,
		contentHeight,
		retry,
	} = useAppRuntimeFrameBridge(options);
	const missingView = state === "ready" && contentEmpty && !hostDrawsView;

	return (
		<div
			ref={frameRoot}
			hidden={hostDrawsView && contentEmpty && state === "ready"}
			className="relative flex min-h-0 min-w-0 flex-col [&[hidden]]:hidden"
			data-app-runtime-frame
			data-presenting={presenting || undefined}
			data-state={state}
			data-content-ready={contentReady || undefined}
			style={layout === "fill" ? { flex: "1 1 0px" } : undefined}
		>
			{loadingContent && !contentReady && state !== "failed" && loadingContent}
			{state === "loading" && !loadingContent && (
				<AppLoading
					className=""
					style={{
						height: layout === "fill" ? "100%" : contentHeight,
						minHeight: 96,
					}}
				/>
			)}
			{emptyError && (state === "failed" || missingView) ? (
				<LoadError title={emptyError} help={null} onRetry={retry} />
			) : (
				state === "failed" && (
					<Alert variant="warning">
						<AlertTitle>{title} did not start</AlertTitle>
						<AlertDescription>
							The app did not answer in time. Your saved work is not affected.
						</AlertDescription>
						<Button size="sm" variant="secondary" onClick={retry}>
							Try again
						</Button>
					</Alert>
				)
			)}
			{/* The frame loads behind the placeholder, then takes its place. */}
			<div
				ref={container}
				className="relative flex min-h-0 min-w-0 flex-col"
				style={{
					...(layout === "fill" ? { flex: "1 1 0px" } : {}),
					...(state === "ready" && !(emptyError && missingView)
						? {}
						: { display: "none" }),
					...(loadingContent && !contentReady && state !== "failed"
						? { position: "absolute", inset: 0, visibility: "hidden" }
						: {}),
				}}
			>
				{contentReady && state === "ready" && overlay}
			</div>
		</div>
	);
}
