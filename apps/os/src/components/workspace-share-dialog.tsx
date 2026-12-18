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
import { TooltipProvider } from "@/components/kumo/tooltip";
import { canvasGadgetDetailQueryOptions } from "@/lib/query-options/workspace-apps";
import { outputDetailQueryOptions } from "@/lib/query-options/workspaces";
import { WorkspaceAccess } from "./workspace-access-panel";
import { ItemLinks, type WorkspaceShareItem } from "./workspace-item-access";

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
	const itemNoun =
		item?.type === "gadget"
			? "app"
			: output.data?.output.kind === "document"
				? "doc"
				: "file";
	const itemName =
		item?.type === "gadget"
			? gadget.data?.gadget.name
			: output.data?.output.title;
	const title =
		scope === "item" && item
			? itemName
				? `Share “${itemName}”`
				: `Share this ${itemNoun}`
			: `Share “${props.workspaceName}”`;

	return (
		<TooltipProvider>
			<Dialog open={props.open} onOpenChange={props.onOpenChange}>
				<DialogContent data-share-dialog finalFocus={props.opener}>
					<DialogHeader>
						<DialogTitle>{title}</DialogTitle>
						<DialogDescription>
							Invite people or share a link.
						</DialogDescription>
					</DialogHeader>
					<DialogBody className="space-y-4 pb-4 sm:pb-5">
						{item ? (
							<SegmentedControl
								ariaLabel="What to share"
								fill
								value={scope}
								onValueChange={setScope}
								options={[
									{ value: "workspace", label: "This workspace" },
									{ value: "item", label: `This ${itemNoun}` },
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
