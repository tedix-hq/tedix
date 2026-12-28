import { computer, computers } from "@/lib/this-computer";
import { Laptop } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MachineDevice } from "@tedix/api-contract/schemas/machines";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { PageSection } from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

/** Who linked a Mac and when, in one line. */
export function linkedMacLine(device: MachineDevice, now: number): string {
	const by = device.linkedBy.name?.trim() || "a member";
	const seen = device.lastSeenAt
		? `last seen ${relativeTime(device.lastSeenAt, new Date(now))}`
		: "not seen yet";
	return `Linked by ${by} on ${absoluteTime(device.linkedAt)} · ${seen}`;
}

/**
 * The Macs members linked from the Tedix app. Each is its own device, also
 * when two share a name; the person who linked one, or an owner or admin,
 * can revoke it, after which Tedix refuses its runner.
 */
export function LinkedMacsSection({ now }: { now: number }) {
	const devices = useQuery({
		...osQuery.machines.listDevices.queryOptions(),
		refetchInterval: 60_000,
	});
	const list = devices.data?.devices ?? [];
	if (devices.isSuccess && list.length === 0) return null;
	return (
		<PageSection aria-labelledby="linked-macs-headline">
			<Text
				as="h2"
				role="section"
				weight="semibold"
				tone="strong"
				id="linked-macs-headline"
			>
				Linked {computers}
			</Text>
			{devices.isError ? (
				<LoadError
					title={`Linked ${computers} could not be loaded`}
					error={devices.error}
					retryLabel="Try again"
					retrying={devices.isFetching}
					onRetry={() => devices.refetch()}
				/>
			) : devices.isPending ? (
				<div role="status">
					<Text tone="secondary">Loading linked {computers}…</Text>
				</div>
			) : (
				<Surface className="min-w-0 overflow-hidden rounded-lg">
					<ul className="m-0 list-none p-0" aria-label={`Linked ${computers}`}>
						{list.map((device) => (
							<LinkedMacRow key={device.deviceId} device={device} now={now} />
						))}
					</ul>
				</Surface>
			)}
		</PageSection>
	);
}

function LinkedMacRow({ device, now }: { device: MachineDevice; now: number }) {
	const queryClient = useQueryClient();
	const [confirming, setConfirming] = useState(false);
	const revoke = useMutation({
		mutationFn: () =>
			osApi.machines.revokeDevice({ deviceId: device.deviceId }),
		onSuccess: () => {
			setConfirming(false);
			void queryClient.invalidateQueries({
				queryKey: osQuery.machines.key(),
			});
		},
	});
	const name = sanitizeUntrustedText(device.name);
	return (
		<li
			className="flex min-w-0 items-center gap-3 border-b border-kumo-hairline px-4 py-2.5 last:border-b-0"
			data-linked-mac={device.deviceId}
		>
			<Laptop aria-hidden="true" size={18} className="shrink-0" />
			<div className="grid min-w-0 flex-1 gap-0.5">
				<span className="truncate text-kumo-default type-tedix-body">
					{name}
				</span>
				<span className="text-kumo-subtle type-tedix-caption">
					{sanitizeUntrustedText(linkedMacLine(device, now))}
				</span>
			</div>
			{device.canRevoke ? (
				<Button
					onClick={() => {
						revoke.reset();
						setConfirming(true);
					}}
					size="sm"
					variant="outline"
				>
					Revoke
				</Button>
			) : null}
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title={`Revoke ${name}?`}
				description={`Tedis and team members can no longer ask this ${computer} to read files or run commands until someone links it again in the Tedix app on that ${computer}.`}
				confirmLabel="Revoke"
				pendingLabel="Revoking…"
				destructive
				isPending={revoke.isPending}
				error={revoke.error}
				onConfirm={() => revoke.mutate()}
			/>
		</li>
	);
}
