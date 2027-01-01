import { useShareCopy } from "@/components/guest-app-copy";
import "./output-views.css";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { ReactNode } from "react";
import { DeckReadView } from "@/components/deck-read-view";
import { RichDocumentView } from "@/components/document-read-view";
import { FileOutputView } from "@/components/file-output-view";
import { LoadingArea } from "@/components/loading-area";
import { VideoOutputView } from "@/components/video-output-view";
import { optionalLazy } from "@/lib/optional-lazy";
import type { StagedOutputMarks } from "@/lib/staged-output-diff";

function SheetOpening() {
	const { t } = useShareCopy();
	return <LoadingArea label={t("share_opening_sheet")} />;
}

function SheetOffline() {
	const { t } = useShareCopy();
	return (
		<p className="p-4 type-tedix-body" role="status">
			{t("share_sheet_offline")}
		</p>
	);
}

const WorkbookView = optionalLazy(
	async () => (await import("./sheet-read-view")).WorkbookView,
	{
		loading: <SheetOpening />,
		offline: <SheetOffline />,
	},
);

type DocumentFile = NonNullable<
	Extract<OsOutputContent, { kind: "document" }>["file"]
>;

export function OutputContentView({
	content,
	onEdit,
	renderFile,
	allowFileEmbeds = !renderFile,
	hideSpeakerNotes,
	stagedMarks,
	passageIndex,
	cellLocation,
	page,
	openingPreview,
}: {
	content: OsOutputContent;
	/** Opens the editor; the deck view binds it to the E key. */
	onEdit?: () => void;
	/**
	 * Shows a document's uploaded file. The default reads it through the
	 * workspace; a share page reads it through its link instead.
	 */
	renderFile?: (file: DocumentFile) => ReactNode;
	allowFileEmbeds?: boolean;
	hideSpeakerNotes?: boolean;
	stagedMarks?: StagedOutputMarks;
	passageIndex?: number;
	cellLocation?: string;
	/** The page a PDF opens at. */
	page?: number;
	openingPreview?: boolean;
}) {
	const { t } = useShareCopy();
	switch (content.kind) {
		case "document":
			return (
				<>
					{content.file ? (
						renderFile ? (
							renderFile(content.file)
						) : allowFileEmbeds ? (
							<FileOutputView {...content.file} page={page} />
						) : (
							<p>{t("share_workspace_file")}</p>
						)
					) : null}
					<RichDocumentView
						content={content}
						onEdit={onEdit}
						allowFileEmbeds={allowFileEmbeds}
						changedBlocks={stagedMarks?.blocks}
						passageIndex={passageIndex}
					/>
				</>
			);
		case "sheet":
			return (
				<WorkbookView
					key={cellLocation}
					content={content}
					changedCells={stagedMarks?.cells}
					cellLocation={cellLocation}
					openingPreview={openingPreview}
				/>
			);
		case "presentation":
			return (
				<DeckReadView
					content={content}
					onEdit={onEdit}
					hideSpeakerNotes={hideSpeakerNotes}
					changedSlides={stagedMarks?.slides}
					passageIndex={passageIndex}
				/>
			);
		case "video":
			return <VideoOutputView content={content} />;
	}
}
