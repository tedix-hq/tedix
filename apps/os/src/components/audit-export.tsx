import { DownloadSimple } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { AUDIT_EXPORT_TRUNCATED_FILENAME } from "@tedix/api-contract/schemas/audit";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { osApi } from "@/lib/api";
import { type AuditSearch, auditExportFilters } from "@/lib/audit-search";
import { formatCount } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";

type AuditExportFormat = "csv" | "jsonl";

const AUDIT_EXPORT_LABELS: Record<AuditExportFormat, string> = {
	csv: "Spreadsheet (.csv)",
	jsonl: "JSON Lines (.jsonl)",
};

function saveFile(file: File) {
	const url = URL.createObjectURL(file);
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = file.name;
	document.body.append(anchor);
	anchor.click();
	anchor.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

/** Downloads the events matching the applied filters, CSV first. */
export function AuditExportButton({ search }: { search: AuditSearch }) {
	const exportEvents = useMutation({
		mutationFn: (format: AuditExportFormat) =>
			osApi.audit.export({ ...auditExportFilters(search), format }),
		onSuccess: saveFile,
	});
	const truncatedAt = exportEvents.data?.name.match(
		AUDIT_EXPORT_TRUNCATED_FILENAME,
	)?.[1];
	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Button
							variant="outline"
							disabled={exportEvents.isPending}
							aria-busy={exportEvents.isPending || undefined}
						/>
					}
				>
					<DownloadSimple size={14} />
					{exportEvents.isPending ? "Exporting…" : "Export"}
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					{(["csv", "jsonl"] as const).map((format) => (
						<DropdownMenuItem
							key={format}
							disabled={exportEvents.isPending}
							onClick={() => exportEvents.mutate(format)}
						>
							{AUDIT_EXPORT_LABELS[format]}
						</DropdownMenuItem>
					))}
				</DropdownMenuContent>
			</DropdownMenu>
			{truncatedAt ? (
				<span
					className="min-w-0 max-w-full text-kumo-subtle type-tedix-body [overflow-wrap:anywhere]"
					role="status"
				>
					Exported the newest {formatCount(Number(truncatedAt))} events; narrow
					the filters to export the rest.
				</span>
			) : null}
			{exportEvents.isError ? (
				<span
					className="min-w-0 max-w-full text-kumo-danger type-tedix-body [overflow-wrap:anywhere]"
					role="alert"
				>
					{errorMessage(
						exportEvents.error,
						"Audit events could not be exported.",
					)}
				</span>
			) : null}
		</>
	);
}
