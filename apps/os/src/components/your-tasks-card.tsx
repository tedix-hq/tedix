import { useQuery } from "@tanstack/react-query";
import { humanHandInStep } from "@tedix/api-contract/schemas/work-item-detail";
import { useContext } from "react";
import { LoadError } from "@/components/kumo/alert";
import {
	LayerCard,
	LayerCardPrimary,
	LayerCardSecondary,
} from "@/components/kumo/layer-card";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { WorkActorOwnerContext } from "@/components/work-actor-avatar";
import { workItemListQueryOptions } from "@/lib/query-options/work";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

/**
 * Accepted tasks a person has to do themselves, and the ones they suggested
 * that still wait for a decision. Absent when there are none.
 */
export function YourTasksCard() {
	const viewerId = useContext(WorkActorOwnerContext);
	const tasks = useQuery({
		...workItemListQueryOptions({
			accountableOwnerId: viewerId,
			disposition: "accepted",
			executorType: "human",
			limit: 10,
		}),
		enabled: Boolean(viewerId),
	});
	// Owners and admins decide on suggestions themselves, under Needs you.
	const isMember = useOsOperationalContext().data?.authority?.role === "member";
	const suggested = useQuery({
		...workItemListQueryOptions({
			accountableOwnerId: viewerId,
			disposition: "proposed",
			limit: 5,
		}),
		enabled: Boolean(viewerId) && isMember,
	});
	const open = [
		...(tasks.data?.data.filter((item) => !item.handedInAt) ?? []),
		...((isMember && suggested.data?.data) || []),
	];
	if (!tasks.isError && open.length === 0) return null;
	return (
		<LayerCard>
			<LayerCardSecondary>
				<Text as="h2" role="label" weight="semibold" tone="strong">
					Your tasks
				</Text>
			</LayerCardSecondary>
			<LayerCardPrimary className="p-0">
				{tasks.isError ? (
					<LoadError
						title="Your tasks could not be loaded"
						error={tasks.error}
						retrying={tasks.isFetching}
						onRetry={tasks.refetch}
					/>
				) : (
					<ul className="m-0 grid list-none divide-y divide-kumo-hairline p-0">
						{open.map((item) => (
							<li key={item.id} className="min-w-0">
								<Link
									href={`/work/items/${item.id}`}
									variant="collection"
									className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 rounded-none px-4 py-2.5"
								>
									<Text
										as="span"
										role="control"
										className="min-w-0 wrap-anywhere"
									>
										{item.title}
									</Text>
									{item.disposition === "proposed" ||
									humanHandInStep(item)?.changes ? (
										<Text as="span" role="label" tone="secondary">
											{item.disposition === "proposed"
												? "Waiting to be accepted"
												: "Sent back for changes"}
										</Text>
									) : null}
								</Link>
							</li>
						))}
					</ul>
				)}
			</LayerCardPrimary>
		</LayerCard>
	);
}
