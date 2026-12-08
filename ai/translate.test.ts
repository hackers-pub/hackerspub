import assert from "node:assert/strict";
import test from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { translate } from "./translate.ts";

test("translate runs Vertana's glossary and quality checks on AI SDK 7", async () => {
  const responses = [
    "Bonjour, monde !",
    '{"terms":[]}',
    '{"score":1,"issues":[]}',
  ];
  const model = new MockLanguageModelV4({
    doGenerate: async ({ responseFormat }) => {
      const text = responses.shift();
      assert.ok(text);
      assert.equal(
        responseFormat?.type,
        text.startsWith("{") ? "json" : undefined,
      );
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: undefined },
        usage: {
          inputTokens: {
            total: 10,
            noCache: 10,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 5, text: 5, reasoning: undefined },
        },
        warnings: [],
      };
    },
  });

  const result = await translate({
    model,
    sourceLanguage: "en",
    targetLanguage: "fr",
    text: "Hello, world!",
  });

  assert.equal(result, "Bonjour, monde !");
  assert.equal(responses.length, 0);
});
