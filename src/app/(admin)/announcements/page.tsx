"use client";

import { useEffect, useState } from "react";
import { requestJson } from "@/components/announcements/utils";
import { Plus } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { mobilePrimaryActionClass } from "@/components/page-header-utils";
import { Alert, Button, EmptyState, List, PageHeader, Panel, SkeletonRows } from "@/design-system";
import type { AnnouncementListItem } from "@/lib/announcements/types";
import { AnnouncementDetailDialog } from "./announcement-detail-dialog";
import { NewAnnouncementDialog } from "./new-announcement-dialog";
import { announcementStatusText } from "./utils";

export default function AnnouncementsPage() {
	const { t } = useLanguage();
	const [announcements, setAnnouncements] = useState<AnnouncementListItem[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);
	const [openId, setOpenId] = useState<string | null>(null);
	const [version, setVersion] = useState(0);

	useEffect(() => {
		requestJson<{ announcements: AnnouncementListItem[] }>("/api/announcements", t("announcements.loadFailed"))
			.then((data) => {
				setAnnouncements(data.announcements);
				setError(null);
			})
			.catch((failure) => setError(failure instanceof Error ? failure.message : t("announcements.loadFailed")))
			.finally(() => setLoading(false));
	}, [version, t]);

	const reload = () => setVersion((current) => current + 1);

	return (
		<div className="space-y-6">
			<div className="flex items-center justify-between gap-4">
				<PageHeader title={t("admin.nav.announcements")} description={t("announcements.description")} />
				<Button className={mobilePrimaryActionClass} onClick={() => setCreating(true)}>
					<Plus className="h-4 w-4" />{t("announcements.new")}
				</Button>
			</div>
			{error && <Alert tone="danger" role="alert">{error}</Alert>}
			{loading ? <SkeletonRows count={3} /> : announcements.length === 0 ? (
				!error && <Panel><EmptyState>{t("announcements.empty")}</EmptyState></Panel>
			) : (
				<List>
					{announcements.map((item) => (
						<Button key={item.id} type="button" variant="ghost" className="h-auto w-full flex-col items-start gap-1 whitespace-normal rounded-lg bg-surface p-5 text-left hover:bg-surface-muted" onClick={() => setOpenId(item.id)}>
							<span className="max-w-full break-words text-fg">{item.subject}</span>
							<span className="text-fg-muted">{item.senderName} · {announcementStatusText(item, t)}</span>
							{item.status !== "scheduled" && (
								<span className="text-xs text-fg-muted">
									{t("announcements.readCount", { read: item.readCount, total: item.recipientCount })}
									{item.requireAck && ` · ${t("announcements.confirmedCount", { confirmed: item.acknowledgedCount, total: item.recipientCount })}`}
								</span>
							)}
						</Button>
					))}
				</List>
			)}
			{creating && <NewAnnouncementDialog onClose={() => setCreating(false)} onSent={() => { setCreating(false); reload(); }} />}
			{openId && <AnnouncementDetailDialog id={openId} onClose={() => setOpenId(null)} onCancelled={() => { setOpenId(null); reload(); }} />}
		</div>
	);
}
