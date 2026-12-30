export type AnnouncementStatus = "scheduled" | "sending" | "sent";

export type AnnouncementListItem = {
	id: string;
	subject: string;
	status: AnnouncementStatus;
	requireAck: boolean;
	senderName: string;
	/** ISO times. `scheduledAt` stays set after a scheduled announcement was sent. */
	scheduledAt: string | null;
	sentAt: string | null;
	createdAt: string;
	recipientCount: number;
	readCount: number;
	acknowledgedCount: number;
};

export type AnnouncementRecipient = {
	userId: string;
	name: string;
	email: string;
	/** Opened in the web app or in a mail app, or confirmed. */
	read: boolean;
	acknowledgedAt: string | null;
};

export type AnnouncementDetail = AnnouncementListItem & {
	/** Plain text. */
	body: string;
	recipients: AnnouncementRecipient[];
};

/** A sent announcement the signed-in user has not closed or confirmed yet. */
export type PendingAnnouncement = {
	id: string;
	subject: string;
	body: string;
	requireAck: boolean;
	senderName: string;
	sentAt: string;
	/** The email copy in the user's inbox, at `/inbox/<messageId>`; it holds the attachments. */
	messageId: string | null;
	attachmentCount: number;
};
