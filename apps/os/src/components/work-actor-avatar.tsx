import { EntityAvatar } from "@/shared/entity-avatar";
import { createContext, useContext } from "react";
import type { WorkActorReference } from "@tedix/api-contract/schemas/os-work-actor";
import { HarnessMark } from "@/assets/harness-marks";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/kumo/avatar";
import {
	PopoverRoot,
	PopoverTrigger,
	PopoverContent,
} from "@/components/kumo/popover";
import { Text } from "@/components/kumo/text";
import { resolveWorkContributor, type ActorDirectory } from "@/lib/work-actor";
import { cn } from "@/lib/utils";
import { useSmallImage } from "@/shared/hosted-image";
import "./work-actor-avatar.css";

export const WorkActorDirectoryContext = createContext<ActorDirectory>(
	new Map(),
);
export const WorkActorOwnerContext = createContext<string | undefined>(
	undefined,
);

function actorInitials(name: string) {
	const initials = name
		.trim()
		.split(/\s+/)
		.slice(0, 2)
		.map((part) => Array.from(part)[0])
		.join("")
		.toUpperCase();
	return initials || "?";
}
function Portrait({
	name,
	image,
	className,
}: {
	name: string;
	image?: string | null;
	className?: string;
}) {
	const glyph =
		image && !/^(?:https?:|\/|data:image\/|blob:)/.test(image) ? image : null;
	const small = useSmallImage(glyph ? null : image);
	return (
		<Avatar className={className} aria-hidden="true">
			{small.src && (
				<AvatarImage
					key={small.src}
					src={small.src}
					alt=""
					onLoadingStatusChange={(status) => {
						if (status === "error") small.onError();
					}}
				/>
			)}
			<AvatarFallback>{glyph ?? actorInitials(name)}</AvatarFallback>
		</Avatar>
	);
}
export function WorkActorAvatar({
	actor,
	name = "Tedix",
	detail,
	className,
}: {
	actor?: WorkActorReference;
	name?: string;
	detail?: string;
	className?: string;
}) {
	const directory = useContext(WorkActorDirectoryContext);
	const resolved = resolveWorkContributor(actor, name, directory);
	return (
		<PopoverRoot>
			<PopoverTrigger
				className={cn("work-actor", className)}
				aria-label={resolved.label}
				title={resolved.label}
			>
				{resolved.harness ? (
					<span className="work-actor-mark" data-harness={resolved.harness}>
						<HarnessMark harness={resolved.harness} />
					</span>
				) : actor?.type === "tedi" ? (
					<EntityAvatar
						id={actor.id ?? "unknown-tedi"}
						name={resolved.name}
						image={resolved.image}
						kind="tedi"
						className="work-actor-portrait"
					/>
				) : (
					<Portrait
						name={resolved.name}
						image={resolved.image}
						className="work-actor-portrait"
					/>
				)}
				{resolved.represented && (
					<Portrait
						name={resolved.represented.name}
						image={resolved.represented.image}
						className="work-actor-badge"
					/>
				)}
			</PopoverTrigger>
			<PopoverContent>
				<Text weight="semibold">{resolved.label}</Text>
				{detail && <Text tone="secondary">{detail}</Text>}
			</PopoverContent>
		</PopoverRoot>
	);
}
