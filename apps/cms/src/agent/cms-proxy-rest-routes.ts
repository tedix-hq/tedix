import { ADMIN_REST_ROUTES } from "./cms-proxy-admin-rest-routes";
import { BYLINE_REST_ROUTES } from "./cms-proxy-byline-rest-routes";
import {
	CONTENT_REST_ROUTES,
	REVISION_REST_ROUTES,
} from "./cms-proxy-content-rest-routes";
import { MEDIA_REST_ROUTES } from "./cms-proxy-media-rest-routes";
import { REDIRECT_REST_ROUTES } from "./cms-proxy-redirect-rest-routes";
import type { RestRoute } from "./cms-proxy-rest-types";
import {
	SCHEMA_REST_ROUTES,
	SECTION_REST_ROUTES,
} from "./cms-proxy-schema-rest-routes";
import {
	MENU_REST_ROUTES,
	SITE_REST_ROUTES,
} from "./cms-proxy-site-rest-routes";

export const REST_ROUTES: Record<string, RestRoute> = {
	...CONTENT_REST_ROUTES,
	...SECTION_REST_ROUTES,
	...REDIRECT_REST_ROUTES,
	...SCHEMA_REST_ROUTES,
	...MEDIA_REST_ROUTES,
	...SITE_REST_ROUTES,
	...BYLINE_REST_ROUTES,
	...MENU_REST_ROUTES,
	...REVISION_REST_ROUTES,
	...ADMIN_REST_ROUTES,
};
