import {
	type ErrorComponentProps,
	Link,
	useRouter,
} from "@tanstack/react-router";
import type { ComponentProps } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Empty } from "@/components/kumo/empty";
import { PageBack } from "@/components/kumo/page";
import { DetailLayout } from "@/components/kumo/page-shell";
import { orpcErrorCode } from "@/lib/orpc-error";

export function AppDetailFrame(
	props: Omit<ComponentProps<typeof DetailLayout>, "back">,
) {
	return (
		<DetailLayout
			width="lg"
			className="lg:[--section-rail-inset:3rem]"
			back={<PageBack render={<Link to="/apps" />}>Installed apps</PageBack>}
			{...props}
		/>
	);
}

export function AppDetailPending() {
	return <AppDetailFrame isPending leading={null} />;
}

const appNotFound = (
	<Empty
		appearance="inline"
		title="App not found"
		description="Choose an app from Installed apps."
	/>
);

export function AppDetailNotFound() {
	return <AppDetailFrame error={appNotFound} />;
}

export function AppDetailRouteError({ error, reset }: ErrorComponentProps) {
	const router = useRouter();
	if (orpcErrorCode(error) === "NOT_FOUND") return <AppDetailNotFound />;

	return (
		<AppDetailFrame
			error={
				<LoadError
					title="App is unavailable"
					error={error}
					onRetry={() => {
						reset();
						void router.invalidate();
					}}
				/>
			}
		/>
	);
}
