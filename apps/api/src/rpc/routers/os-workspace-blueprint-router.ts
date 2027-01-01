import {
	blueprintsAppStarters,
	blueprintsGallery,
	blueprintsGalleryPage,
	blueprintsGalleryStarter,
	blueprintsInstantiateFromGallery,
	blueprintsSetFeatured,
} from "./blueprint-gallery";
import { blueprintsInstantiate } from "./blueprint-materialize";
import { blueprintsExport, blueprintsImport } from "./blueprint-package";
import { blueprintsPreflight } from "./blueprint-preflight";
import { osBlueprintApplyProcedures } from "./os-blueprint-apply";
import { saveWorkspaceBlueprint } from "./os-blueprint-save";
import { osBlueprintLifecycleProcedures } from "./os-resource-lifecycle";
import {
	blueprintsCreate,
	blueprintsGet,
	blueprintsList,
	blueprintsPublish,
	blueprintsRevise,
	blueprintsRevisions,
	blueprintsSetVisibility,
} from "./os-workspace-blueprints";

/** `osWorkspaces.blueprints`, loaded when someone opens or saves a template. */
export const blueprintRouter = {
	saveWorkspace: saveWorkspaceBlueprint,
	...osBlueprintApplyProcedures,
	list: blueprintsList,
	create: blueprintsCreate,
	get: blueprintsGet,
	revisions: blueprintsRevisions,
	revise: blueprintsRevise,
	publish: blueprintsPublish,
	...osBlueprintLifecycleProcedures,
	preflight: blueprintsPreflight,
	instantiate: blueprintsInstantiate,
	export: blueprintsExport,
	import: blueprintsImport,
	setVisibility: blueprintsSetVisibility,
	gallery: blueprintsGallery,
	galleryPage: blueprintsGalleryPage,
	appStarters: blueprintsAppStarters,
	galleryStarter: blueprintsGalleryStarter,
	setFeatured: blueprintsSetFeatured,
	instantiateFromGallery: blueprintsInstantiateFromGallery,
};
