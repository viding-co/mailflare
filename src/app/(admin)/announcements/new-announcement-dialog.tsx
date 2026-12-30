"use client";

import { useEffect, useRef, useState } from "react";
import { requestJson } from "@/components/announcements/utils";
import { isPastSchedule } from "@/components/compose/schedule-send-utils";
import { formatAttachmentSize } from "@/components/compose/utils";
import { Paperclip, X } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Alert, Button, confirmDialog, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Field, IconButton, Input, Select, Switch, Textarea } from "@/design-system";
import { formatUserDateTimeLocal, getUserTimeZone, parseUserDateTimeLocal } from "@/lib/time/utils";
import type { Account } from "../accounts/types";
import { RecipientPicker } from "./recipient-picker";
import { MAX_ATTACHMENT_BYTES } from "./utils";

export function NewAnnouncementDialog({ onClose, onSent }: { onClose: () => void; onSent: () => void }) {
	const { t } = useLanguage();
	const [subject, setSubject] = useState("");
	const [body, setBody] = useState("");
	const [files, setFiles] = useState<File[]>([]);
	const [audience, setAudience] = useState<"everyone" | "selected">("everyone");
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [requireAck, setRequireAck] = useState(false);
	const [timing, setTiming] = useState<"now" | "later">("now");
	const [time, setTime] = useState("");
	const [accounts, setAccounts] = useState<Account[] | null>(null);
	const [accountsError, setAccountsError] = useState<string | null>(null);
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const fileInput = useRef<HTMLInputElement>(null);

	useEffect(() => {
		requestJson<{ accounts: Account[] }>("/api/accounts", t("announcements.accountsFailed"))
			.then((data) => setAccounts(data.accounts.filter((account) => !account.disabled && !account.deletedAt)))
			.catch((failure) => setAccountsError(failure instanceof Error ? failure.message : t("announcements.accountsFailed")));
	}, [t]);

	const attachmentBytes = files.reduce((total, file) => total + file.size, 0);
	const tooLarge = attachmentBytes > MAX_ATTACHMENT_BYTES;
	const later = timing === "later";
	const scheduledAt = later ? parseUserDateTimeLocal(time) : null;
	const past = scheduledAt !== null && isPastSchedule(scheduledAt);
	const count = audience === "selected" ? selected.size : accounts?.length;
	const submitLabel = count === undefined
		? later ? t("schedule.heading") : t("compose.send")
		: later ? t("announcements.scheduleFor", { count }) : t("announcements.sendTo", { count });
	const incomplete = !subject.trim() || !body.trim() || tooLarge || (audience === "selected" && selected.size === 0) || (later && (!scheduledAt || past));

	async function submit(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (incomplete || sending) return;
		// The render may be old: the chosen minute can pass while the form stays open.
		if (scheduledAt && scheduledAt.getTime() <= Date.now()) {
			setError(t("schedule.pastTime"));
			return;
		}
		if (audience === "everyone" && !later && !(await confirmDialog({ message: t("announcements.confirmSendAll"), confirmLabel: submitLabel }))) return;

		const form = new FormData();
		form.set("subject", subject.trim());
		form.set("body", body);
		form.set("requireAck", String(requireAck));
		if (scheduledAt) form.set("scheduledAt", scheduledAt.toISOString());
		if (audience === "selected") form.set("recipientIds", JSON.stringify([...selected]));
		for (const file of files) form.append("files", file);

		setSending(true);
		setError(null);
		try {
			await requestJson("/api/announcements", t("announcements.sendFailed"), { method: "POST", body: form });
			onSent();
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : t("announcements.sendFailed"));
			setSending(false);
		}
	}

	return (
		<Dialog open onOpenChange={(open) => { if (!open && !sending) onClose(); }}>
			{/* A stray click outside must not throw away a written announcement. */}
			<DialogContent className="w-[min(640px,calc(100vw-32px))]" onInteractOutside={(event) => event.preventDefault()}>
				<DialogHeader>
					<DialogTitle>{t("announcements.new")}</DialogTitle>
					<DialogDescription>{t("announcements.newDescription")}</DialogDescription>
				</DialogHeader>
				<form onSubmit={submit}>
					<fieldset disabled={sending} className="min-w-0 space-y-4">
						<Field label={t("announcements.subject")} htmlFor="announcement-subject">
							<Input id="announcement-subject" value={subject} onChange={(event) => setSubject(event.target.value)} maxLength={200} required />
						</Field>
						<Field label={t("announcements.message")} htmlFor="announcement-body">
							<Textarea id="announcement-body" rows={8} value={body} onChange={(event) => setBody(event.target.value)} required />
						</Field>

						<div className="space-y-2">
							<Input ref={fileInput} type="file" multiple className="hidden" onChange={(event) => {
								const added = Array.from(event.target.files ?? []);
								event.target.value = "";
								setFiles((current) => [...current, ...added]);
							}} />
							<Button type="button" variant="outline" size="sm" onClick={() => fileInput.current?.click()}>
								<Paperclip className="h-4 w-4" />{t("compose.attachFiles")}
							</Button>
							{files.length > 0 && (
								<ul className="space-y-1">
									{files.map((file, index) => (
										<li key={index} className="flex items-center gap-3 rounded-lg bg-surface-subtle px-3 py-1.5 text-sm">
											<span className="min-w-0 flex-1 truncate text-fg-body">{file.name}</span>
											<span className="shrink-0 text-fg-muted">{formatAttachmentSize(file.size)}</span>
											<IconButton type="button" aria-label={t("announcements.removeFile", { name: file.name })} onClick={() => setFiles((current) => current.filter((_, other) => other !== index))}>
												<X className="h-4 w-4" />
											</IconButton>
										</li>
									))}
								</ul>
							)}
							{tooLarge && <Alert tone="danger" role="alert">{t("announcements.attachmentsTooLarge", { size: formatAttachmentSize(attachmentBytes) })}</Alert>}
						</div>

						<Field label={t("announcements.recipients")} htmlFor="announcement-audience">
							<Select id="announcement-audience" containerClassName="flex w-full" className="h-10 text-sm" value={audience} onChange={(event) => setAudience(event.target.value as "everyone" | "selected")}>
								<option value="everyone">{t("announcements.everyone")}</option>
								<option value="selected">{t("announcements.choosePeople")}</option>
							</Select>
						</Field>
						{accountsError && <Alert tone="danger" role="alert">{accountsError}</Alert>}
						{audience === "selected" && accounts && <RecipientPicker accounts={accounts} selected={selected} onChange={setSelected} />}

						<label className="flex items-center justify-between gap-4 text-sm text-fg-body">
							{t("announcements.requireAck")}
							<Switch checked={requireAck} onCheckedChange={setRequireAck} disabled={sending} />
						</label>

						<Field label={t("announcements.when")} htmlFor="announcement-timing">
							<Select id="announcement-timing" containerClassName="flex w-full" className="h-10 text-sm" value={timing} onChange={(event) => setTiming(event.target.value as "now" | "later")}>
								<option value="now">{t("compose.sendNow")}</option>
								<option value="later">{t("announcements.sendLater")}</option>
							</Select>
						</Field>
						{later && (
							<Field label={t("schedule.pick", { timeZone: getUserTimeZone() })} htmlFor="announcement-time">
								<Input id="announcement-time" type="datetime-local" min={formatUserDateTimeLocal(new Date())} value={time} onChange={(event) => setTime(event.target.value)} aria-invalid={past} required />
							</Field>
						)}
						{past && <Alert tone="danger" role="alert">{t("schedule.pastTime")}</Alert>}

						{error && <Alert tone="danger" role="alert">{error}</Alert>}
						<div className="flex justify-end gap-2">
							<Button type="button" variant="outline" onClick={onClose}>{t("common.cancel")}</Button>
							<Button type="submit" disabled={sending || incomplete}>{sending ? t("common.pleaseWait") : submitLabel}</Button>
						</div>
					</fieldset>
				</form>
			</DialogContent>
		</Dialog>
	);
}
