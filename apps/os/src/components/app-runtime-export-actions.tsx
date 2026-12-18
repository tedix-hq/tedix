import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { AppRuntimeExportFormat } from "@tedix/api-contract/schemas/os-app-runtime";
import { CanvasWorkpieceExportMenu } from "@/components/canvas-workpiece-export-menu";
import {
	type DriveSaveTarget,
	saveExportToDrive,
	useDriveSaveTargets,
} from "@/components/save-to-drive";
import { requestAppRuntimeExport } from "@/lib/app-runtime-download";

export function AppRuntimeExportActions({
	appName,
	formats,
	children,
}: {
	appName: string;
	formats: readonly AppRuntimeExportFormat[];
	children: ReactNode;
}) {
	const frameHolder = useRef<HTMLDivElement>(null);
	const active = useRef<AbortController | null>(null);
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState(false);
	const driveTargets = useDriveSaveTargets();
	useLayoutEffect(() => () => active.current?.abort(), []);

	async function exportFile(
		format: AppRuntimeExportFormat,
		drive?: DriveSaveTarget,
	) {
		if (active.current) return;
		const proxy = frameHolder.current?.querySelector<HTMLIFrameElement>(
			':scope > [data-app-runtime-frame][data-state="ready"] iframe',
		)?.contentWindow;
		if (!proxy) {
			setFailed(true);
			return;
		}
		const request = new AbortController();
		active.current = request;
		setBusy(true);
		setFailed(false);
		try {
			await requestAppRuntimeExport(
				proxy,
				format,
				appName,
				request.signal,
				drive
					? ({ text, ...file }) =>
							saveExportToDrive(drive, {
								...file,
								content: { encoding: "text", text },
							})
					: undefined,
			);
		} catch {
			if (!request.signal.aborted) setFailed(true);
		} finally {
			active.current = null;
			if (!request.signal.aborted) setBusy(false);
		}
	}

	return (
		<div ref={frameHolder} className="flex min-h-0 min-w-0 flex-1 flex-col">
			<div className="flex items-center justify-end gap-2 px-4 py-2">
				{busy && <span role="status">Preparing file…</span>}
				{failed && (
					<span role="alert">Could not export the file. Try again.</span>
				)}
				<CanvasWorkpieceExportMenu
					formats={formats}
					busy={busy}
					onExport={exportFile}
					driveTargets={driveTargets}
					onSaveToDrive={exportFile}
				/>
			</div>
			{children}
		</div>
	);
}
