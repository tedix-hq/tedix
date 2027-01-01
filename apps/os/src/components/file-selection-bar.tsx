import { germanCopy } from "@/shared/os-copy-de";
import { Button } from "@/components/kumo/button";
import { WithTooltip } from "@/components/kumo/tooltip";
import { OutputZipDialog } from "@/components/output-zip-dialog";
import { useState } from "react";
import { cn } from "@/lib/utils";
import type { OutputZipSelection } from "@tedix/api-contract/schemas/os-output-bulk";
import {
	Archive,
	ArrowCounterClockwise,
	ArrowsLeftRight,
	Checks,
	Copy,
	DownloadSimple,
	FolderSimplePlus,
	X,
} from "@phosphor-icons/react";

const controls = {
	editableCopies: {
		get label() {
			return germanCopy(
				"Make editable copies",
				"Bearbeitbare Kopien erstellen",
			);
		},
		icon: Copy,
	},
	selectAll: {
		get label() {
			return germanCopy("Select all shown", "Alle angezeigten auswählen");
		},
		icon: Checks,
	},
	moveFolder: {
		get label() {
			return germanCopy("Move to folder", "In Ordner verschieben");
		},
		icon: FolderSimplePlus,
	},
	moveWorkspace: {
		get label() {
			return germanCopy("Move to workspace", "In Arbeitsbereich verschieben");
		},
		icon: ArrowsLeftRight,
	},
	archive: {
		get label() {
			return germanCopy("Archive", "Archivieren");
		},
		icon: Archive,
	},
	restore: {
		get label() {
			return germanCopy("Restore", "Wiederherstellen");
		},
		icon: ArrowCounterClockwise,
	},
	clear: {
		get label() {
			return germanCopy("Clear selection", "Auswahl aufheben");
		},
		icon: X,
	},
};

export function FileSelectionBar({
	count,
	actions,
	download,
	busy = false,
	className,
}: {
	count: number;
	actions: {
		control: keyof typeof controls;
		run?: () => void;
		hidden?: boolean;
	}[];
	busy?: boolean;
	download?: OutputZipSelection;
	className?: string;
}) {
	const [showDownload, setShowDownload] = useState(false);
	return (
		<div
			role="toolbar"
			aria-label={germanCopy("Selected files", "Ausgewählte Dateien")}
			aria-busy={busy || undefined}
			className={cn(
				"flex min-w-0 flex-wrap items-center rounded-lg bg-kumo-tint ps-2",
				className,
			)}
		>
			<span className="min-w-0 flex-1 truncate type-tedix-label" role="status">
				{count} selected
			</span>
			{download && (
				<>
					<WithTooltip label={germanCopy("Download ZIP", "ZIP herunterladen")}>
						<Button
							aria-label={germanCopy("Download ZIP", "ZIP herunterladen")}
							size="icon-sm"
							variant="ghost"
							disabled={busy || !download.outputIds?.length}
							onClick={() => setShowDownload(true)}
						>
							<DownloadSimple aria-hidden size={16} />
						</Button>
					</WithTooltip>
					<OutputZipDialog
						open={showDownload}
						onOpenChange={setShowDownload}
						selection={download}
					/>
				</>
			)}
			{actions
				.filter(({ hidden }) => !hidden)
				.map(({ control, run }) => {
					const { label, icon: Icon } = controls[control];
					return (
						<WithTooltip key={control} label={label}>
							<Button
								aria-label={label}
								size="icon-sm"
								variant="ghost"
								disabled={busy || !run}
								onClick={run}
							>
								<Icon aria-hidden size={16} />
							</Button>
						</WithTooltip>
					);
				})}
		</div>
	);
}
