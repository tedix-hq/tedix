import { formatDateTime } from "@/lib/time";
import type {
	EmbeddedContactCompany,
	EmbeddedContactUser,
} from "@tedix/api-contract/schemas/embedded-contact";

export function widgetPersonLabel(
	person: Pick<EmbeddedContactUser, "name" | "email" | "hostUserId">,
) {
	return person.name || person.email || `User ${person.hostUserId}`;
}

export function widgetBusinessLabel(
	company: Pick<EmbeddedContactCompany, "name" | "externalTenantId">,
) {
	return company.name || `Company ${company.externalTenantId}`;
}

export function widgetContactTime(value: string | null | undefined) {
	return value ? formatDateTime(new Date(value)) : "Not available";
}
