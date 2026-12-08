import { textToHtml } from "@/components/compose/rich-text-utils";
import { htmlToReadableText } from "@/lib/email/reply-content-utils";
import { linksAsText } from "./template-utils";

export function formatAgentDraftBody(body: string) {
	const text = body.replace(/\r\n?/g, "\n").split("\n").map((line) => line
		.replace(/^\s*```[^\n]*$/, "")
		.replace(/^\s{0,3}#{1,6}\s+/, "")
		.replace(/^\s{0,3}[-*+]\s+/, "• ")
		.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1 ($2)")
		.replace(/\*\*([^*\n]+)\*\*/g, "$1")
		.replace(/__([^_\n]+)__/g, "$1")
		.replace(/\*([^*\n]+)\*/g, "$1")
		.replace(/_([^_\n]+)_/g, "$1")
		.replace(/~~([^~\n]+)~~/g, "$1")
		.replace(/`([^`\n]+)`/g, "$1")
	).join("\n").replace(/\n{3,}/g, "\n\n").trim();
	return { text, html: textToHtml(text) };
}

function htmlAsText(html: string) {
	// Inline tags vanish without a gap (the helper turns every tag into a space, which would split "Budi," into "Budi ,").
	const inline = linksAsText(html).replace(/<\/?(?:a|b|strong|i|em|u|s|span|code|mark|small|sub|sup|font)(?:\s[^<>]*)?>/gi, "");
	return htmlToReadableText(inline, true).replace(/[ \t\u00a0]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** `body` is plain prose; `bodyHtml` is stored as given (the reader sanitizes at render time). Returns null when neither is given. */
export function formatAgentDraftContent(input: { body?: string; bodyHtml?: string }) {
	if (input.bodyHtml === undefined) return input.body === undefined ? null : formatAgentDraftBody(input.body);
	const html = input.bodyHtml.trim();
	const derived = htmlAsText(html);
	if (!derived) throw new Error("Draft body is empty");
	return { text: input.body === undefined ? derived : formatAgentDraftBody(input.body).text, html };
}
