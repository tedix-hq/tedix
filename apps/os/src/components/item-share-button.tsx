import { germanCopy } from "@/shared/os-copy-de";
import { useQuery } from "@tanstack/react-query";
import { ShareButton } from "@/components/share-controls";
import { shareStatus } from "@/components/share-status";
import { osSharesQueryOptions } from "@/lib/query-options/workspaces";

/**
 * The Share button of the open file or app. While anyone with the link can
 * open it, the button says so, so a public file is never taken for a private
 * one.
 */
export function ItemShareButton(props: {
	type: "output" | "gadget";
	id: string;
	onClick: () => void;
}) {
	const noun = props.type === "output" ? "file" : "app";
	const shares = useQuery({
		...osSharesQueryOptions({
			resourceType: props.type,
			resourceId: props.id,
		}),
		staleTime: 30_000,
		retry: false,
	});
	const isPublic = shares.data?.items.some(
		(share) =>
			share.access === "anyone_with_link" && shareStatus(share) === "active",
	);
	return (
		<ShareButton
			label={
				isPublic
					? germanCopy("Public link", "Öffentlicher Link")
					: germanCopy(
							`Share this ${noun}`,
							props.type === "output" ? "Datei teilen" : "App teilen",
						)
			}
			isPublic={isPublic}
			title={
				isPublic
					? germanCopy(
							`Anyone with the link can open this ${noun}. Select to change or stop it.`,
							"Alle mit dem Link haben Zugriff. Hier kannst du die Freigabe ändern oder beenden.",
						)
					: undefined
			}
			onClick={props.onClick}
		/>
	);
}
