// Hangul -> Latin using the Revised Romanization of Korean (2000), deterministic.
// Covers liaison, nasalization, liquidization, ㅎ aspiration/elision and ㄷ/ㅌ palatalization.

const HANGUL_START = 0xac00;
const HANGUL_END = 0xd7a3;

const INITIALS = ["g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h"];
const INITIAL_JAMO = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";
const MEDIALS = [
  "a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae",
  "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i",
];
const FINAL_JAMO = ["", "ㄱ", "ㄲ", "ㄳ", "ㄴ", "ㄵ", "ㄶ", "ㄷ", "ㄹ", "ㄺ", "ㄻ", "ㄼ", "ㄽ", "ㄾ", "ㄿ", "ㅀ", "ㅁ", "ㅂ", "ㅄ", "ㅅ", "ㅆ", "ㅇ", "ㅈ", "ㅊ", "ㅋ", "ㅌ", "ㅍ", "ㅎ"];

// Representative sound of a final when not followed by a vowel.
const FINAL_SOUND: Record<string, string> = {
  "": "", "ㄱ": "k", "ㄲ": "k", "ㄳ": "k", "ㄺ": "k", "ㅋ": "k",
  "ㄴ": "n", "ㄵ": "n", "ㄶ": "n",
  "ㄷ": "t", "ㅅ": "t", "ㅆ": "t", "ㅈ": "t", "ㅊ": "t", "ㅌ": "t", "ㅎ": "t",
  "ㄹ": "l", "ㄼ": "l", "ㄽ": "l", "ㄾ": "l", "ㅀ": "l",
  "ㅁ": "m", "ㄻ": "m",
  "ㅂ": "p", "ㅍ": "p", "ㅄ": "p", "ㄿ": "p",
  "ㅇ": "ng",
};

// Final followed by a vowel: [part that stays, part that moves to the next syllable].
const LIAISON: Record<string, [string, string]> = {
  "ㄱ": ["", "g"], "ㄲ": ["", "kk"], "ㄳ": ["k", "s"], "ㄴ": ["", "n"], "ㄵ": ["n", "j"], "ㄶ": ["", "n"],
  "ㄷ": ["", "d"], "ㄹ": ["", "r"], "ㄺ": ["l", "g"], "ㄻ": ["l", "m"], "ㄼ": ["l", "b"], "ㄽ": ["l", "s"],
  "ㄾ": ["l", "t"], "ㄿ": ["l", "p"], "ㅀ": ["", "r"], "ㅁ": ["", "m"], "ㅂ": ["", "b"], "ㅄ": ["p", "s"],
  "ㅅ": ["", "s"], "ㅆ": ["", "ss"], "ㅇ": ["ng", ""], "ㅈ": ["", "j"], "ㅊ": ["", "ch"], "ㅋ": ["", "k"],
  "ㅌ": ["", "t"], "ㅍ": ["", "p"], "ㅎ": ["", ""],
};

const ASPIRATED: Record<string, string> = { "ㄱ": "k", "ㄷ": "t", "ㅂ": "p", "ㅈ": "ch" };

interface Syllable {
  initial: string; // jamo
  medial: number;
  final: string; // jamo or ""
}

function decompose(ch: string): Syllable | null {
  const code = ch.codePointAt(0)!;
  if (code < HANGUL_START || code > HANGUL_END) return null;
  const offset = code - HANGUL_START;
  return {
    initial: INITIAL_JAMO[Math.floor(offset / 588)],
    medial: Math.floor((offset % 588) / 28),
    final: FINAL_JAMO[offset % 28],
  };
}

const initialRoman = (jamo: string) => INITIALS[INITIAL_JAMO.indexOf(jamo)];
const startsWithI = (medial: number) => MEDIALS[medial] === "i";

/** Romanize the boundary between a final consonant and the next syllable's initial. */
function joinBoundary(final: string, next: Syllable): [string, string] {
  const init = next.initial;
  if (final === "") return ["", initialRoman(init)];
  const sound = FINAL_SOUND[final];

  if (init === "ㅇ") {
    // palatalization: ㄷ/ㅌ + 이 -> j/ch
    if (startsWithI(next.medial) && (final === "ㄷ" || final === "ㅌ")) return ["", final === "ㄷ" ? "j" : "ch"];
    return LIAISON[final];
  }
  if (init === "ㅎ") {
    if (final === "ㄷ" && startsWithI(next.medial)) return ["", "ch"];
    if (ASPIRATED[final]) return ["", ASPIRATED[final]];
    if (sound === "t") return ["", "t"]; // ㅅ/ㅆ/ㅊ/ㅌ + ㅎ -> ㅌ (못하다 motada, 깨끗하다 kkaekkeutada)
    if (final === "ㄺ") return ["l", "k"];
    if (final === "ㄼ") return ["l", "p"];
    if (final === "ㄶ" || final === "ㅀ") return [final === "ㄶ" ? "n" : "l", "h"];
    return [sound, "h"];
  }
  if (final === "ㅎ" || final === "ㄶ" || final === "ㅀ") {
    const keep = final === "ㅎ" ? "" : final === "ㄶ" ? "n" : "l";
    if (ASPIRATED[init]) return [keep, ASPIRATED[init]];
    if (init === "ㄴ") return [final === "ㅀ" ? "l" : "n", final === "ㅀ" ? "l" : "n"];
    if (init === "ㅅ") return [keep, "ss"];
  }
  if (init === "ㄴ" || init === "ㅁ") {
    if (sound === "l" && init === "ㄴ") return ["l", "l"];
    const nasal = sound === "k" ? "ng" : sound === "t" ? "n" : sound === "p" ? "m" : sound;
    return [nasal, initialRoman(init)];
  }
  if (init === "ㄹ") {
    if (sound === "n" || sound === "l") return ["l", "l"];
    const nasal = sound === "k" ? "ng" : sound === "t" ? "n" : sound === "p" ? "m" : sound;
    return [nasal, "n"];
  }
  return [sound, initialRoman(init)];
}

function romanizeWord(word: string): string {
  const syllables = Array.from(word).map(decompose) as Syllable[];
  let out = "";
  let carriedInitial = initialRoman(syllables[0].initial);
  for (let i = 0; i < syllables.length; i++) {
    const s = syllables[i];
    out += carriedInitial + MEDIALS[s.medial];
    const next = syllables[i + 1];
    if (!next) {
      out += FINAL_SOUND[s.final];
      break;
    }
    const [keep, moved] = joinBoundary(s.final, next);
    out += keep;
    carriedInitial = moved;
  }
  return out;
}

export interface RomanizeResult {
  romanized: string;
  hangulWords: number;
}

/** Romanize every Hangul run in `text`; other characters pass through unchanged. */
export function romanize(text: string, opts: { capitalize?: boolean } = {}): RomanizeResult {
  let hangulWords = 0;
  const romanized = text.replace(/[가-힣]+/g, (word) => {
    hangulWords += 1;
    const r = romanizeWord(word);
    return opts.capitalize ? r.charAt(0).toUpperCase() + r.slice(1) : r;
  });
  return { romanized, hangulWords };
}

export const containsHangul = (text: string) => /[가-힣]/.test(text);
