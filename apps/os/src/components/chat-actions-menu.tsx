import { DotsThree, Info, Monitor, SidebarSimple } from "@phosphor-icons/react";
import { type ReactNode, useContext } from "react";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuRadioItemIndicator,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { ChatReadingContext } from "./chat-reading-context";

export function ChatActionsMenu({
	children,
	showDetails,
}: {
	children?: ReactNode;
	showDetails: boolean;
}) {
	const reading = useContext(ChatReadingContext);
	return (
		<>
			{reading?.sidePanel ? (
				<Button
					aria-label="Side panel"
					aria-pressed={reading.sidePanel.open}
					title="Side panel (⌥⌘B)"
					onClick={() => reading.sidePanel?.setOpen(!reading.sidePanel.open)}
					size="icon-sm"
					variant="ghost"
				>
					<SidebarSimple aria-hidden mirrored />
				</Button>
			) : null}
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Button
							ref={showDetails ? reading?.detailsTrigger : undefined}
							aria-label="Chat actions"
							size="icon-sm"
							variant="ghost"
						/>
					}
				>
					<DotsThree aria-hidden />
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					{reading ? (
						<>
							{reading.openBrowser ? (
								<DropdownMenuItem onClick={reading.openBrowser}>
									<Monitor aria-hidden />
									Browser
								</DropdownMenuItem>
							) : null}
							{showDetails ? (
								<DropdownMenuItem
									onClick={() => reading.setDetailsOpen(!reading.detailsOpen)}
								>
									<Info aria-hidden />
									{reading.detailsOpen ? "Close chat details" : "Chat details"}
								</DropdownMenuItem>
							) : null}
							<DropdownMenuRadioGroup
								value={reading.wide ? "wide" : "standard"}
								onValueChange={(value) => reading.setWide(value === "wide")}
							>
								<DropdownMenuRadioItem value="standard">
									Standard reading width
									<DropdownMenuRadioItemIndicator />
								</DropdownMenuRadioItem>
								<DropdownMenuRadioItem value="wide">
									Wide reading width
									<DropdownMenuRadioItemIndicator />
								</DropdownMenuRadioItem>
							</DropdownMenuRadioGroup>
							{reading.onResumeSideChat ? (
								<DropdownMenuItem onClick={reading.onResumeSideChat}>
									Resume side chat
								</DropdownMenuItem>
							) : null}
							{children ? <DropdownMenuSeparator /> : null}
						</>
					) : null}
					{children}
				</DropdownMenuContent>
			</DropdownMenu>
		</>
	);
}
