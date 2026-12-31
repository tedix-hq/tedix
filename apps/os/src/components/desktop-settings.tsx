/**
 * The desktop-only settings pages: "This Mac" and "Agents". They render only
 * when the Tedix desktop app's `tedixShell` bridge is present — the preload
 * is granted to app-owned views only, so a plain browser never sees them.
 * The view logic lives in the `@/lib/desktop-panel*` modules.
 */
import { computer } from "@/lib/this-computer";
import { LoadError } from "@/components/kumo/alert";
import { Text } from "@/components/kumo/text";
import { AgentsBody } from "./desktop-agents-body";
import { usePanelState } from "./desktop-settings-panel-parts";
import { ThisMacBody } from "./desktop-this-mac";
import { germanCopy } from "@/shared/os-copy-de";

/** Local settings are available only through the Desktop bridge. */
export function DesktopSettingsSections({
	section,
}: {
	section: "this-mac" | "coding-tools";
}) {
	const { api, state, error, retrying, retry } = usePanelState();
	if (!api) return null;
	if (!state && error !== undefined)
		return (
			<LoadError
				title={germanCopy(
					`This ${computer}'s settings couldn't be read`,
					"Die Einstellungen dieses Geräts konnten nicht gelesen werden",
				)}
				error={error}
				onRetry={retry}
				retrying={retrying}
			/>
		);
	if (!state)
		return (
			<Text tone="secondary">
				{germanCopy(
					`Reading this ${computer}…`,
					"Geräteeinstellungen werden gelesen …",
				)}
			</Text>
		);
	if (section === "this-mac")
		return (
			<div className="grid gap-tedix-section">
				<ThisMacBody api={api} state={state} />
			</div>
		);
	return (
		<div className="grid gap-tedix-section">
			<AgentsBody api={api} state={state} />
		</div>
	);
}
