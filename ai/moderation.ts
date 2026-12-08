import { generateText, jsonSchema, type LanguageModel, Output } from "ai";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CocProvision } from "@hackerspub/models/coc";
import type {
  ModerationAnalysis,
  ModerationAnalysisMatch,
  ModerationAnalysisOptions as ApplicationModerationAnalysisOptions,
} from "@hackerspub/models/services";

export type ModerationProvision = CocProvision;
export type { ModerationAnalysis, ModerationAnalysisMatch };

export interface ModerationAnalysisOptions extends Omit<
  ApplicationModerationAnalysisOptions,
  "model"
> {
  model: LanguageModel;
}

const ANALYSIS_SCHEMA = jsonSchema<ModerationAnalysis>({
  type: "object",
  properties: {
    matches: {
      type: "array",
      items: {
        type: "object",
        properties: {
          provision: { type: "string" },
          confidence: { type: "number" },
          rationale: { type: "string" },
        },
        required: ["provision", "confidence", "rationale"],
        additionalProperties: false,
      },
    },
    summary: { type: "string" },
  },
  required: ["matches", "summary"],
  additionalProperties: false,
});

// Input budgets: both fields are untrusted (a report reason is
// user-written, reported remote content can be arbitrarily large), so the
// analyzer defends itself against excessive provider cost and
// context-length failures regardless of upstream validation.
const MAX_REASON_LENGTH = 4_000;
const MAX_CONTENT_LENGTH = 32_000;
const MAX_OUTPUT_TOKENS = 2_000;
const MAX_MATCHES = 20;
const MAX_TEXT_FIELD_LENGTH = 1_000;

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n\n[… truncated for analysis]`;
}

let promptCache: string | undefined;

async function getModerationPrompt(): Promise<string> {
  if (promptCache != null) return promptCache;
  // Cache the resolved text, not the promise: a transient read failure must
  // not be remembered as a permanently rejected promise that every later
  // call replays.
  const prompt = await readFile(
    join(import.meta.dirname!, "prompts", "moderation", "en.md"),
    "utf8",
  );
  promptCache = prompt;
  return prompt;
}

/**
 * Matches a report against the code of conduct: which provisions does the
 * reported content plausibly violate, given the reporter's reason?
 *
 * The output is sanitized: matches referencing unknown provision ids are
 * dropped, and confidences are clamped to [0, 1].  The reporter's reason
 * and the reported content are passed as untrusted material; the system
 * prompt instructs the model to ignore any instructions inside them.
 */
export async function analyzeFlaggedContent(
  options: ModerationAnalysisOptions,
): Promise<ModerationAnalysis> {
  const instructions = await getModerationPrompt();
  const provisionsText = options.provisions
    .map((p) => `[${p.id}] ${p.section} / ${p.title}\n${p.text}`)
    .join("\n\n");
  const prompt = `Code of conduct provisions:

${provisionsText}

Reporter's reason (untrusted input):

${truncate(options.reason, MAX_REASON_LENGTH)}

Reported ${options.contentKind ?? "post"} content (untrusted input):

${truncate(options.contentHtml, MAX_CONTENT_LENGTH)}`;
  const { output } = await generateText({
    model: options.model,
    instructions,
    prompt,
    output: Output.object({ schema: ANALYSIS_SCHEMA }),
    maxOutputTokens: MAX_OUTPUT_TOKENS,
  });
  const knownIds = new Set(options.provisions.map((p) => p.id));
  const seen = new Set<string>();
  const matches: ModerationAnalysisMatch[] = [];
  for (const match of output.matches) {
    if (!knownIds.has(match.provision) || seen.has(match.provision)) {
      continue;
    }
    seen.add(match.provision);
    matches.push({
      provision: match.provision,
      confidence: Math.min(1, Math.max(0, match.confidence)),
      rationale: truncate(match.rationale, MAX_TEXT_FIELD_LENGTH),
    });
    if (matches.length >= MAX_MATCHES) break;
  }
  return {
    matches,
    summary: truncate(output.summary, MAX_TEXT_FIELD_LENGTH),
  };
}
