import { test } from "node:test";
import assert from "node:assert/strict";
import { romanize, containsHangul } from "../services/romanize";
import { summarize, splitSentences } from "../services/summarize";

const CASES: Array<[string, string]> = [
  ["서울", "seoul"],
  ["부산", "busan"],
  ["한국어", "hangugeo"],
  ["대한민국", "daehanminguk"],
  ["안녕하세요", "annyeonghaseyo"],
  ["신라", "silla"],
  ["종로", "jongno"],
  ["백마", "baengma"],
  ["같이", "gachi"],
  ["해돋이", "haedoji"],
  ["김치", "gimchi"],
  ["좋아", "joa"],
  ["좋고", "joko"],
  ["설날", "seollal"],
  ["강아지", "gangaji"],
  ["십리", "simni"],
  ["독립", "dongnip"],
];

for (const [hangul, expected] of CASES) {
  test(`romanizes ${hangul} -> ${expected}`, () => {
    assert.equal(romanize(hangul).romanized, expected);
  });
}

test("romanize keeps non-Hangul text and capitalizes words when asked", () => {
  const r = romanize("Visit 경복궁 in 서울!", { capitalize: true });
  assert.equal(r.romanized, "Visit Gyeongbokgung in Seoul!");
  assert.equal(r.hangulWords, 2);
  assert.equal(containsHangul("abc"), false);
  assert.equal(containsHangul("abc 한"), true);
});

const ARTICLE =
  "HSK Chain hosted a hackathon in Seoul for builders of agent payments. " +
  "Teams built agents that pay other agents for API calls with stablecoins. " +
  "The weather in Seoul was cold and many people wore coats. " +
  "Agent payments need escrow so that a buyer agent only pays when the service delivers. " +
  "Organizers said stablecoin settlement for agents could become a new payment rail.";

test("summarize picks the highest-signal sentences in original order", () => {
  const r = summarize(ARTICLE, { maxSentences: 2 });
  assert.equal(r.inputSentences, 5);
  assert.equal(r.sentences.length, 2);
  assert.ok(!r.summary.includes("weather"), "off-topic sentence should be dropped");
  const idx = r.sentences.map((s) => ARTICLE.indexOf(s));
  assert.deepEqual(idx, [...idx].sort((a, b) => a - b));
  assert.ok(r.keywords.includes("agents") || r.keywords.includes("agent"));
});

test("summarize is deterministic", () => {
  assert.deepEqual(summarize(ARTICLE), summarize(ARTICLE));
});

test("splitSentences handles abbreviations-free plain text", () => {
  assert.deepEqual(splitSentences("One. Two! Three?"), ["One.", "Two!", "Three?"]);
});

// Audit 1212 regressions
test("romanizes a ㅅ/ㅆ/ㅊ/ㅌ final before ㅎ as aspirated t (못하다 -> motada)", () => {
  assert.equal(romanize("못하다").romanized, "motada");
  assert.equal(romanize("깨끗하다").romanized, "kkaekkeutada");
});

test("summarize treats a negative maxSentences as zero, not as 'all but the last'", () => {
  const r = summarize("Alpha beta gamma. Delta epsilon zeta. Eta theta iota.", { maxSentences: -1 });
  assert.deepEqual(r.sentences, []);
});

test("summarize does not overflow the call stack on a text with very many distinct words", () => {
  const words: string[] = [];
  for (let i = 0; i < 300_000; i++) words.push("w" + i.toString(36));
  const r = summarize(words.join(" ") + ".");
  assert.equal(r.inputSentences, 1);
});
