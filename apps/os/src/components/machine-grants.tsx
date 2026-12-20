import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osQuery } from "@/lib/os-query-options";
import { useTediNames } from "@/lib/use-tedi-names";
import { GrantRow, NewGrantForm } from "./machine-grant-controls";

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
	return (
		<Surface className="grid gap-0 overflow-hidden">
			<div className="grid gap-0.5 border-b border-kumo-hairline px-4 py-3">
				<Text as="h3" role="section">
					Machine grants
				</Text>
				<Text as="span" role="label" tone="secondary">
					Choose a tedi and the checks or tools it can use on your computer.
					Only the computer’s owner can grant access. Each grant ends
					automatically or you can revoke it early.
				</Text>
			</div>
			{grants.isPending ? (
				<div className="px-4 py-2.5">
					<ListSkeleton rows={2} rowClassName="h-10" />
				</div>
			) : grants.isError ? (
				<LoadError
					title="Machine grants are unavailable"
					error={grants.error}
					onRetry={() => void grants.refetch()}
					retrying={grants.isFetching}
				/>
			) : grants.data.grants.length === 0 ? (
				<Text className="px-4 py-2.5" role="label" tone="secondary">
					No active grants.
				</Text>
			) : (
				<ul className="grid">
					{Array.from(
						Map.groupBy(
							grants.data.grants,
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
			<NewGrantForm
				machine={machine}
				tediId={tediId}
				machines={(machines.data?.machines ?? []).map(
					(entry) => entry.machineName,
				)}
			/>
		</Surface>
	);
}
