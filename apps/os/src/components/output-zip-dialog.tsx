import {
	OS_OUTPUT_ZIP_FILE_LIMIT,
	OS_OUTPUT_ZIP_MIB_LIMIT,
	type OutputZipSelection,
} from "@tedix/api-contract/schemas/os-output-bulk";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { useOutputZip } from "@/lib/use-output-zip";
import { germanCopy } from "@/shared/os-copy-de";

export function OutputZipDialog({
	open,
	onOpenChange,
	selection,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	selection: OutputZipSelection;
}) {
	const zip = useOutputZip();
	return (
		<ConfirmDialog
			open={open}
			onOpenChange={(next) => {
				if (!next) zip.reset();
				onOpenChange(next);
			}}
			title={
				selection.folderPath
					? germanCopy(
							`Download folder “${selection.folderPath}”`,
							`Ordner „${selection.folderPath}“ herunterladen`,
						)
					: germanCopy(
							"Download selected files",
							"Ausgewählte Dateien herunterladen",
						)
			}
			description={germanCopy(
				`The ZIP saves documents as Word (.docx), sheets as Excel (.xlsx), slides as PowerPoint (.pptx), videos as MP4 and uploads in their original format. Chats, tasks and version history are not included. Up to ${OS_OUTPUT_ZIP_FILE_LIMIT} files and ${OS_OUTPUT_ZIP_MIB_LIMIT} MiB of file content.`,
				`Das ZIP enthält Dokumente als Word (.docx), Tabellen als Excel (.xlsx), Folien als PowerPoint (.pptx), Videos als MP4 und hochgeladene Dateien im Originalformat. Chats, Aufgaben und Versionsverläufe sind nicht enthalten. Bis zu ${OS_OUTPUT_ZIP_FILE_LIMIT} Dateien und ${OS_OUTPUT_ZIP_MIB_LIMIT} MiB Dateiinhalt.`,
			)}
			confirmLabel={germanCopy("Download ZIP", "ZIP herunterladen")}
			pendingLabel={germanCopy("Preparing ZIP…", "ZIP wird vorbereitet…")}
			isPending={zip.isPending}
			error={zip.error}
			onConfirm={() =>
				zip.mutate(selection, { onSuccess: () => onOpenChange(false) })
			}
		/>
	);
}
