import { Banner as KumoBanner } from "@cloudflare/kumo/components/banner";
import type { ComponentProps } from "react";

import { cn } from "../../lib/utils";

type BannerProps = ComponentProps<typeof KumoBanner>;

function Banner({ className, ...props }: BannerProps) {
	return (
		<KumoBanner
			data-slot="banner"
			className={cn(
				"min-w-0 flex-wrap gap-2 wrap-anywhere [&>div>div:first-child]:min-w-0",
				className,
			)}
			{...props}
		/>
	);
}

function BannerAction({
	className,
	...props
}: ComponentProps<typeof KumoBanner.Action>) {
	return (
		<KumoBanner.Action
			data-slot="banner-action"
			className={cn("shrink-0 max-sm:min-h-11 coarse:min-h-11", className)}
			{...props}
		/>
	);
}

export { Banner, BannerAction, type BannerProps };
