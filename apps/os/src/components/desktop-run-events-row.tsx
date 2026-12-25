import { useQuery } from "@tanstack/react-query";
import { SettingsRow } from "@/components/kumo/settings-row";
import { useCanManageConnections } from "@/lib/connections-permissions";
import type {
	DesktopShellApi,
	PanelState,
	RunEventAddress,
} from "@/lib/desktop-shell";
import { osQuery } from "@/lib/os-query-options";
import {
	connectionProvidersQueryOptions,
	connectionsOverviewQueryOptions,
} from "@/lib/query-options/connections";
import {
	providerForServer,
	runEventConnection,
	runEventDelivery,
	type RunEventState,
} from "@/lib/run-events";
import {
	FailNote,
	PanelButton,
	toneClass,
} from "./desktop-settings-panel-parts";

/**
 * Finished-run notices for an app on this Mac. Signing in and receiving a run
 * are separate facts: each has its own line, and neither implies the other.
 */
export function RunEventsRow(props: {
	api: DesktopShellApi;
	state: PanelState;
	toolId: string;
	name: string;
}) {
	const source = props.state.setup.runEvents?.[props.toolId];
	return source ? <RunEvents {...props} source={source} /> : null;
}

function RunEvents({
	api,
	state,
	toolId,
	name,
	source,
}: Parameters<typeof RunEventsRow>[0] & { source: RunEventAddress }) {
	const canManage = useCanManageConnections();
	// Approval finishes in the browser, so read again on the way back.
	const fresh = {
		enabled: canManage && Boolean(source.address),
		refetchOnWindowFocus: "always",
	} as const;
	const providers = useQuery({
		...connectionProvidersQueryOptions(),
		...fresh,
	});
	const provider = source.address
		? providerForServer(providers.data?.data ?? [], source.address)
		: undefined;
	const accounts = useQuery({
		...connectionsOverviewQueryOptions({
			scope: "organization",
			providerId: provider?.appId,
		}),
		...fresh,
		enabled: Boolean(provider),
	});
	const triggers = useQuery({
		...osQuery.providerEvents.list.queryOptions({ input: {} }),
		...fresh,
		enabled: Boolean(provider),
	});

	const step = state.setup.steps[`follow-runs:${toolId}`];
	const unread = (query: { isError: boolean }): RunEventState =>
		query.isError
			? { text: "could not be checked", warn: true }
			: { text: "checking…" };
	// Without an address nothing was looked up, so an earlier setup may exist.
	const unchecked: RunEventState = {
		text: `not checked, because ${name} gave no address`,
	};
	const connection: RunEventState = !source.address
		? unchecked
		: !providers.data
			? unread(providers)
			: !provider
				? { text: "not connected" }
				: accounts.data
					? runEventConnection(accounts.data.rows)
					: unread(accounts);
	const delivery: RunEventState = !source.address
		? unchecked
		: !providers.data
			? unread(providers)
			: provider && !triggers.data
				? unread(triggers)
				: runEventDelivery(
						triggers.data ?? [],
						provider?.appId ?? "",
						source.event,
					);
	return (
		<SettingsRow
			className="items-start sm:items-start"
			description={
				canManage ? (
					<div className="text-kumo-subtle">
						<div className={toneClass(connection.warn ? "warn" : undefined)}>
							Connection: {connection.text}
						</div>
						<div className={toneClass(delivery.warn ? "warn" : undefined)}>
							Delivery: {delivery.text}
						</div>
						{step?.working || step?.done ? (
							<div role="status">
								{step.working ?? (connection.done ? null : step.done)}
							</div>
						) : null}
						{!step?.error && source.problem ? (
							<div>{source.problem}</div>
						) : null}
						<FailNote api={api} details={step?.details} error={step?.error} />
					</div>
				) : (
					`Ask an organization admin to connect ${name} so Tedix can follow finished runs.`
				)
			}
			title="Run finished"
		>
			{canManage && !connection.done ? (
				<PanelButton
					api={api}
					desc={{
						label: provider ? "Connect" : "Set up",
						kind: "plain",
						command: { type: "setup", action: "follow-runs", id: toolId },
						pending: "Opening…",
						disabled: Boolean(step?.working),
					}}
				/>
			) : null}
		</SettingsRow>
	);
}
