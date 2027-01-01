import {
	outputsGet,
	outputsHistory,
	outputsLibrary,
	outputsList,
	outputsSourceStatus,
} from "./os-output-reads";
import {
	outputsCreate,
	outputsDuplicate,
	outputsPreviewSheetYearCopy,
	outputsRevise,
} from "./os-output-content-writes";
import {
	outputsArchive,
	outputsMove,
	outputsNameRevision,
	outputsRename,
	outputsRestore,
} from "./os-output-metadata";
import {
	outputsPatch,
	outputsChanges,
	outputsPatchSlides,
	outputsPatchDocument,
	outputsSetSheetRange,
} from "./os-output-edits";
import {
	outputsAddComment,
	outputsDeleteComment,
	outputsListComments,
	outputsResolveComment,
} from "./os-output-comments";
import { outputsExport } from "./os-output-export";
import { outputsDownloadZip } from "./os-output-zip";
import { outputsImage, outputsUploadImage } from "./os-output-images";
import {
	outputsPin,
	outputsSetFolder,
	outputsListFolders,
	outputsPreviewArchivedFolder,
	outputsRenameFolder,
	outputsDeleteFolder,
} from "./os-output-folders";

export const osOutputProcedures = {
	history: outputsHistory,
	list: outputsList,
	sourceStatus: outputsSourceStatus,
	library: outputsLibrary,
	create: outputsCreate,
	get: outputsGet,
	image: outputsImage,
	uploadImage: outputsUploadImage,
	rename: outputsRename,
	nameRevision: outputsNameRevision,
	move: outputsMove,
	pin: outputsPin,
	setFolder: outputsSetFolder,
	listFolders: outputsListFolders,
	previewArchivedFolder: outputsPreviewArchivedFolder,
	renameFolder: outputsRenameFolder,
	deleteFolder: outputsDeleteFolder,
	duplicate: outputsDuplicate,
	previewSheetYearCopy: outputsPreviewSheetYearCopy,
	revise: outputsRevise,
	patch: outputsPatch,
	changes: outputsChanges,
	patchDocument: outputsPatchDocument,
	patchSlides: outputsPatchSlides,
	setSheetRange: outputsSetSheetRange,
	export: outputsExport,
	downloadZip: outputsDownloadZip,
	listComments: outputsListComments,
	addComment: outputsAddComment,
	resolveComment: outputsResolveComment,
	deleteComment: outputsDeleteComment,
	archive: outputsArchive,
	restore: outputsRestore,
};
