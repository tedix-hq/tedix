import { useQuery } from "@tanstack/react-query";
import {
	MACHINE_GRANT_ATTEMPT_CHECKOUT,
	MACHINE_GRANT_ATTEMPT_PUBLISH,
	type MachineToolGrant,
} from "@tedix/api-contract/schemas/machine-grants";
import { LoadError } from "@/components/kumo/alert";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osQuery } from "@/lib/os-query-options";
import { useTediNames } from "@/lib/use-tedi-names";
import { GrantRow, NewGrantForm } from "./machine-grant-controls";
import { OwnCheckoutSwitches } from "./machine-own-checkout";

/**
 * Standing grants that let a tedi use a tool on a machine without asking
 * each time. Narrow it to one machine (Desktop's "This Mac") or one tedi.
 */
export function MachineGrantsPanel({
	machine,
	tediId,
}: {
	machine?: string;
	tediId?: string;
}) {
	const names = useTediNames();
	const grants = useQuery(
		osQuery.machines.listGrants.queryOptions({
			input: {
				...(machine ? { machine } : {}),
				...(tediId ? { tediId } : {}),
			},
		}),
	);
	const machines = useQuery({
		...osQuery.machines.list.queryOptions(),
		enabled: machine === undefined,
	});
	const machineNames = (machines.data?.machines ?? []).map(
		(entry) => entry.machineName,
	);
	const [ownCheckout, toolGrants] = [true, false].map((own) =>
		(grants.data?.grants ?? []).filter(
			(grant) =>
				grant.tool !== MACHINE_GRANT_ATTEMPT_PUBLISH &&
				(grant.tool === MACHINE_GRANT_ATTEMPT_CHECKOUT) === own,
		),
	) as [MachineToolGrant[], MachineToolGrant[]];
	return (
		<Surface className="grid gap-0 overflow-hidden">
			<div className="grid gap-0.5 border-b border-kumo-hairline px-4 py-3">
				<Text as="h3" role="section" tone="strong" weight="semibold">
					Computer permissions
				</Text>
				<Text as="span" role="label" tone="secondary">
					Choose what a tedi can do on your computer without asking each time.
					Only the computer’s owner can allow this. Each permission ends
					automatically, or you can revoke it early.
				</Text>
			</div>
			{grants.isSuccess ? (
				<OwnCheckoutSwitches
					machine={machine}
					tediId={tediId}
					machines={machineNames}
					names={names}
					grants={ownCheckout}
				/>
			) : null}
			{grants.isPending ? (
				<div className="px-4 py-2.5">
					<ListSkeleton rows={2} rowClassName="h-10" />
				</div>
			) : grants.isError ? (
				<LoadError
					title="Couldn’t load computer permissions"
					error={grants.error}
					onRetry={() => void grants.refetch()}
					retrying={grants.isFetching}
				/>
			) : toolGrants.length === 0 ? (
				<Text className="px-4 py-2.5" role="label" tone="secondary">
					No permissions yet.
				</Text>
			) : (
				<ul className="grid">
					{Array.from(
						Map.groupBy(
							toolGrants,
							(grant) => grant.assignmentId ?? grant.grantId,
						),
						([id, members]) => {
							const grant = members[0]!;
							return (
								<GrantRow
									key={id}
									grant={grant}
									members={grant.assignmentId ? members : undefined}
									tediName={names[grant.tediId] ?? "A tedi"}
								/>
							);
						},
					)}
				</ul>
			)}
			<NewGrantForm machine={machine} tediId={tediId} machines={machineNames} />
		</Surface>
	);
}
