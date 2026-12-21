import {
	BarList,
	DataTable,
	KeyValuePanel,
	StatusTimeline,
} from "./catalog-dashboard-details";
import { Divider, Section, SectionHeader } from "./catalog-dashboard-layout";
import {
	DataChart,
	MetricCard,
	MetricTrend,
	StatGrid,
} from "./catalog-dashboard-metrics";

// Registration order also determines the order in the generated catalog prompt.
export const dashboardComponents = {
	Section,
	Divider,
	SectionHeader,
	MetricCard,
	MetricTrend,
	DataTable,
	DataChart,
	StatGrid,
	KeyValuePanel,
	BarList,
	StatusTimeline,
};
