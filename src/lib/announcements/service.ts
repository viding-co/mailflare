import { and, asc, count, desc, eq, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { announcementRecipients, announcements, domains, mailboxes, messages, users } from "@/db/schema";
import type { SessionUser } from "@/lib/auth/types";
import { buildNewMessageNotification } from "@/lib/email/inbound-notification";
import { newId } from "@/lib/ids";
import { importMessagesToMailbox } from "@/lib/import/service";
import { isPrimaryMailbox } from "@/lib/profile/identity-utils";
import { notifyUsersOfNewMessage } from "@/lib/realtime/utils";
import { buildAnnouncementMail } from "./mime";
import type { AnnouncementDetail, AnnouncementListItem, AnnouncementStatus, PendingAnnouncement } from "./types";

type Db = ReturnType<typeof getDb>;
type AnnouncementRow = typeof announcements.$inferSelect;

/** A delivery that has not finished after this long is taken over by the next run. */
const STALLED_MS = 10 * 60 * 1000;
/** D1 allows 100 bound parameters per statement; a recipient row binds six. */
const INSERT_BATCH = 15;

const mailKey = (id: string) => `announcements/${id}.eml`;
const messageIdOf = (announcement: Pick<AnnouncementRow, "id">) => `<${announcement.id}@announcements.mailflare>`;

/** A copy the recipient deleted for good counts as read: they dealt with it. */
const isRead = sql<number>`case when ${announcementRecipients.acknowledgedAt} is not null
	or ${messages.read} = ${true}
	or (${announcementRecipients.messageId} is not null and ${messages.id} is null) then 1 else 0 end`;

export async function createAnnouncement(env: CloudflareEnv, sender: SessionUser, input: {
	subject: string;
	body: string;
	/** Added under the text of the email only. */
	emailNote: string | null;
	requireAck: boolean;
	scheduledAt: Date | null;
	/** Everyone when null. */
	recipientIds: string[] | null;
	attachments: { filename: string; type: string; content: Uint8Array }[];
}): Promise<AnnouncementListItem | null> {
	const db = getDb(env);
	const active = await db.select({ id: users.id }).from(users).where(and(eq(users.disabled, false), isNull(users.deletedAt)));
	const chosen = input.recipientIds && new Set(input.recipientIds);
	const recipients = active.filter((user) => !chosen || chosen.has(user.id));
	if (!recipients.length) return null;

	const id = newId("ann");
	await env.BUCKET.put(mailKey(id), buildAnnouncementMail({
		messageId: messageIdOf({ id }),
		fromName: sender.name,
		fromAddress: sender.email,
		subject: input.subject,
		text: input.emailNote ? `${input.body}\n\n--\n${input.emailNote}` : input.body,
		date: input.scheduledAt ?? new Date(),
		attachments: input.attachments,
	}));
	try {
		// Stored as scheduled first, so an interrupted request leaves something the next run can finish.
		await db.insert(announcements).values({
			id,
			userId: sender.id,
			subject: input.subject,
			body: input.body,
			requireAck: input.requireAck,
			attachmentCount: input.attachments.length,
			status: "scheduled",
			scheduledAt: input.scheduledAt,
		});
		for (let index = 0; index < recipients.length; index += INSERT_BATCH) {
			await db.insert(announcementRecipients).values(
				recipients.slice(index, index + INSERT_BATCH).map((user) => ({
					id: newId("anr"),
					announcementId: id,
					userId: user.id,
					// The author gets a copy, but is not asked to confirm their own words.
					acknowledgedAt: user.id === sender.id ? new Date() : undefined,
				})),
			);
		}
	} catch (error) {
		await db.delete(announcements).where(eq(announcements.id, id));
		await env.BUCKET.delete(mailKey(id));
		throw error;
	}
	if (!input.scheduledAt) await deliverAnnouncement(env, id, new Date());
	return (await listAnnouncements(db, id))[0] ?? null;
}

/** Puts a copy into every inbox that has none yet. Safe to repeat: a mailbox takes each Message-ID once. */
async function deliverAnnouncement(env: CloudflareEnv, id: string, now: Date): Promise<void> {
	const db = getDb(env);
	const [announcement] = await db.update(announcements).set({ status: "sending", startedAt: now }).where(and(
		eq(announcements.id, id),
		or(eq(announcements.status, "scheduled"), and(eq(announcements.status, "sending"), lte(announcements.startedAt, new Date(now.getTime() - STALLED_MS)))),
	)).returning();
	if (!announcement) return;

	const [mail, [sender], waiting, inboxes] = await Promise.all([
		env.BUCKET.get(mailKey(id)).then((object) => object?.text()),
		db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, announcement.userId)).limit(1),
		db.select({ id: announcementRecipients.id, userId: users.id, email: users.email }).from(announcementRecipients)
			.innerJoin(users, eq(users.id, announcementRecipients.userId))
			.where(and(eq(announcementRecipients.announcementId, id), isNull(announcementRecipients.deliveredAt), eq(users.disabled, false), isNull(users.deletedAt))),
		db.select({ id: mailboxes.id, userId: mailboxes.userId, localPart: mailboxes.localPart, hostname: domains.hostname }).from(mailboxes)
			.innerJoin(domains, eq(domains.id, mailboxes.domainId))
			.where(and(eq(mailboxes.type, "personal"), eq(mailboxes.disabled, false))),
	]);
	if (!mail || !sender) throw new Error(`Announcement ${id} has lost its email or its sender`);

	let failed = 0;
	for (const recipient of waiting) {
		try {
			// An account without its own mailbox still sees the announcement in the web app.
			const inbox = inboxes.find((mailbox) => mailbox.userId === recipient.userId && isPrimaryMailbox(mailbox, recipient.email));
			const messageId = inbox ? await deliverCopy(env, db, { mailboxId: inbox.id, recipient, sender, announcement, mail }) : null;
			await db.update(announcementRecipients).set({ messageId, deliveredAt: new Date() }).where(eq(announcementRecipients.id, recipient.id));
		} catch (error) {
			failed += 1;
			console.error(`Announcement ${id} not delivered to ${recipient.userId}`, error);
		}
	}
	if (failed) return; // Stays "sending"; the next run after STALLED_MS tries the rest again.
	await db.update(announcements).set({ status: "sent", sentAt: new Date() }).where(eq(announcements.id, id));
	await env.BUCKET.delete(mailKey(id));
}

async function deliverCopy(env: CloudflareEnv, db: Db, input: {
	mailboxId: string;
	recipient: { userId: string; email: string };
	sender: { name: string; email: string };
	announcement: AnnouncementRow;
	mail: string;
}): Promise<string> {
	const raw = new TextEncoder().encode(`To: ${input.recipient.email}\r\n${input.mail}`);
	const result = await importMessagesToMailbox(env, {
		userId: input.recipient.userId,
		mailboxId: input.mailboxId,
		destination: { type: "system", section: "inbox" },
		messages: [{ filename: input.announcement.id, raw: raw.buffer as ArrayBuffer, read: false }],
	});
	if (result.errors.length) throw new Error(result.errors[0]);
	const [copy] = await db.select({ id: messages.id }).from(messages)
		.where(and(eq(messages.mailboxId, input.mailboxId), eq(messages.providerMessageId, messageIdOf(input.announcement)))).limit(1);
	if (!copy) throw new Error("The stored copy was not found");
	if (result.imported) {
		await notifyUsersOfNewMessage(env, [input.recipient.userId], buildNewMessageNotification({
			messageId: copy.id,
			mailboxId: input.mailboxId,
			fromAddr: `${input.sender.name} <${input.sender.email}>`,
			contact: null,
			subject: input.announcement.subject,
		}));
	}
	return copy.id;
}

/** Sends what is due and finishes deliveries that were interrupted. */
export async function runDueAnnouncements(env: CloudflareEnv, now: Date): Promise<void> {
	const due = await getDb(env).select({ id: announcements.id }).from(announcements).where(or(
		and(eq(announcements.status, "scheduled"), or(
			lte(announcements.scheduledAt, now),
			and(isNull(announcements.scheduledAt), lte(announcements.createdAt, new Date(now.getTime() - STALLED_MS))),
		)),
		and(eq(announcements.status, "sending"), lte(announcements.startedAt, new Date(now.getTime() - STALLED_MS))),
	));
	for (const { id } of due) {
		try {
			await deliverAnnouncement(env, id, now);
		} catch (error) {
			console.error(`Announcement ${id} failed`, error);
		}
	}
}

export async function listAnnouncements(db: Db, id?: string): Promise<AnnouncementListItem[]> {
	const rows = await db.select({
		announcement: announcements,
		senderName: users.name,
		recipientCount: count(announcementRecipients.id),
		readCount: sql<number>`sum(${isRead})`.mapWith(Number),
		acknowledgedCount: count(announcementRecipients.acknowledgedAt),
	}).from(announcements)
		.innerJoin(users, eq(users.id, announcements.userId))
		.leftJoin(announcementRecipients, eq(announcementRecipients.announcementId, announcements.id))
		.leftJoin(messages, eq(messages.id, announcementRecipients.messageId))
		.where(id ? eq(announcements.id, id) : undefined)
		.groupBy(announcements.id, users.name)
		.orderBy(desc(announcements.createdAt))
		.limit(200);
	return rows.map(({ announcement, ...counts }) => ({
		id: announcement.id,
		subject: announcement.subject,
		status: announcement.status as AnnouncementStatus,
		requireAck: announcement.requireAck,
		scheduledAt: announcement.scheduledAt?.toISOString() ?? null,
		sentAt: announcement.sentAt?.toISOString() ?? null,
		createdAt: announcement.createdAt.toISOString(),
		...counts,
	}));
}

export async function getAnnouncementDetail(db: Db, id: string): Promise<AnnouncementDetail | null> {
	const [item] = await listAnnouncements(db, id);
	if (!item) return null;
	const [[{ body }], recipients] = await Promise.all([
		db.select({ body: announcements.body }).from(announcements).where(eq(announcements.id, id)),
		db.select({ userId: users.id, name: users.name, email: users.email, read: isRead, acknowledgedAt: announcementRecipients.acknowledgedAt })
			.from(announcementRecipients)
			.innerJoin(users, eq(users.id, announcementRecipients.userId))
			.leftJoin(messages, eq(messages.id, announcementRecipients.messageId))
			.where(eq(announcementRecipients.announcementId, id))
			.orderBy(asc(users.name)),
	]);
	return { ...item, body, recipients: recipients.map((row) => ({ ...row, read: Number(row.read) === 1, acknowledgedAt: row.acknowledgedAt?.toISOString() ?? null })) };
}

/** False when it is no longer waiting. */
export async function cancelAnnouncement(env: CloudflareEnv, id: string): Promise<boolean> {
	const removed = await getDb(env).delete(announcements)
		.where(and(eq(announcements.id, id), eq(announcements.status, "scheduled"), isNotNull(announcements.scheduledAt)))
		.returning({ id: announcements.id });
	if (removed.length) await env.BUCKET.delete(mailKey(id));
	return removed.length > 0;
}

export async function listPendingAnnouncements(db: Db, userId: string): Promise<PendingAnnouncement[]> {
	const rows = await db.select({
		id: announcements.id,
		subject: announcements.subject,
		body: announcements.body,
		requireAck: announcements.requireAck,
		attachmentCount: announcements.attachmentCount,
		senderName: users.name,
		deliveredAt: announcementRecipients.deliveredAt,
		messageId: messages.id,
		read: isRead,
	}).from(announcementRecipients)
		.innerJoin(announcements, eq(announcements.id, announcementRecipients.announcementId))
		.innerJoin(users, eq(users.id, announcements.userId))
		.leftJoin(messages, eq(messages.id, announcementRecipients.messageId))
		.where(and(eq(announcementRecipients.userId, userId), isNull(announcementRecipients.acknowledgedAt), isNotNull(announcementRecipients.deliveredAt)))
		.orderBy(asc(announcementRecipients.deliveredAt))
		.limit(20);
	return rows
		// Someone who already opened the email needs no dialog, unless a confirmation is asked for.
		.filter((row) => row.requireAck || Number(row.read) === 0)
		.map((row) => ({
			id: row.id,
			subject: row.subject,
			body: row.body,
			requireAck: row.requireAck,
			senderName: row.senderName,
			sentAt: row.deliveredAt!.toISOString(),
			messageId: row.messageId,
			attachmentCount: row.attachmentCount,
		}));
}

export async function acknowledgeAnnouncement(db: Db, id: string, userId: string): Promise<boolean> {
	const [recipient] = await db.update(announcementRecipients).set({ acknowledgedAt: new Date() })
		.where(and(
			eq(announcementRecipients.announcementId, id),
			eq(announcementRecipients.userId, userId),
			isNotNull(announcementRecipients.deliveredAt),
			isNull(announcementRecipients.acknowledgedAt),
		)).returning({ messageId: announcementRecipients.messageId });
	if (recipient?.messageId) await db.update(messages).set({ read: true }).where(eq(messages.id, recipient.messageId));
	if (recipient) return true;
	// A second click, or another tab, is not an error.
	const [known] = await db.select({ id: announcementRecipients.id }).from(announcementRecipients)
		.where(and(eq(announcementRecipients.announcementId, id), eq(announcementRecipients.userId, userId))).limit(1);
	return !!known;
}
