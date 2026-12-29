import { useCanGoBack, useRouter } from "@tanstack/react-router";

/** Goes back one page, or undefined when this page was opened directly. */
export function useBackInApp(): (() => void) | undefined {
	const router = useRouter();
	return useCanGoBack() ? () => router.history.back() : undefined;
}
