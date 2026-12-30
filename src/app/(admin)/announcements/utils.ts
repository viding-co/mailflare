import { formatAnnouncementTime } from "@/components/announcements/utils";
import type { AnnouncementListItem } from "@/lib/announcements/types";
import type { Translator } from "@/lib/i18n/utils";

/** Attachments of one announcement, together. */
export const MAX_ATTACHMENT_BYTES = 7 * 1024 * 1024;

export function announcementStatusText(item: AnnouncementListItem, t: Translator): string {
	if (item.status === "sending") return t("announcements.status.sending");
	if (item.status === "sent") return t("announcements.status.sent", { time: item.sentAt ? formatAnnouncementTime(item.sentAt) : "" });
	return t("announcements.status.scheduled", { time: item.scheduledAt ? formatAnnouncementTime(item.scheduledAt) : "" });
}
