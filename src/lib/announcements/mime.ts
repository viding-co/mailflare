import { toBase64 } from "@/lib/push/native-crypto";

const LINE = "\r\n";

const encode = (value: string) => toBase64(new TextEncoder().encode(value));

/** RFC 2047 encoded words of at most 75 characters, never splitting a character. */
function encodeHeader(value: string): string {
	const words: string[] = [];
	let word = "";
	for (const character of value.replace(/[\r\n]+/g, " ")) {
		if (new TextEncoder().encode(word + character).length > 42) {
			words.push(word);
			word = "";
		}
		word += character;
	}
	words.push(word);
	return words.map((part) => `=?utf-8?B?${encode(part)}?=`).join(`${LINE} `);
}

function encodeFilename(name: string): string {
	return encodeURIComponent(name).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

export type AnnouncementMail = {
	messageId: string;
	fromName: string;
	fromAddress: string;
	subject: string;
	text: string;
	date: Date;
	attachments: { filename: string; type: string; content: Uint8Array }[];
};

/** The email everyone gets, without its To line: delivery puts each recipient's in front. */
export function buildAnnouncementMail(mail: AnnouncementMail): string {
	const boundary = `mf_${crypto.randomUUID()}`;
	const part = (headers: string[], content: string) => [`--${boundary}`, ...headers, "Content-Transfer-Encoding: base64", "", ...(content.match(/.{1,76}/g) ?? [])].join(LINE);
	return [
		`From: ${encodeHeader(mail.fromName)} <${mail.fromAddress}>`,
		`Subject: ${encodeHeader(mail.subject)}`,
		`Date: ${mail.date.toUTCString().replace("GMT", "+0000")}`,
		`Message-ID: ${mail.messageId}`,
		"MIME-Version: 1.0",
		`Content-Type: multipart/mixed; boundary="${boundary}"`,
		"",
		part(["Content-Type: text/plain; charset=utf-8"], encode(mail.text)),
		...mail.attachments.map((file) => part([
			`Content-Type: ${/^[\w.+-]+\/[\w.+-]+$/.test(file.type) ? file.type : "application/octet-stream"}`,
			`Content-Disposition: attachment; filename*=UTF-8''${encodeFilename(file.filename)}`,
		], toBase64(file.content))),
		`--${boundary}--`,
		"",
	].join(LINE);
}
