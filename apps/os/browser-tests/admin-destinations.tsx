import { createRoot } from "react-dom/client";
import { AdminStatusRow } from "../src/components/admin-page";
import { Collection, Page, PageSection } from "../src/components/kumo/page";
import "../src/styles.css";

const dark = new URLSearchParams(location.search).get("theme") === "dark";
document.documentElement.dataset.mode = dark ? "dark" : "light";
document.documentElement.style.colorScheme = dark ? "dark" : "light";

const longDetail =
	"3 of 6 accounts need to be connected again; some accounts were not checked.";
const narrowToken =
	"tenant-org-0000aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff6666";

createRoot(document.getElementById("root")!).render(
	<Page width="xl">
		<PageSection>
			<Collection aria-label="At a glance">
				<AdminStatusRow
					to="/admin/connections"
					title="Connected accounts"
					status={{
						label: "Needs attention",
						variant: "warning",
						detail: longDetail,
					}}
				/>
				<AdminStatusRow
					to="/admin/organization"
					title="Organization"
					status={{
						label: "Active",
						variant: "outline",
						detail: "Example · Your role: owner",
					}}
				/>
				<AdminStatusRow
					to="/admin/billing"
					title="Plan and credits"
					status={{
						label: "Available",
						variant: "success",
						detail: narrowToken,
					}}
				/>
			</Collection>
		</PageSection>
	</Page>,
);
