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
	/** The header shows Catch up only while something is new. */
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
					aria-label={germanCopy("Side panel", "Seitenleiste")}
					aria-pressed={reading.sidePanel.open}
					title={germanCopy("Side panel (⌥⌘B)", "Seitenleiste (⌥⌘B)")}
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
							aria-label={germanCopy("Chat actions", "Chat-Aktionen")}
							// Cmd or Ctrl+F looks for it, and Find hands focus back here.
							data-chat-find-trigger={showDetails || undefined}
							size="icon-sm"
							variant="ghost"
						/>
					}
				>
					<DotsThree aria-hidden />
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					{catchUp ? (
						<DropdownMenuItem onClick={() => setTimeout(openCatchUp)}>
							<Notebook aria-hidden />
							{germanCopy("Catch up", "Zusammenfassung")}
						</DropdownMenuItem>
					) : null}
					{reading ? (
						<>
							{showDetails ? (
								<DropdownMenuItem onClick={() => reading.setFindOpen(true)}>
									<MagnifyingGlass aria-hidden />
									{germanCopy("Find in chat", "Im Chat suchen")}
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
									{reading.detailsOpen
										? germanCopy("Close chat details", "Chatdetails schließen")
										: germanCopy("Chat details", "Chatdetails")}
								</DropdownMenuItem>
							) : null}
							{/* Both widths are the same on a phone. */}
							{phone ? null : (
								<DropdownMenuRadioGroup
									value={reading.wide ? "wide" : "standard"}
									onValueChange={(value) => reading.setWide(value === "wide")}
								>
									<DropdownMenuRadioItem value="standard">
										{germanCopy("Standard reading width", "Normale Lesebreite")}
										<DropdownMenuRadioItemIndicator />
									</DropdownMenuRadioItem>
									<DropdownMenuRadioItem value="wide">
										{germanCopy("Wide reading width", "Breite Leseansicht")}
										<DropdownMenuRadioItemIndicator />
									</DropdownMenuRadioItem>
								</DropdownMenuRadioGroup>
							)}
							{reading.onResumeSideChat ? (
								<DropdownMenuItem onClick={reading.onResumeSideChat}>
									{germanCopy("Resume side chat", "Nebenchat fortsetzen")}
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
import { germanCopy } from "@/shared/os-copy-de";
