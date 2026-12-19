import type { PolicyPack } from "@tedix/api-contract/schemas/control-plane";
import type { ReactNode } from "react";
import { Badge } from "@/components/kumo/badge";
import {
	DataTable,
	RowActionsMenu,
	type TableColumn,
} from "@/components/kumo/data-table";
import { Text } from "@/components/kumo/text";
import { formatCount } from "@/lib/format";
import { absoluteTime, normalizeD1Timestamp, relativeTime } from "@/lib/time";

function PolicyPackIdentity({ pack }: { pack: PolicyPack }) {
	return (
		<span className="grid min-w-0 max-w-md gap-0.5">
			<Text
				as="strong"
				role="body"
				tone="strong"
				weight="medium"
				truncate
				title={pack.name}
			>
				{pack.name}
			</Text>
			{pack.description ? (
				<Text
					as="span"
					role="label"
					tone="secondary"
					truncate
					title={pack.description}
				>
					{pack.description}
				</Text>
			) : null}
		</span>
	);
}

function PolicyPackStatus({ pack }: { pack: PolicyPack }) {
	return pack.status === "active" ? (
		<Badge variant="secondary">Active</Badge>
	) : (
		<Badge variant="outline">Archived</Badge>
	);
}

function PolicyPackOwner({ pack }: { pack: PolicyPack }) {
	return pack.scope === "system" ? "Shared by Tedix" : "This organization";
}

function PolicyPackLastPublished({ pack }: { pack: PolicyPack }) {
	const published = pack.publishedAt ?? pack.updatedAt;
	if (!published) return null;
	const time = normalizeD1Timestamp(published);
	return (
		<time dateTime={time} title={absoluteTime(time)}>
			{relativeTime(time)}
		</time>
	);
}

const policyPackColumns: TableColumn<PolicyPack>[] = [
	{
		header: "Policy pack",
		accessor: (pack) => <PolicyPackIdentity pack={pack} />,
	},
	{ header: "Status", accessor: (pack) => <PolicyPackStatus pack={pack} /> },
	{
		header: "Owner",
		cellClassName: "text-kumo-subtle",
		accessor: (pack) => <PolicyPackOwner pack={pack} />,
	},
	{
		header: "Version",
		align: "right",
		accessor: (pack) => formatCount(pack.version),
	},
	{
		header: "Last published",
		align: "right",
		cellClassName: "text-kumo-subtle",
		accessor: (pack) => <PolicyPackLastPublished pack={pack} />,
	},
];

export function PolicyPacksTable({
	packs,
	hasPacks,
	isLoading,
	rowActions,
}: {
	packs: PolicyPack[];
	hasPacks: boolean;
	isLoading: boolean;
	rowActions: (pack: PolicyPack) => ReactNode;
}) {
	return (
		<DataTable
			data={packs}
			columns={policyPackColumns}
			rowKey="id"
			scrollLabel="Policy packs"
			isLoading={isLoading}
			emptyTitle={hasPacks ? "No matching policy packs" : "No policy packs yet"}
			emptyMessage={
				hasPacks
					? "Try another name."
					: "Choose New policy pack to create the first one."
			}
			rowActions={rowActions}
			rowActionsLabel={(pack) => `More actions for ${pack.name}`}
			collectionItem={(pack) => (
				<li className="flex items-start gap-2 p-3">
					<div className="grid min-w-0 flex-1 gap-2">
						<PolicyPackIdentity pack={pack} />
						<div className="flex flex-wrap items-center gap-2 type-tedix-caption text-kumo-subtle">
							<PolicyPackStatus pack={pack} />
							<span>Version {formatCount(pack.version)}</span>
							<span>
								<PolicyPackOwner pack={pack} />
							</span>
							<PolicyPackLastPublished pack={pack} />
						</div>
					</div>
					<RowActionsMenu label={`More actions for ${pack.name}`}>
						{rowActions(pack)}
					</RowActionsMenu>
				</li>
			)}
		/>
	);
}
