import "./entity-avatar.css";
import { useState } from "react";
import {
	hostedImageSrcSet,
	hostedImageVariantUrl,
} from "@tedix/api-contract/utils/image-renditions";
import { Avatar } from "@/components/kumo/avatar";
import {
	entityAvatarColors,
	entityAvatarIndex,
	entityGlyph,
	entityInitials,
} from "@/shared/entity-avatar-utils";
import { cn } from "@/components/kumo/cn";

export function EntityAvatar({
	id,
	name,
	kind,
	image,
	role,
	alt,
	imageFit = "cover",
	onImageError,
	className,
}: {
	id: string;
	name: string;
	/** `app` falls back to letters only: an app's name says nothing about its glyph. */
	kind: "workspace" | "tedi" | "person" | "app";
	image?: string | null;
	role?: string | null;
	/** Accessible name; without it the avatar is decoration beside its label. */
	alt?: string;
	/**
	 * `cover` fills the circle with a photo. `contain` sets a brand mark on a
	 * light tile inside the circle, so a transparent or bare glyph stays legible.
	 */
	imageFit?: "cover" | "contain";
	/** Lets a caller with more than one image try the next one. */
	onImageError?: (url: string) => void;
	className?: string;
}) {
	const [failedImage, setFailedImage] = useState<string | null>(null);
	const imageUrl =
		image && /^(?:https?:\/\/|\/|data:image\/|blob:)/i.test(image)
			? image
			: null;
	// Hosted Images URLs get a right-sized variant plus a density srcset;
	// any other URL (legacy, external, blob) keeps its original bytes.
	const imageSrc = imageUrl
		? (hostedImageVariantUrl(imageUrl, 96, imageFit) ?? imageUrl)
		: null;
	const imageSrcSet = imageUrl
		? (hostedImageSrcSet(imageUrl, undefined, imageFit) ?? undefined)
		: undefined;
	const glyph =
		image && !imageUrl && [...image.trim()].length <= 4 ? image.trim() : null;
	const Icon = kind === "app" ? null : entityGlyph(kind, role || name);
	return (
		<Avatar
			aria-hidden={alt ? undefined : "true"}
			role={alt ? "img" : undefined}
			aria-label={alt}
			data-entity-kind={kind}
			data-avatar-palette={entityAvatarIndex(id)}
			className={cn(
				"entity-avatar items-center justify-center overflow-hidden ring-0",
				(kind === "workspace" || kind === "app") && "rounded-lg",
				// A light tile on a light row needs the standard avatar outline to
				// read as a circle at all.
				imageFit === "contain" && "ring ring-kumo-line",
				className,
			)}
			style={entityAvatarColors(id)}
		>
			{imageUrl && failedImage !== imageUrl ? (
				<img
					src={imageSrc ?? imageUrl}
					srcSet={imageSrcSet}
					alt=""
					data-image-fit={imageFit}
					className={cn(
						"size-full rounded-[inherit]",
						imageFit === "contain"
							? "bg-white object-contain p-1"
							: "object-cover",
					)}
					onError={() => {
						setFailedImage(imageUrl);
						onImageError?.(imageUrl);
					}}
				/>
			) : glyph ? (
				glyph
			) : Icon ? (
				<Icon className="size-3/5" weight="regular" />
			) : (
				<span className="font-medium type-tedix-label">
					{entityInitials(name)}
				</span>
			)}
		</Avatar>
	);
}
