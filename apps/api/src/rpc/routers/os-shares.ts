import { chatsCreate, chatsDecide, chatsGet, chatsStop } from "./share-chat";
import { osShareReviewsRouter } from "./os-share-reviews";
import { sharedFileOpen } from "./shared-file-editor";
import {
	clientShareCreate,
	clientShareList,
	clientSharePreview,
	clientSharePreviewFile,
} from "./share-client";
import { inviteesAdd, inviteesList, inviteesRemove } from "./share-invitees";
import { sharePeopleAdd, sharePeopleRemove } from "./share-people";
import {
	sharesList,
	sharesPreviewChange,
	sharesPreviewRevoke,
	sharesPublicLinks,
	sharesReceived,
} from "./share-link-reads";
import { osSharesOs } from "./share-link-shared";
import {
	sharesCreate,
	sharesCreateProtected,
	sharesDelete,
	sharesRestrict,
	sharesRevoke,
	sharesSetDisabled,
	sharesSetPassword,
	sharesUpdate,
} from "./share-link-writes";

export const osSharesContractRouter = osSharesOs.router({
	reviews: osShareReviewsRouter,
	shares: {
		client: {
			list: clientShareList,
			preview: clientSharePreview,
			previewFile: clientSharePreviewFile,
			create: clientShareCreate,
		},
		chats: {
			get: chatsGet,
			create: chatsCreate,
			stop: chatsStop,
			decide: chatsDecide,
		},
		create: sharesCreate,
		createProtected: sharesCreateProtected,
		setPassword: sharesSetPassword,
		publicLinks: sharesPublicLinks,
		openFile: sharedFileOpen,
		received: sharesReceived,
		list: sharesList,
		update: sharesUpdate,
		previewRevoke: sharesPreviewRevoke,
		previewChange: sharesPreviewChange,
		revoke: sharesRevoke,
		setDisabled: sharesSetDisabled,
		restrict: sharesRestrict,
		delete: sharesDelete,
		people: { add: sharePeopleAdd, remove: sharePeopleRemove },
		invitees: {
			list: inviteesList,
			add: inviteesAdd,
			remove: inviteesRemove,
		},
	},
});
