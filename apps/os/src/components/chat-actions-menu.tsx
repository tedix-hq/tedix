import {
	DotsThree,
	Info,
	MagnifyingGlass,
	Monitor,
	Notebook,
	SidebarSimple,
} from "@phosphor-icons/react";
import { type ReactNode, useContext, useRef } from "react";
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
import { useMediaQuery } from "@/lib/use-media-query";
import { ChatReadingContext } from "./chat-reading-context";

export function ChatActionsMenu({
	catchUp = false,
	children,
	showDetails,
}: {
	/** The header also holds Catch up, which a phone hides for the title. */
	catchUp?: boolean;
	children?: ReactNode;
	showDetails: boolean;
}) {
	const reading = useContext(ChatReadingContext);
	const phone = useMediaQuery("(max-width: 639px)");
	const trigger = useRef<HTMLButtonElement | null>(null);
	const openCatchUp = () =>
		trigger.current
			?.closest(".workspace-chat-header")
			?.querySelector<HTMLElement>("[data-chat-catch-up]")
			?.click();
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
							ref={(node) => {
								trigger.current = node;
								if (showDetails && reading)
									reading.detailsTrigger.current = node;
							}}
							aria-label="Chat actions"
							size="icon-sm"
							variant="ghost"
						/>
					}
				>
					<DotsThree aria-hidden />
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					{phone && catchUp ? (
						<DropdownMenuItem onClick={() => setTimeout(openCatchUp)}>
							<Notebook aria-hidden />
							Catch up
						</DropdownMenuItem>
					) : null}
					{reading ? (
						<>
							{phone && showDetails ? (
								<DropdownMenuItem onClick={() => reading.setFindOpen(true)}>
									<MagnifyingGlass aria-hidden />
									Find in chat
								</DropdownMenuItem>
							) : null}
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
							{/* Both widths are the same on a phone. */}
							{phone ? null : (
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
							)}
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
