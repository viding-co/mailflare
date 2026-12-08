"use client";

import { ChevronDown, ChevronUp, Plus, Trash2 } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { newBookingQuestionId } from "@/lib/booking/utils";
import type { BookingQuestion, BookingQuestionType } from "@/lib/booking/types";

const MAX_QUESTIONS = 10;
const TYPES: { value: BookingQuestionType; labelKey: "booking.question.shortText" | "booking.question.longText" | "booking.question.phone" }[] = [
	{ value: "short_text", labelKey: "booking.question.shortText" },
	{ value: "long_text", labelKey: "booking.question.longText" },
	{ value: "phone", labelKey: "booking.question.phone" },
];

/** Add, remove and reorder the questions guests answer when they book. */
export function BookingQuestionsEditor({ questions, onChange }: { questions: BookingQuestion[]; onChange: (questions: BookingQuestion[]) => void }) {
	const { t } = useLanguage();
	const update = (index: number, changes: Partial<BookingQuestion>) => onChange(questions.map((question, itemIndex) => itemIndex === index ? { ...question, ...changes } : question));
	const move = (index: number, by: -1 | 1) => {
		const next = questions.slice();
		[next[index], next[index + by]] = [next[index + by], next[index]];
		onChange(next);
	};
	const iconButton = "rounded-full p-1.5 text-neutral-500 hover:bg-neutral-100 disabled:opacity-30";
	return <div className="mt-4 space-y-3">
		<p className="text-xs text-neutral-500">{t("booking.question.hint")}</p>
		{questions.map((question, index) => <div key={question.id} className="space-y-2 rounded-xl bg-neutral-50 p-3">
			<div className="flex items-center gap-1">
				<Input aria-label={t("booking.question.label", { n: index + 1 })} value={question.label} onChange={(event) => update(index, { label: event.target.value })} placeholder={t("booking.question.labelPlaceholder")} maxLength={200} className="min-w-0 flex-1" />
				<button type="button" aria-label={t("booking.question.moveUp", { n: index + 1 })} disabled={index === 0} onClick={() => move(index, -1)} className={iconButton}><ChevronUp className="h-4 w-4" /></button>
				<button type="button" aria-label={t("booking.question.moveDown", { n: index + 1 })} disabled={index === questions.length - 1} onClick={() => move(index, 1)} className={iconButton}><ChevronDown className="h-4 w-4" /></button>
				<button type="button" aria-label={t("booking.question.remove", { n: index + 1 })} onClick={() => onChange(questions.filter((_, itemIndex) => itemIndex !== index))} className={iconButton}><Trash2 className="h-4 w-4" /></button>
			</div>
			<div className="flex items-center gap-3">
				<Select aria-label={t("booking.question.type", { n: index + 1 })} containerClassName="min-w-0 flex-1 bg-white" value={question.type} onChange={(event) => update(index, { type: event.target.value as BookingQuestionType })} className="h-9 w-full text-sm">
					{TYPES.map((type) => <option key={type.value} value={type.value}>{t(type.labelKey)}</option>)}
				</Select>
				<label className="flex shrink-0 items-center gap-1.5 text-xs text-neutral-700"><Checkbox checked={question.required} onChange={() => update(index, { required: !question.required })} />{t("booking.question.required")}</label>
			</div>
		</div>)}
		<button type="button" disabled={questions.length >= MAX_QUESTIONS} onClick={() => onChange([...questions, { id: newBookingQuestionId(), label: "", type: "short_text", required: false }])} className="inline-flex items-center gap-1 text-sm font-medium text-blue-700 hover:text-blue-600 disabled:opacity-50"><Plus className="h-4 w-4" />{t("booking.question.add")}</button>
	</div>;
}
