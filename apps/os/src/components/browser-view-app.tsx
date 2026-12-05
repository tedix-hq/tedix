import type { GuestBrowserView } from "@tedix/api-contract/schemas/tedi-guest-turn";
import {
	Card,
	CardAction,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Link } from "@/components/kumo/link";

export const BROWSER_VIEW_ENTRY = "tedix:app/browser-view";

export function BrowserViewApp({ view }: { view: GuestBrowserView }) {
	return (
		<Card>
			<CardHeader>
				<CardTitle>{view.host}</CardTitle>
				<CardAction>
					<Link href={view.url} target="_blank" rel="noopener noreferrer">
						Open live view
					</Link>
				</CardAction>
			</CardHeader>
			<CardContent>
				<iframe
					className="aspect-video w-full rounded-md border-0"
					src={view.url}
					title={`Live browser view of ${view.host}`}
					referrerPolicy="no-referrer"
					sandbox="allow-scripts allow-same-origin"
				/>
			</CardContent>
		</Card>
	);
}
