import { DotsThree } from "@phosphor-icons/react";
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

export function ChatActionsMenu({ children }: { children?: ReactNode }) {
	const reading = useContext(ChatReadingContext);
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						aria-label="Conversation actions"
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
	);
}
