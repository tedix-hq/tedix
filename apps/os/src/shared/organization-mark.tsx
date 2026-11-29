import { useState } from "react";
import {
	hostedImageSrcSet,
	hostedImageVariantUrl,
} from "@tedix/api-contract/utils/image-renditions";

/**
 * An organization's square mark: its uploaded logo when one loads, otherwise
 * the letter tile. A logo URL that fails to load falls back to the letter
 * instead of leaving a broken image in the chrome.
 */
export function OrganizationMark({
	logoUrl,
	name,
	size = "default",
	className = "",
}: {
	logoUrl?: string | null;
	name: string;
	size?: "default" | "sm";
	className?: string;
}) {
	const [failedUrl, setFailedUrl] = useState<string | null>(null);
	const sizeAttribute = size === "sm" ? "sm" : undefined;

	if (logoUrl && failedUrl !== logoUrl) {
		const pixels = size === "sm" ? 20 : 24;
		return (
			<img
				alt=""
				className={`brand-mark brand-mark-image ${className}`}
				data-size={sizeAttribute}
				decoding="async"
				height={pixels}
				onError={() => setFailedUrl(logoUrl)}
				src={hostedImageVariantUrl(logoUrl, 48, "contain") ?? logoUrl}
				srcSet={hostedImageSrcSet(logoUrl, undefined, "contain") ?? undefined}
				width={pixels}
			/>
		);
	}

	return (
		<span
			aria-hidden="true"
			className={`brand-mark ${className}`}
			data-size={sizeAttribute}
		>
			{name.trim().charAt(0).toUpperCase() || "T"}
		</span>
	);
}
