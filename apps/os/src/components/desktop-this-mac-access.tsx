import { computer } from "@/lib/this-computer";
import { SettingsRow } from "@/components/kumo/settings-row";
import type { DesktopShellApi, PanelState } from "@/lib/desktop-shell";
import { absoluteDate, absoluteTime } from "@/lib/time";
import { germanCopy } from "@/shared/os-copy-de";
import {
	PanelGroup,
	PanelItem,
	PanelToggle,
	reportSettingFailure,
} from "./desktop-settings-panel-parts";

/** The Mac's device link: who sees it under Computers and may revoke it. */
function LinkedMacItem({
	state,
	api,
}: {
	state: PanelState;
	api: DesktopShellApi;
}) {
	const linked = state.setup.linkedMac;
	const link = state.setup.steps["link-mac"];
	return (
		<PanelItem
			api={api}
			title={linked ? `Linked as ${linked.name}` : `Link this ${computer}`}
			sub={
				<span role="status">
					{link?.working ??
						link?.error ??
						(linked
							? `Linked on ${absoluteDate(linked.linkedAt)}. ${linked.lastSeenAt ? `Last check-in: ${absoluteTime(linked.lastSeenAt)}.` : "No check-in recorded yet."} Revoke it under Computers in Tedix.`
							: `Let agents in your organization use tools on this ${computer}. You can remove access in Computers.`)}
				</span>
			}
			tone={link?.error ? "warn" : undefined}
			controls={
				linked
					? [
							{
								label: "Computers",
								kind: "quiet",
								command: { type: "openOs", path: "/computers" },
								key: "linked-mac-computers",
							},
						]
					: [
							{
								label: `Link this ${computer}`,
								kind: "plain",
								command: { type: "setup", action: "link-mac" },
								disabled: state.busy || Boolean(link?.working),
								pending: "Linking…",
								key: "link-mac",
							},
						]
			}
		/>
	);
}

/**
 * What the latest Tedix sign-in on this Mac went on without. It shows during
 * the sign-in and after it, whichever button started it and however it ended.
 */
export function SignInLeftOut({
	state,
	api,
}: {
	state: PanelState;
	api: DesktopShellApi;
}) {
	const leftOut = state.setup.signInLeftOut;
	if (!leftOut) return null;
	return (
		<PanelGroup title="Left out of the latest sign-in">
			<PanelItem
				api={api}
				title={`Some permissions you chose are not on this ${computer}`}
				sub={<span role="status">{leftOut}</span>}
				tone="warn"
			/>
		</PanelGroup>
	);
}

export function ThisMacAccess({
	state,
	api,
}: {
	state: PanelState;
	api: DesktopShellApi;
}) {
	const signIn = state.setup.steps["sign-in"];
	const organizations = state.setup.organizationProfiles;
	const accessBusy =
		state.busy ||
		Object.values(state.setup.steps).some((step) => Boolean(step.working));
	const showAccess = state.setup.signedIn && !state.app.localWorkspace;
	// Packaged apps include a local workspace even when signed in to Tedix Cloud.
	const showLink = state.setup.signedIn && state.setup.app.state === "in";
	const shortcut = state.newChatShortcut;
	if (!(
		showLink ||
		showAccess ||
		(organizations && !state.app.localWorkspace) ||
		state.openAtLogin !== undefined ||
		shortcut
	))
		return null;

	return (
		<PanelGroup title="Access and startup">
			{organizations && !state.app.localWorkspace ? (
				<PanelItem
					api={api}
					title={`Organizations on this ${computer}`}
					sub={
						<span role="status">
							{signIn?.working ??
								signIn?.error ??
								(organizations.length
									? organizations.map((org) => org.name).join(", ")
									: "Sign in to receive work from your organization.")}
							{signIn?.done ? (
								<span className="block">{signIn.done}</span>
							) : null}
						</span>
					}
					tone={signIn?.error ? "warn" : undefined}
					controls={[
						{
							label: "Add organization",
							kind: "plain",
							command: { type: "setup", action: "add-organization" },
							disabled: accessBusy || !state.status.cliFound,
							pending: "Waiting for browser…",
							key: "add-organization",
						},
						...(showAccess
							? [
									{
										label: "Change Tedix access",
										kind: "quiet" as const,
										command: {
											type: "setup" as const,
											action: "sign-in" as const,
										},
										disabled: accessBusy,
										pending: "Waiting for browser…",
										key: "change-tedix-access",
									},
								]
							: []),
					]}
				/>
			) : showAccess ? (
				<PanelItem
					api={api}
					title={`Tedix access on this ${computer}`}
					sub={
						<span role="status">
							{signIn?.working
								? `Finish authorizing this ${computer} in your browser…`
								: (signIn?.error ??
									signIn?.done ??
									`Choose which organizations and permissions this ${computer} can use.`)}
						</span>
					}
					tone={signIn?.error ? "warn" : undefined}
					controls={[
						{
							label: "Change Tedix access",
							kind: "plain",
							command: { type: "setup", action: "sign-in" },
							disabled: state.busy || Boolean(signIn?.working),
							pending: "Waiting for browser…",
							key: "change-tedix-access",
						},
					]}
				/>
			) : null}
			{showLink ? <LinkedMacItem api={api} state={state} /> : null}
			{state.openAtLogin !== undefined ? (
				<SettingsRow
					description={`Tedix opens when you sign in so this ${computer} can receive work.`}
					title="Open at Login"
				>
					<PanelToggle
						checked={state.openAtLogin}
						label="Open at Login"
						onChange={(on) =>
							reportSettingFailure(
								api.openAtLogin(on),
								"Could not change Open at Login",
							)
						}
					/>
				</SettingsRow>
			) : null}
			{shortcut ? (
				<SettingsRow
					title={germanCopy("New Chat shortcut", "Tastenkürzel für neuen Chat")}
					description={
						shortcut.status === "active"
							? germanCopy(
									"Opens the input bar even when Tedix is in the background.",
									"Öffnet die Eingabeleiste auch dann, wenn Tedix im Hintergrund läuft.",
								)
							: undefined
					}
				>
					{shortcut.status === "off" ? (
						germanCopy("Off", "Aus")
					) : shortcut.status === "unavailable" ? (
						germanCopy(
							`${shortcut.keys} is unavailable.`,
							`${shortcut.keys} ist nicht verfügbar.`,
						)
					) : (
						<kbd>{shortcut.keys}</kbd>
					)}
				</SettingsRow>
			) : null}
		</PanelGroup>
	);
}
