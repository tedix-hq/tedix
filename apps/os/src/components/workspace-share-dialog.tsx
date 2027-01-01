import { useQuery } from "@tanstack/react-query";
import { useState, type RefObject } from "react";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { germanCopy } from "@/shared/os-copy-de";
import { TooltipProvider } from "@/components/kumo/tooltip";
import { canvasGadgetDetailQueryOptions } from "@/lib/query-options/workspace-apps";
import { outputDetailQueryOptions } from "@/lib/query-options/workspaces";
import { WorkspaceAccess } from "./workspace-access-panel";
import {
	ItemLinks,
	germanNoun,
	type WorkspaceShareItem,
} from "./workspace-item-access";

type Scope = "workspace" | "item";

export function WorkspaceShareDialog(props: {
	workspaceId: string;
	workspaceName: string;
	/** Private workspaces cannot have a no-sign-in link. */
	visibility?: "org" | "private";
	item?: WorkspaceShareItem;
	/** What the dialog opens on: the item when its own Share was pressed. */
	initialScope?: Scope;
	open: boolean;
	opener?: RefObject<HTMLElement | null>;
	onOpenChange: (open: boolean) => void;
}) {
	const item = props.item;
	const [scope, setScope] = useState<Scope>(
		props.initialScope === "item" && item ? "item" : "workspace",
	);
	const gadget = useQuery({
		...canvasGadgetDetailQueryOptions(props.workspaceId, item?.id ?? ""),
		enabled: props.open && item?.type === "gadget",
	});
	const output = useQuery({
		...outputDetailQueryOptions(item?.id ?? ""),
		enabled: props.open && item?.type === "output",
	});
	const content = output.data?.currentRevision.content;
	const itemNoun =
		item?.type === "gadget"
			? "app"
			: content?.kind === "document" && !content.file
				? "doc"
				: "file";
	const itemName =
		item?.type === "gadget"
			? gadget.data?.gadget.name
			: output.data?.output.title;
	const sharingItem = scope === "item" && Boolean(item);

	return (
		<TooltipProvider>
			<Dialog
				open={props.open}
				onOpenChange={props.onOpenChange}
				onOpenChangeComplete={(open) => {
					if (!open)
						setScope(
							props.initialScope === "item" && item ? "item" : "workspace",
						);
				}}
			>
				<DialogContent data-share-dialog finalFocus={props.opener}>
					<DialogHeader>
						<DialogTitle>
							{sharingItem
								? germanCopy(
										`Share this ${itemNoun}`,
										`Diese ${germanNoun(itemNoun)} teilen`,
									)
								: germanCopy("Share workspace", "Arbeitsbereich teilen")}
						</DialogTitle>
						<DialogDescription className="wrap-anywhere">
							{sharingItem && itemName ? `${itemName} · ` : null}
							{props.workspaceName}
						</DialogDescription>
					</DialogHeader>
					<DialogBody className="space-y-4 pb-4 sm:pb-5">
						{item ? (
							<SegmentedControl
								ariaLabel={germanCopy("What to share", "Was teilen")}
								fill
								value={scope}
								onValueChange={setScope}
								options={[
									{
										value: "workspace",
										label: germanCopy("Workspace", "Arbeitsbereich"),
									},
									{
										value: "item",
										label: germanCopy(
											`This ${itemNoun}`,
											`Diese ${germanNoun(itemNoun)}`,
										),
									},
								]}
							/>
						) : null}
						{scope === "item" && item ? (
							<ItemLinks
								workspaceId={props.workspaceId}
								visibility={props.visibility}
								item={item}
								noun={itemNoun}
								onOpenReview={
									item.onOpenReview
										? () => {
												props.onOpenChange(false);
												item.onOpenReview?.();
											}
										: undefined
								}
							/>
						) : (
							<WorkspaceAccess
								workspaceId={props.workspaceId}
								visibility={props.visibility}
							/>
						)}
					</DialogBody>
				</DialogContent>
			</Dialog>
		</TooltipProvider>
	);
}
