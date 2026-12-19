import { CMS_PROXY_FORM_SCHEMAS } from "./cms-proxy-form-schemas";
import { CMS_PROXY_MENU_SCHEMAS } from "./cms-proxy-menu-schemas";
import { CMS_PROXY_REDIRECT_SCHEMAS } from "./cms-proxy-redirect-schemas";
import { CMS_PROXY_SITE_OVERVIEW_SCHEMA } from "./cms-proxy-site-overview-schema";
import { CMS_PROXY_SITE_SETTINGS_SCHEMAS } from "./cms-proxy-site-settings-schemas";
import { CMS_PROXY_SITE_TRANSFER_SCHEMAS } from "./cms-proxy-site-transfer-schemas";

export const CMS_PROXY_SITE_SCHEMAS = {
	...CMS_PROXY_SITE_TRANSFER_SCHEMAS,
	get_site_overview: CMS_PROXY_SITE_OVERVIEW_SCHEMA,
	...CMS_PROXY_REDIRECT_SCHEMAS,
	...CMS_PROXY_MENU_SCHEMAS,
	...CMS_PROXY_SITE_SETTINGS_SCHEMAS,
	...CMS_PROXY_FORM_SCHEMAS,
} as const;
