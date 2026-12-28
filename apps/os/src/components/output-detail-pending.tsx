import { Link } from "@tanstack/react-router";
import { PageBack } from "@/components/kumo/page";
import { DetailLayout } from "@/components/kumo/page-shell";

export function OutputDetailBack() {
	return <PageBack render={<Link to="/outputs" />}>All files</PageBack>;
}

export function OutputDetailPending() {
	return (
		<DetailLayout
			className="output-detail-reading"
			back={<OutputDetailBack />}
			isPending
		/>
	);
}
