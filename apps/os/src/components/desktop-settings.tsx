/**
 * The desktop-only settings pages: "This Mac" and "Agents". They render only
 * when the Tedix desktop app's `tedixShell` bridge is present — the preload
 * is granted to app-owned views only, so a plain browser never sees them.
 * The view logic lives in the `@/lib/desktop-panel*` modules.
 */
import { LoadError } from "@/components/kumo/alert";
import { SettingsSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { AgentsBody } from "./desktop-agents-body";
import { usePanelState } from "./desktop-settings-panel-parts";
import { ThisMacBody } from "./desktop-this-mac";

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
				title="This Mac's settings couldn't be read"
				error={error}
				onRetry={retry}
				retrying={retrying}
			/>
		);
	if (!state) return <Text tone="secondary">Reading this Mac…</Text>;
	if (section === "this-mac")
		return (
			<SettingsSection>
				<ThisMacBody api={api} state={state} />
			</SettingsSection>
		);
	return (
		<SettingsSection>
			<AgentsBody api={api} state={state} />
		</SettingsSection>
	);
}
