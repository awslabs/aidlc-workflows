// The deterministic part of a person's reply to any question the engine asks.
// The person drives: the conductor reads what they said, in context, and
// records the choice they made; the engine keeps their exact words and never
// reads meaning into them (tools for determinism, the model for knowledge, the
// human for judgement). What stays here is exact: a reply with no words in it,
// the "(Recommended)" label decoration, how a reply is shown in a message, and
// the labels each question offers.
//
// This module is standalone (no aidlc-lib import) so aidlc-lib can re-export
// the primitives below.

import { createHash } from "node:crypto";

// A reply with no words in it is nobody's answer. That is the only non-answer
// a reply's text can show: no host hands the hook dismissal text (measured
// 2026-10-12: Claude Code's Esc on AskUserQuestion fires no PostToolUse at all;
// Codex's Esc fires none either, and its box that runs out returns
// `{"answers":{}}`, which the human-turn hook reads by shape as
// QUESTION_UNANSWERED). So "cancel", "abort" or "timed out" as a whole reply are
// words a person typed, kept like any other words of theirs and read by the
// conductor; the engine never judges them.
export function isNonAnswer(text: string | undefined | null): boolean {
  return (text ?? "").trim().length === 0;
}

// Every harness question-rendering guide tells the conductor to append
// "(Recommended)" to the recommended option's label, and the picker returns the
// decorated label. Stage gates and Plan Approval remove the one trailing
// decorator before matching offered labels (case-insensitive, surrounding
// whitespace tolerated). Nothing else about the text changes.
const RECOMMENDED_DECORATOR_RE = /\s*\(recommended\)\s*$/i;
export function stripRecommendedDecorator(text: string): string {
  return text.replace(RECOMMENDED_DECORATOR_RE, "").trim();
}

// The choices a question's labels mark as the agent's recommendation, with the
// mark cut, in order: what the record keeps as `Recommended` so a report can
// say whether the person followed it. A label that is only the mark names no
// choice.
export function recommendedChoices(labels: readonly string[]): string[] {
  return labels.filter((label) => RECOMMENDED_DECORATOR_RE.test(label))
    .map((label) => stripRecommendedDecorator(label))
    .filter((choice) => choice !== "");
}

/**
 * The choices a question's Options field (or the `--options` it was logged
 * with, its `--option` choices joined in) lists, in order and trimmed. A list that starts with `|` separates
 * its choices with `|`, so a choice may hold a comma ("|Refuse it, with a
 * message|Save it as Untitled"); any other list is split on commas, as every
 * list was written before, and a `|` inside it is part of its choice ("Use
 * string | null"). Empty pieces are kept for the callers that number them; the
 * one owner of the grammar.
 */
export function optionsList(text: string | null | undefined): string[] {
  const value = (text ?? "").trimStart();
  return (value.startsWith("|") ? value.slice(1).split("|") : value.split(",")).map((option) => option.trim());
}

const RECEIVED_REPLY_DISPLAY_LIMIT = 120;
export function formatReceivedReply(text: string | undefined | null): string {
  const normalized = (text ?? "").trim().replace(/\s+/g, " ") || "(empty)";
  const display =
    normalized.length <= RECEIVED_REPLY_DISPLAY_LIMIT
      ? normalized
      : `${normalized.slice(0, RECEIVED_REPLY_DISPLAY_LIMIT - 3)}...`;
  return JSON.stringify(display);
}

// --- Exact picks ---------------------------------------------------------------
//
// A reply that is nothing but one offered option, by its number ("2") or its
// label in any case ("approve plan"), is an exact pick: syntax, not meaning, so
// a tool may record it straight away. Its letter ("b") is a pick only where the
// options were shown with letters (`lettered`), which is a questions file's own
// answer line; chat shows a picker or numbers, so a lone letter typed there is
// the person's words, and the conductor reads them. Surrounding quotes,
// markdown emphasis, one "(Recommended)", an option prefix before the label
// ("1. Approve"), and trailing punctuation are allowed; nothing else is. Any
// other reply is the conductor's to read. Returns the option's index, or null.
export function exactOptionPick(
  text: string | undefined | null,
  labels: readonly string[],
  lettered = false,
): number | null {
  const clean = (value: string): string => stripRecommendedDecorator(
    value.trim().replace(/^[`*_"'\s]+|[`*_"'\s]+$/g, ""),
  ).replace(/[\s.!]+$/g, "").replace(/\s+/g, " ").trim().toLowerCase();
  const reply = clean(text ?? "");
  if (!reply || labels.length === 0) return null;
  const index = (position: number): number | null => position >= 0 && position < labels.length ? position : null;
  const number = /^(?:option\s+)?[([#]?\s*(\d{1,2})\s*[)\]]?$/.exec(reply);
  if (number) return index(Number(number[1]) - 1);
  const letter = lettered ? /^(?:option\s+)?[([]?([a-z])[)\]]?$/.exec(reply) : null;
  if (letter) return index(letter[1].charCodeAt(0) - 97);
  const unprefixed = reply.replace(/^(?:(?:\d{1,2}|[a-z])[.):]\s+)/, "");
  const named = labels.findIndex((label) => clean(label) === unprefixed);
  // Two options with the same label: the words pick neither.
  if (named < 0 || labels.findLastIndex((label) => clean(label) === unprefixed) !== named) return null;
  // A prefix must name the same option as the label after it.
  const prefix = /^(\d{1,2}|[a-z])[.):]\s+/.exec(reply)?.[1];
  if (prefix !== undefined) {
    const prefixed = /^\d/.test(prefix) ? Number(prefix) - 1 : prefix.charCodeAt(0) - 97;
    if (prefixed !== named) return null;
  }
  return named;
}

// The offered choice the conductor's --details names: the label itself, in any
// case, after an optional option prefix ("1." or "B)") and without the
// "(Recommended)" decorator, optionally followed by what the person asked
// (`rest`). This checks the conductor's input names an offered choice; it never
// reads the person's meaning, which is the conductor's to read.
export function offeredChoiceLabel(details: string, choices: readonly string[]): { choice: string; rest: string } | null {
  const text = stripRecommendedDecorator(details.trim())
    .replace(/^(?:(?:[A-Za-z]|\d+)[.)])\s*/, "")
    .replace(/^["'`]+|["'`]+$/g, "")
    .trim();
  for (const choice of choices) {
    const head = text.slice(0, choice.length);
    if (head.toLowerCase() !== choice.toLowerCase()) continue;
    const tail = text.slice(choice.length);
    if (tail === "" || /^[\s:;,.!-]/.test(tail)) {
      return { choice, rest: tail.replace(/^[\s:;,.!-]+/, "").trim() };
    }
  }
  return null;
}
/**
 * The offered choice the conductor's --details names at a question whose
 * choices are shown in this order: the label, as offeredChoiceLabel reads it,
 * or the option's number as shown ("1", "2.", "(2)", "option 2"). In a
 * workflow in another language the agent shows the labels translated, so the
 * person's own reply ("1. Está correto", "2. 修正を依頼: 名前を変える") names the
 * option by its number: words after it follow a stop, a bracket or a colon,
 * the words before a colon are its label as shown, and what follows the colon
 * is what the person asked (`rest`). Unclear, so the agent asks them again:
 * a number the question did not offer; words straight after a bare number
 * ("1 test fails", "1 or 2"); an English label of another option after the
 * number ("2. Looks correct"); and, for the first option (the one that
 * approves), any word that starts another option's English label ("1. Changes
 * requested").
 * `labels`: every label the conductor may name without a number, when it is
 * more than the choices shown (a Plan Approval answer names "Approve Plan" for
 * some Units of a question that showed "Approve all").
 */
export function offeredChoice(
  details: string,
  choices: readonly string[],
  labels: readonly string[] = choices,
): { choice: string; rest: string } | null {
  const text = stripRecommendedDecorator(details.trim())
    .replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0))
    .replace(/^[`*_"'\s]+|[`*_"'\s]+$/g, "").trim();
  // Full-width stops, brackets and colons are how a number is typed in Chinese or Japanese.
  const numbered = /^(?:option\s+)?[([#（]?\s*(\d{1,2})\s*([)\]）]?)\s*([.:、。．：]?)/i.exec(text);
  if (numbered === null) return offeredChoiceLabel(details, labels);
  const after = text.slice(numbered[0].length).trim();
  if (after !== "" && numbered[2] === "" && numbered[3] === "") return null;
  const at = Number(numbered[1]) - 1;
  if (at < 0 || at >= choices.length) return null;
  const named = after === "" ? null : offeredChoiceLabel(after, labels);
  if (named !== null) return named.choice === choices[at] ? named : null;
  const colonFirst = /^[:：]$/.test(numbered[3]);
  const cut = colonFirst ? 0 : after.search(/[:：]/);
  const label = colonFirst || cut < 0 ? (colonFirst ? "" : after) : after.slice(0, cut).trim();
  const rest = colonFirst ? after : cut < 0 ? "" : after.slice(cut + 1).trim();
  if (namesAnotherOption(at === 0 ? after : label, choices, at)) return null;
  return { choice: choices[at], rest };
}

// Whether these words hold a word that starts another option's English label
// ("request" for Request changes) and none that starts this option's.
function namesAnotherOption(words: string, choices: readonly string[], at: number): boolean {
  const first = (choice: string): string => /^[a-z']+/i.exec(choice.trim())?.[0].toLowerCase() ?? "";
  const lower = words.toLowerCase();
  const has = (word: string): boolean => word !== "" && new RegExp(`(?:^|[^a-z])${word}`).test(lower);
  const own = first(choices[at]);
  return !has(own) && choices.some((choice, index) => index !== at && first(choice) !== own && has(first(choice)));
}
// --- The questions the engine asks -------------------------------------------

export const APPROVAL_GATE_CHOICES = ["Approve", "Request Changes"] as const;

// A change request waits for the person's words when their one reply is a
// question box's pick of Request Changes with nothing typed beside it (the
// box's structure, read by boxPickOfRequestChanges in aidlc-state.ts) and the
// agent gave no reason of its own: none, or one that is itself only the
// choice, the label or its number, as the report's copy of the pick. The step
// is then ASK_WHAT_CHANGES, and the turn ends there.
export function changeWaitsForTheirWords(boxPickOnly: boolean, reason: string | null | undefined): boolean {
  return boxPickOnly &&
    (!reason?.trim() || exactOptionPick(reason, APPROVAL_GATE_CHOICES) === APPROVAL_GATE_CHOICES.indexOf("Request Changes"));
}

export const ASK_WHAT_CHANGES = 'Ask "What should change?", end the turn, and pass their answer.';

// What a question that needs the person's own reply (a Unit or batch
// checkpoint, the verification command, a Construction policy change) offers,
// in the order shown: Approve and Request Changes, or Request Changes alone (a
// batch whose files changed after its check, under a strict Guard Policy). Its
// row names them as its Options; its record keeps their digests.
export type ProtectedChoice = (typeof APPROVAL_GATE_CHOICES)[number];
const PROTECTED_CHOICE_SETS: readonly (readonly ProtectedChoice[])[] = [APPROVAL_GATE_CHOICES, ["Request Changes"]];

const choiceDigest = (choice: string): string => createHash("sha256").update(choice.toLowerCase(), "utf-8").digest("hex");

/** The offered choices these labels name, in order and in any case; null for any other list. */
export function protectedChoices(labels: readonly string[]): readonly ProtectedChoice[] | null {
  const named = labels.map((label) => label.trim().toLowerCase());
  return PROTECTED_CHOICE_SETS.find((set) => set.length === named.length &&
    set.every((choice, at) => choice.toLowerCase() === named[at])) ?? null;
}

/** What a question's record keeps for the choices it offers. */
export function protectedChoiceDigests(choices: readonly string[] = APPROVAL_GATE_CHOICES): string[] {
  const offered = protectedChoices(choices);
  if (offered === null) throw new Error("A protected question offers Approve and Request Changes, or Request Changes alone.");
  return offered.map(choiceDigest);
}

/** The choices a question's record says it offered; null when it names no offered set. */
export function offeredProtectedChoices(digests: unknown): readonly ProtectedChoice[] | null {
  if (!Array.isArray(digests)) return null;
  return PROTECTED_CHOICE_SETS.find((set) => set.length === digests.length &&
    set.every((choice, at) => choiceDigest(choice) === digests[at])) ?? null;
}

/**
 * The choice a reply that is exactly one of this question's offered options
 * picks, by its number or its label ("1", "request changes"). Null for any
 * other reply, a number it did not offer included: the conductor reads those.
 */
export function protectedQuestionPick(question: { options: unknown }, text: string | undefined): ProtectedChoice | null {
  const offered = offeredProtectedChoices(question.options) ?? [];
  const pick = exactOptionPick(text, offered);
  return pick === null ? null : offered[pick];
}

// A picker asks this question when it offers only its choices, each once, and
// both its approve and its change choice (the first two; "(Recommended)"
// stripped, any case, any order). Leaving out a further choice ("I'll edit the
// files") still asks it; a lone "Approve" or a label shown twice does not.
export function pickerOffersChoices(options: readonly string[], choices: readonly string[]): boolean {
  const offered = options.map((option) => stripRecommendedDecorator(option).trim().toLowerCase());
  const own = choices.map((choice) => choice.toLowerCase());
  return new Set(offered).size === offered.length &&
    offered.every((label) => own.includes(label)) &&
    own.slice(0, 2).every((label) => offered.includes(label));
}

export function isOneOfChoices(label: string, choices: readonly string[]): boolean {
  const picked = stripRecommendedDecorator(label).trim().toLowerCase();
  return choices.some((choice) => choice.toLowerCase() === picked);
}

// A prompt that is a command to AIDLC: its slash or Codex entry
// (`/aidlc ...`, `/aidlc-<runner> ...`, `$aidlc ...`). Other text that starts
// with a slash ("/api/users returns 500") is the person's own words.
export function isAidlcCommandPrompt(prompt: string): boolean {
  return /^[/$]aidlc(?:[-\s]|$)/i.test(prompt.trim());
}

// What the person typed after a plain `/aidlc` or `$aidlc` entry; null for any
// other prompt, a `/aidlc-<runner>` entry included. Whether those words are a
// command or a reply is the engine's reading of them (nextArgsAreOnlyWords).
export function aidlcEntryWords(prompt: string): string | null {
  const text = prompt.trim();
  const entry = /^[/$]aidlc(?:\s+|$)/i.exec(text);
  return entry === null ? null : text.slice(entry[0].length).trim();
}

// What a shortcut's line stands for as an `/aidlc` line: `/aidlc-compose <rest>`
// is `compose <rest>`, `/aidlc-init <rest>` is `--new-intent <rest>`, and
// `/aidlc-<name> <rest>` is `--scope <name> <rest>` when isPlan(name), the
// arguments that shortcut's generated file runs (aidlc-runner-gen.ts). The name
// is read as typed. Null for any other prompt, `/aidlc` included, and for a
// shortcut typed as `$aidlc-<name>` (Codex's form).
export function shortcutEntryWords(prompt: string, isPlan: (name: string) => boolean): string | null {
  const text = prompt.trim();
  const entry = /^\/aidlc-(\S+)(?:\s+|$)/i.exec(text);
  if (entry === null) return null;
  const name = entry[1];
  const args = name === "compose" ? "compose" : name === "init" ? "--new-intent" : isPlan(name) ? `--scope ${name}` : null;
  const rest = text.slice(entry[0].length).trim();
  return args === null ? null : rest === "" ? args : `${args} ${rest}`;
}

// A gap typed between two of the person's words as their request keeps it: the
// spaces, tabs and line breaks typed, a Windows or older Mac line ending as one
// line break, and beside a line break any other space (a no-break space
// indenting a pasted list) as a plain one. Null for a gap with no line break
// that holds any other space, which stays one plain space, as the split hands
// it on.
export function typedWordGap(gap: string): string | null {
  if (!/^[ \t]+$/.test(gap) && !(/^\s+$/.test(gap) && /[\r\n]/.test(gap))) return null;
  return gap.replace(/\r\n?/g, "\n").replace(/[^\S\n\t ]/g, " ");
}
export const SUMMARY_CONFIRMATION_CHOICES = ["Looks correct", "Request changes"] as const;
