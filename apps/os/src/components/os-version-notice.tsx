import { osToastManager } from "@/components/kumo/toast";
import {
	canReloadUnseen,
	installBackgroundReload,
} from "@/lib/background-reload";
import { saveOpenFiles } from "@/lib/open-frames";
import { installOsVersionChecks } from "@/lib/os-version";
import {
	hasUnsavedOsInput,
	OS_RELOAD_NOTICE_ID as NOTICE_ID,
	trackOsDeparture,
	trackOsInput,
} from "@/lib/reload-safety";

/** What was typed last into an open file is saved first. */
const reload = () => {
	const saving = saveOpenFiles();
	if (saving) void saving.then(() => window.location.reload());
	else window.location.reload();
};

export function installOsVersionNotice(
	isSaving: () => boolean = () => false,
): () => void {
	const stopTracking = trackOsInput(document);
	const stopTrackingDeparture = trackOsDeparture(window);
	// Reload confirmation stays in the toast: a native confirm() blocks the
	// page, and automation driving the browser cannot see or answer it.
	const confirmReload = () => {
		osToastManager.close(NOTICE_ID);
		osToastManager.add({
			id: NOTICE_ID,
			title: "Reload Tedix OS anyway?",
			description: "Drafts and unsaved changes on this page may be lost.",
			variant: "info",
			timeout: 0,
			actions: [
				{
					children: "Reload anyway",
					onClick: reload,
				},
				{
					children: "Cancel",
					onClick: notify,
				},
			],
		});
	};
	let ready = false;
	const notify = () => {
		ready = true;
		osToastManager.close(NOTICE_ID);
		osToastManager.add({
			id: NOTICE_ID,
			title: "A newer version of Tedix is ready",
			description: "Save your work, then reload to get it.",
			variant: "info",
			timeout: 0,
			actions: [
				{
					children: "Reload",
					onClick: () => {
						if (hasUnsavedOsInput(document)) confirmReload();
						else reload();
					},
				},
			],
		});
	};
	const version = installOsVersionChecks({
		buildSha:
			document.querySelector<HTMLMetaElement>('meta[name="tedix-build"]')
				?.content ?? "",
		notify,
	});
	const stopBackgroundReload = installBackgroundReload({
		newerVersion: version.newerVersion,
		mayReload: () => ready && !isSaving() && canReloadUnseen(),
	});
	const onPreloadError = (event: Event & { payload?: unknown }) => {
		// Cancelling resolves Vite's failed import with undefined, which crashes
		// lazyRouteComponent when it reads the export. Keep the import rejected.
		if (event.payload instanceof Error) {
			// TanStack otherwise reloads these errors itself, bypassing our draft,
			// departure and loop guards. Keep the original error and asset URL,
			// but let only OS recovery own the reload.
			event.payload.message = `OS asset preload failed: ${event.payload.message}`;
		}
		// Do not reload here: pointing at a menu entry loads its page early, and
		// a reload then returns to the current page and loses the click. The
		// view that really needs the file recovers in OsRouteError.
		void version.check();
	};
	window.addEventListener("vite:preloadError", onPreloadError);
	return () => {
		stopTracking();
		stopTrackingDeparture();
		version.stop();
		stopBackgroundReload();
		window.removeEventListener("vite:preloadError", onPreloadError);
		osToastManager.close(NOTICE_ID);
	};
}
