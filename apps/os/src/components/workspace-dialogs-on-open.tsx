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

type ArchiveDialog =
	typeof import("@/components/workspace-archive-dialog").WorkspaceArchiveDialog;

type MuteDialog =
	typeof import("@/components/workspace-mute-dialog").WorkspaceMuteDialog;
type InfoDialog =
	typeof import("@/components/workspace-info-dialog").WorkspaceInfoDialog;

/** Choosing how long a workspace stays muted. */
export const WorkspaceMuteDialog = loadedOnOpen<ComponentProps<MuteDialog>>(
	async () => ({
		default: (await import("@/components/workspace-mute-dialog"))
			.WorkspaceMuteDialog,
	}),
);

const LoadedInfoDialog = lazy(async () => ({
	default: (await import("@/components/workspace-info-dialog"))
		.WorkspaceInfoDialog,
}));

/** The facts about a workspace; rendered only while open. */
export function WorkspaceInfoDialog(props: ComponentProps<InfoDialog>) {
	return (
		<Suspense fallback={null}>
			<LoadedInfoDialog {...props} />
		</Suspense>
	);
}

/** Archiving a workspace. */
export const WorkspaceArchiveDialog = loadedOnOpen<
	ComponentProps<ArchiveDialog>
>(async () => ({
	default: (await import("@/components/workspace-archive-dialog"))
		.WorkspaceArchiveDialog,
}));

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
