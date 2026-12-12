// Extractive summarizer: scores sentences by normalized term frequency, keeps original order.
// Deterministic, no model or API key needed.

const STOPWORDS = new Set(
  (
    "a an the and or but if then than so of to in on at by for with from as is are was were be been being it its " +
    "this that these those there here which who whom whose what when where why how all any each few more most other " +
    "some such no nor not only own same too very can will just should now into over under again further once also " +
    "about after before between during through above below up down out off we you they he she i me my our your their " +
    "them his her has have had do does did doing would could may might must said says say"
  ).split(" "),
);

export interface SummaryResult {
  summary: string;
  sentences: string[];
  keywords: string[];
  inputSentences: number;
}

export function splitSentences(text: string): string[] {
  return text
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?。])\s+(?=[A-Z0-9"'ㄱ-힣])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function tokens(sentence: string): string[] {
  return (sentence.toLowerCase().match(/[a-z0-9ㄱ-힣]+(?:'[a-z]+)?/g) ?? []).filter(
    (w) => w.length > 1 && !STOPWORDS.has(w),
  );
}

export function summarize(text: string, opts: { maxSentences?: number } = {}): SummaryResult {
  const sentences = splitSentences(text);
  const freq = new Map<string, number>();
  for (const s of sentences) for (const w of tokens(s)) freq.set(w, (freq.get(w) ?? 0) + 1);
  // Loop, not Math.max(...values): spreading ~100k+ entries overflows the call stack.
  let top = 1;
  for (const n of freq.values()) if (n > top) top = n;

  // Clamp: a negative count would make slice(0, want) drop sentences from the end instead.
  const want = Math.max(0, opts.maxSentences ?? Math.min(3, Math.max(1, Math.ceil(sentences.length * 0.3))));
  const scored = sentences.map((s, index) => {
    const ws = tokens(s);
    const score = ws.length === 0 ? 0 : ws.reduce((acc, w) => acc + (freq.get(w) ?? 0) / top, 0) / Math.sqrt(ws.length);
    // slight lead bias: news-style text puts key facts first
    return { s, index, score: score * (index === 0 ? 1.15 : 1) };
  });
  const picked = [...scored]
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, want)
    .sort((a, b) => a.index - b.index)
    .map((x) => x.s);

  const keywords = [...freq.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, 5)
    .map(([w]) => w);

  return { summary: picked.join(" "), sentences: picked, keywords, inputSentences: sentences.length };
}
