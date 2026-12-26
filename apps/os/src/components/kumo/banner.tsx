import type { ComponentProps } from "react";

import { Alert, type AlertProps } from "./alert";
import { Button } from "./button";
import { Link } from "./link";

const ALERT_VARIANT = {
	default: "info",
	alert: "warning",
	error: "destructive",
	secondary: "default",
} as const;

type BannerProps = Omit<AlertProps, "variant"> & {
	variant?: keyof typeof ALERT_VARIANT;
};

/** A page-level status banner. It shares the inline alert's one layout. */
function Banner({ variant = "default", ...props }: BannerProps) {
	return (
		<Alert data-slot="banner" variant={ALERT_VARIANT[variant]} {...props} />
	);
}

/** `primary` is for the one fix that ends the problem; retries stay quiet. */
function BannerAction({
	href,
	variant = "secondary",
	...props
}: Omit<ComponentProps<typeof Button>, "render" | "size" | "variant"> & {
	href?: string;
	variant?: "primary" | "secondary";
}) {
	return (
		<Button
			data-slot="banner-action"
			size="sm"
			variant={variant === "primary" ? "default" : "outline"}
			render={
				href === undefined ? undefined : (
					<Link
						href={href}
						role="link"
						variant="current"
						className="no-underline!"
					/>
				)
			}
			{...props}
		/>
	);
}

export { Banner, BannerAction, type BannerProps };
