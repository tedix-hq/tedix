import { CaretDown } from "@phosphor-icons/react";
import type { AppRuntimeExportFormat } from "@tedix/api-contract/schemas/os-app-runtime";
import { Fragment } from "react";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import type { DriveSaveTarget } from "@/components/save-to-drive";

export function CanvasWorkpieceExportMenu({
	formats,
	busy,
	onExport,
	driveTargets = [],
	onSaveToDrive,
}: {
	formats: readonly AppRuntimeExportFormat[];
	busy: boolean;
	onExport: (format: AppRuntimeExportFormat) => void;
	/** The person's own connected drives; each gets its own group of formats. */
	driveTargets?: readonly DriveSaveTarget[];
	onSaveToDrive?: (
		format: AppRuntimeExportFormat,
		target: DriveSaveTarget,
	) => void;
}) {
	const drives = onSaveToDrive ? driveTargets : [];
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				disabled={busy}
				render={<Button size="sm" variant="outline" />}
			>
				Export
				<CaretDown aria-hidden size={12} />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				<DropdownMenuGroup>
					{drives.length ? (
						<DropdownMenuLabel>Download</DropdownMenuLabel>
					) : null}
					{formats.map((format) => (
						<DropdownMenuItem
							key={format.name}
							onClick={() => onExport(format)}
						>
							{format.name}
						</DropdownMenuItem>
					))}
				</DropdownMenuGroup>
				{drives.map((target) => (
					<Fragment key={target.connectionInstanceId}>
						<DropdownMenuSeparator />
						<DropdownMenuGroup>
							<DropdownMenuLabel>{target.label}</DropdownMenuLabel>
							{formats.map((format) => (
								<DropdownMenuItem
									key={format.name}
									onClick={() => onSaveToDrive?.(format, target)}
								>
									{format.name}
								</DropdownMenuItem>
							))}
						</DropdownMenuGroup>
					</Fragment>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
