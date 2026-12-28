import { createFileRoute } from "@tanstack/react-router";
import { GuestChatPage } from "@/components/guest-chat-page";

/** A chat's guest link: outside every session layout, no login prompt. */
export const Route = createFileRoute("/guest-chat")({
	component: GuestChatPage,
});
