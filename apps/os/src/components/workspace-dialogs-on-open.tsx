import {
	type ComponentProps,
	type ComponentType,
	type JSX,
	lazy,
	Suspense,
	useState,
} from "react";

/**
 * A dialog whose code loads the first time it opens. After that it stays
 * mounted, so closing animates and opening again does not wait.
 */
function loadedOnOpen<Props extends { open: boolean }>(
	load: () => Promise<{ default: ComponentType<Props> }>,
) {
	const Dialog = lazy(load);
	return function DialogOnOpen(props: Props) {
		const [opened, setOpened] = useState(props.open);
		if (props.open && !opened) setOpened(true);
		if (!opened) return null;
		return (
			<Suspense fallback={null}>
				<Dialog {...(props as Props & JSX.IntrinsicAttributes)} />
			</Suspense>
		);
	};
}

type ShareDialog =
	typeof import("@/components/workspace-share-dialog").WorkspaceShareDialog;
type FormDialog =
	typeof import("@/components/workspace-form-dialog").WorkspaceFormDialog;

/** Sharing a workspace or one item in it. */
export const WorkspaceShareDialog = loadedOnOpen<ComponentProps<ShareDialog>>(
	async () => ({
		default: (await import("@/components/workspace-share-dialog"))
			.WorkspaceShareDialog,
	}),
);

/** Creating or renaming a workspace. */
export const WorkspaceFormDialog = loadedOnOpen<ComponentProps<FormDialog>>(
	async () => ({
		default: (await import("@/components/workspace-form-dialog"))
			.WorkspaceFormDialog,
	}),
);
