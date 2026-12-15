import { LoadError } from "@/components/kumo/alert";
import { useWorkspaceAccess } from "@/hooks/use-workspace-access";
import { ConnectedData } from "./workspace-access-connected-data";
import { InviteSection } from "./workspace-access-invite-section";
import { LinkSection } from "./workspace-access-link-section";
import { PeopleSection } from "./workspace-access-people-section";
import type { WorkspaceAccessProps } from "./workspace-access-types";
import { RemovalConfirm } from "./workspace-share-rows";
import { errorText } from "./workspace-share-text";

export function WorkspaceAccess(props: WorkspaceAccessProps) {
	const {
		sharing,
		publicShares,
		pending,
		remove,
		setPending,
		inviteSection,
		peopleSection,
		linkSection,
	} = useWorkspaceAccess(props);

	return (
		<>
			{sharing.isError ? (
				<LoadError
					title="Can't load sharing"
					error={sharing.error}
					onRetry={() => {
						void sharing.refetch();
					}}
					retrying={sharing.isFetching}
				/>
			) : null}

			<InviteSection {...inviteSection} />
			<PeopleSection {...peopleSection} />

			<ConnectedData sources={publicShares.data?.connectedData ?? []} />

			{pending ? (
				<RemovalConfirm
					pending={pending}
					busy={remove.isPending}
					error={remove.isError ? errorText(remove.error, "") : null}
					onToggleKeep={(userId) =>
						setPending((current) => {
							if (!current) return current;
							const keep = new Set(current.keep);
							if (keep.has(userId)) keep.delete(userId);
							else keep.add(userId);
							return { ...current, keep };
						})
					}
					onCancel={() => setPending(null)}
					onConfirm={() => remove.mutate(pending)}
				/>
			) : null}

			<LinkSection {...linkSection} />
		</>
	);
}
