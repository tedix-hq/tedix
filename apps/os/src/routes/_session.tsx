import { createFileRoute, Outlet } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { STARTED_ELSEWHERE_ERROR } from "@tedix/auth/session-broker";
import { SessionBoundary } from "@/components/session-boundary";
import { OutputArchiveConfirmationProvider } from "@/components/output-archive-confirmation";

const BrokerLoginPage = lazy(() =>
	import("@/account/account-login").then((module) => ({
		default: module.BrokerLoginPage,
	})),
);

const SignInStartedElsewhere = lazy(() =>
	import("@/account/account-login").then((module) => ({
		default: module.SignInStartedElsewhere,
	})),
);

const InstalledAppSupport = lazy(() =>
	import("@/components/installed-app-support").then((module) => ({
		default: module.InstalledAppSupport,
	})),
);

const LiveQueryUpdates = lazy(() =>
	import("@/components/live-query-updates").then((module) => ({
		default: module.LiveQueryUpdates,
	})),
);

export const Route = createFileRoute("/_session")({
	component: ProductSessionLayout,
});

function ProductSessionLayout() {
	return (
		<SessionBoundary
			renderLogin={(brokerPrefix) => (
				<Suspense fallback={null}>
					{new URL(window.location.href).searchParams.get("error") ===
					STARTED_ELSEWHERE_ERROR ? (
						<SignInStartedElsewhere />
					) : (
						<BrokerLoginPage brokerPrefix={brokerPrefix} />
					)}
				</Suspense>
			)}
		>
			<OutputArchiveConfirmationProvider>
				<Outlet />
			</OutputArchiveConfirmationProvider>
			{/* After the page: the install notice and icon badge never hold up
			    first paint. */}
			<Suspense fallback={null}>
				<InstalledAppSupport />
				<LiveQueryUpdates />
			</Suspense>
		</SessionBoundary>
	);
}
