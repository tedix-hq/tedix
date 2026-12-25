import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { SettingsRow } from "@/components/kumo/settings-row";
import { osApi } from "@/lib/api";
import { useCanManageConnections } from "@/lib/connections-permissions";
import type {
	DesktopShellApi,
	PanelState,
	RunEventAddress,
} from "@/lib/desktop-shell";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import {
	connectionProvidersQueryOptions,
	connectionsOverviewQueryOptions,
} from "@/lib/query-options/connections";
import { tediNamesQueryOptions } from "@/lib/query-options/tedis";
import {
	providerForServer,
	runEventConnection,
	runEventDelivery,
	runFollowers,
	type RunEventState,
} from "@/lib/run-events";
import {
	FailNote,
	PanelButton,
	toneClass,
} from "./desktop-settings-panel-parts";
import { FollowRunsDialog } from "./desktop-run-events-follow-dialog";

/**
 * Finished-run notices for an app on this Mac: sign in, then choose the tedi
 * that follows them. Signing in and receiving a run are separate facts: each
 * has its own line, and neither implies the other.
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

	const followers = runFollowers(
		triggers.data ?? [],
		provider?.appId ?? "",
		source.event,
	);
	const tedis = useQuery({
		...tediNamesQueryOptions(),
		enabled: canManage && followers.length > 0,
	});
	const current = followers[0];
	const names = followers.map(
		({ tediId }) =>
			tedis.data?.data.find(({ id }) => id === tediId)?.name ?? "the tedi",
	);
	const followerName = [...new Set(names)].join(" and ");
	const [choosing, setChoosing] = useState(false);
	const queryClient = useQueryClient();
	const stop = useMutation({
		mutationFn: async () => {
			for (const { id } of followers)
				await osApi.providerEvents.disable({ id });
		},
		onSettled: () =>
			queryClient.invalidateQueries({
				queryKey: osQuery.providerEvents.key(),
			}),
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
	const connection: ReturnType<typeof runEventConnection> = !source.address
		? unchecked
		: !providers.data
			? unread(providers)
			: !provider
				? { text: "not connected" }
				: accounts.data
					? runEventConnection(
							accounts.data.rows,
							current?.connectionInstanceId,
						)
					: unread(accounts);
	const delivery: RunEventState = !source.address
		? unchecked
		: !providers.data
			? unread(providers)
			: provider && !triggers.data
				? unread(triggers)
				: runEventDelivery(followers, followerName);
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
						{current ? <div>Followed by: {followerName}</div> : null}
						{stop.isError ? (
							<div className={toneClass("bad")} role="alert">
								{errorMessage(stop.error, "Could not stop. Try again.")}
							</div>
						) : null}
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
			<span className="flex flex-wrap items-center gap-1.5 sm:justify-end">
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
				{canManage && provider && connection.accountId && triggers.data ? (
					<>
						<Button
							size="sm"
							variant="outline"
							disabled={stop.isPending}
							onClick={() => setChoosing(true)}
						>
							{current ? "Change tedi" : "Choose tedi"}
						</Button>
						<FollowRunsDialog
							open={choosing}
							onClose={() => setChoosing(false)}
							name={name}
							source={{
								providerId: provider.appId,
								connectionInstanceId: connection.accountId,
								eventName: source.event,
							}}
							currentTediId={current?.tediId}
							stopped={current?.status === "error"}
							currentName={current ? followerName : undefined}
						/>
					</>
				) : null}
				{canManage && current ? (
					<Button
						size="sm"
						variant="ghost"
						loading={stop.isPending}
						disabled={stop.isPending}
						onClick={() => stop.mutate()}
					>
						Stop
					</Button>
				) : null}
			</span>
		</SettingsRow>
	);
}
