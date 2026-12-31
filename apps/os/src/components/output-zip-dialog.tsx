import {
	OS_OUTPUT_ZIP_CHAT_LIMIT,
	OS_OUTPUT_ZIP_FILE_LIMIT,
	OS_OUTPUT_ZIP_INVENTORY_NAME,
	OS_OUTPUT_ZIP_MIB_LIMIT,
	type OutputZipSelection,
} from "@tedix/api-contract/schemas/os-output-bulk";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { useOutputZip } from "@/lib/use-output-zip";
import { germanCopy } from "@/shared/os-copy-de";

const inventoryFilename = OS_OUTPUT_ZIP_INVENTORY_NAME;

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
	const workspaceScope = !selection.outputIds && !selection.folderPath;
	return (
		<ConfirmDialog
			open={open}
			onOpenChange={(next) => {
				if (!next) zip.reset();
				onOpenChange(next);
			}}
			title={
				workspaceScope
					? germanCopy("Download workspace", "Arbeitsbereich herunterladen")
					: selection.folderPath
						? germanCopy(
								`Download folder “${selection.folderPath}”`,
								`Ordner „${selection.folderPath}“ herunterladen`,
							)
						: germanCopy(
								"Download selected files",
								"Ausgewählte Dateien herunterladen",
							)
			}
			description={
				workspaceScope
					? germanCopy(
							`Includes files, Markdown chats and CSV tasks you can open. “${inventoryFilename}” lists what’s in the ZIP. Limit: ${OS_OUTPUT_ZIP_FILE_LIMIT} files, ${OS_OUTPUT_ZIP_CHAT_LIMIT} chats and ${OS_OUTPUT_ZIP_MIB_LIMIT} MiB of content.`,
							`Enthält Dateien, Chats als Markdown und Aufgaben als CSV, auf die du Zugriff hast. „${inventoryFilename}“ listet den Inhalt der ZIP-Datei auf. Maximal ${OS_OUTPUT_ZIP_FILE_LIMIT} Dateien, ${OS_OUTPUT_ZIP_CHAT_LIMIT} Chats und ${OS_OUTPUT_ZIP_MIB_LIMIT} MiB Inhalt.`,
						)
					: germanCopy(
							`Word, Excel, PowerPoint, MP4 and original uploads. Excludes chats, tasks and version history. Limit: ${OS_OUTPUT_ZIP_FILE_LIMIT} files, ${OS_OUTPUT_ZIP_MIB_LIMIT} MiB of content.`,
							`Word, Excel, PowerPoint, MP4 und Uploads im Originalformat. Ohne Chats, Aufgaben und Versionsverlauf. Maximal ${OS_OUTPUT_ZIP_FILE_LIMIT} Dateien und ${OS_OUTPUT_ZIP_MIB_LIMIT} MiB Dateiinhalt.`,
						)
			}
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
