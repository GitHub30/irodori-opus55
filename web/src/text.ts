// Text for the model: long text cut into sentences and groups of them, tags kept where they apply; and the editor's
// tag buttons.

export interface Chunk {
  text: string;
  /** Seconds of silence after it. */
  pause: number;
}

const ENDS = '。！？!?…‥';
const CLOSERS = '」』）)】〉》〕"\'”’';
/** A tag, which no split goes into: `[calm, measured narration]` holds a comma, and a tag may hold a `!` or `?`. */
const TAG = String.raw`\[[^\]\n]*\]|<\/?[a-zA-Z]+>`;
/**
 * A full stop that ends a sentence, as in English, Korean or Vietnamese: one before a space or the end, not 3.14's, and
 * not a title's or an initial's.
 */
const STOP = `(?<!\\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|e\\.g|i\\.e|[A-Z]))\\.(?=[${CLOSERS}]*(?:\\s|$))`;
const END = `(?:[${ENDS}]|${STOP})+[${CLOSERS}]*`;
/** Text up to and with a sentence's end, its tags whole. */
const SENTENCE = new RegExp(`(?:${TAG}|(?!${STOP})[^${ENDS}\\[<]|[\\[<])+(?:${END})?|${END}`, 'g');
const CLAUSE = new RegExp(`(?:${TAG}|[^、，,\\[<]|[\\[<])+[、，,]*|[、，,]+`, 'g');
const LEADING_TAGS = /^(?:\s*\[[^\]\n]*\])+/;
const SCOPE = /<(\/?)([a-z]+)>/gi;

/** The text without its tags: what is spoken. */
export const spoken = (s: string) => s.replace(/\[[^\]\n]*\]|<\/?[a-z]+>/gi, '').replace(/\s+/g, '');

const LATIN = /\p{Script=Latin}/u;

/** About how long a text takes to say, in the characters of Japanese: a tag takes no time, and a Latin letter half. */
export function size(s: string): number {
  let n = 0;
  for (const c of spoken(s)) n += LATIN.test(c) ? 0.5 : 1;
  return n;
}

/** Splits a sentence that is too long at its commas, into parts of about `limit` in size(). */
function atCommas(sentence: string, limit: number): string[] {
  const pieces = sentence.match(CLAUSE) ?? [sentence];
  const out: string[] = [];
  for (const p of pieces) {
    if (out.length && size(out[out.length - 1]) + size(p) <= limit) out[out.length - 1] += p;
    else out.push(p);
  }
  return out;
}

/** Scoped tags open at the end of each part are closed there and opened again at the next. */
function balance(parts: string[]): string[] {
  let open: string[] = [];
  return parts.map((part) => {
    const prefix = open.map((t) => `<${t}>`).join('');
    const stack = [...open];
    for (const m of part.matchAll(SCOPE)) {
      const name = m[2].toLowerCase();
      if (!m[1]) stack.push(name);
      else {
        const at = stack.lastIndexOf(name);
        if (at >= 0) stack.splice(at, 1);
      }
    }
    open = stack;
    const suffix = [...stack].reverse().map((t) => `</${t}>`).join('');
    return prefix + part + suffix;
  });
}

/**
 * The text in chunks to speak one after another. Short text is one chunk. Otherwise the first chunk is the first
 * sentence, so that speech starts soon, and the others gather sentences up to `limit` in size(). A paragraph's leading
 * delivery tags go to each of its chunks.
 */
export function splitText(input: string, pause: number, limit = 60): Chunk[] {
  const paragraphs = input
    .replace(/\r\n?/g, '\n')
    .split(/\n+/)
    .map((p) => p.trim())
    .filter((p) => spoken(p).length > 0);
  // Short text is said at once.
  if (paragraphs.length === 1 && size(paragraphs[0]) <= limit) return [{ text: paragraphs[0], pause: 0 }];
  const chunks: Chunk[] = [];
  paragraphs.forEach((paragraph, pi) => {
    const lead = LEADING_TAGS.exec(paragraph)?.[0].trim() ?? '';
    // Each keeps the space before it, which joining sentences of English needs.
    let sentences = (paragraph.match(SENTENCE) ?? [paragraph]).filter((s) => s.trim());
    // A piece with nothing to speak (a tag after the last sentence, say) joins the one before it, or else the next.
    const merged: string[] = [];
    for (const s of sentences) {
      if (spoken(s).length === 0 && merged.length) merged[merged.length - 1] += s;
      else if (merged.length && spoken(merged[merged.length - 1]).length === 0) merged[merged.length - 1] += s;
      else merged.push(s);
    }
    sentences = merged.flatMap((s) => (size(s) > limit * 1.5 ? atCommas(s, limit) : [s]));
    const groups: string[] = [];
    // The text's first chunk is its first sentence, with the next ones only while it is a word or two.
    let first = chunks.length === 0;
    for (const s of sentences) {
      const last = groups.length - 1;
      if (last < 0) groups.push(s);
      else if (first) {
        if (size(groups[0]) < 8 && size(groups[0]) + size(s) <= limit) groups[0] += s;
        else {
          first = false;
          groups.push(s);
        }
      } else if (size(groups[last]) + size(s) <= limit) groups[last] += s;
      else groups.push(s);
    }
    balance(groups.map((g) => g.trim())).forEach((g, gi) => {
      const text = gi > 0 && lead && !LEADING_TAGS.test(g) ? lead + g : g;
      const lastOfParagraph = gi === groups.length - 1;
      chunks.push({ text, pause: lastOfParagraph ? (pi < paragraphs.length - 1 ? pause * 2 : 0) : pause });
    });
  });
  return chunks;
}

/** A chunk the model found too long, in two or more: at its sentences or commas, else in halves. */
export function splitAgain(chunk: Chunk, pause: number): Chunk[] {
  const lead = LEADING_TAGS.exec(chunk.text)?.[0].trim() ?? '';
  const body = chunk.text.slice(LEADING_TAGS.exec(chunk.text)?.[0].length ?? 0);
  let parts = (body.match(SENTENCE) ?? [body]).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) parts = atCommas(body, size(body) / 2);
  if (parts.length < 2) {
    // Not inside a tag.
    let half = Math.ceil(body.length / 2);
    for (const m of body.matchAll(new RegExp(TAG, 'g'))) if (m.index < half && half < m.index + m[0].length) half = m.index;
    parts = [body.slice(0, half), body.slice(half)];
  }
  parts = parts.filter((p) => spoken(p).length > 0);
  if (parts.length < 2) return [chunk];
  return balance(parts).map((p, i, all) => ({ text: lead + p, pause: i === all.length - 1 ? chunk.pause : pause }));
}

/**
 * Puts `text` in place of start..end as typing would, so that undo takes it back; where the browser cannot, as
 * setRangeText, which undo does not see.
 */
export function replaceText(area: HTMLTextAreaElement, text: string, start: number, end: number, select: 'end' | [number, number] = 'end') {
  area.focus();
  area.setSelectionRange(start, end);
  // insertText with nothing to insert would only delete; it fires its own input event.
  let typed = false;
  try {
    typed = text !== '' && document.execCommand('insertText', false, text);
  } catch {
    typed = false;
  }
  if (!typed) {
    area.setRangeText(text, start, end, 'end');
    area.dispatchEvent(new Event('input', { bubbles: true }));
  }
  if (select !== 'end') area.setSelectionRange(select[0], select[1]);
}

/** A delivery tag goes at the start of the line, in place of the one there; any other tag at the cursor. */
export function insertTag(area: HTMLTextAreaElement, tag: string, delivery: boolean) {
  const { selectionStart: start, selectionEnd: end, value } = area;
  if (!delivery) {
    replaceText(area, tag, start, end, 'end');
    return;
  }
  const lineStart = value.lastIndexOf('\n', start - 1) + 1;
  const existing = /^\s*\[[^\]\n]*\]/.exec(value.slice(lineStart));
  const to = existing ? lineStart + existing[0].length : lineStart;
  replaceText(area, tag, lineStart, to, [start - (to - lineStart) + tag.length, end - (to - lineStart) + tag.length].map((n) => Math.max(lineStart + tag.length, n)) as [number, number]);
}

/** Wraps the selection in a scoped tag; with none, leaves the cursor between the two. */
export function wrapTag(area: HTMLTextAreaElement, name: string) {
  const { selectionStart: start, selectionEnd: end, value } = area;
  const open = `<${name}>`;
  const inner = value.slice(start, end);
  replaceText(area, `${open}${inner}</${name}>`, start, end, inner ? 'end' : [start + open.length, start + open.length]);
}

/** The sample texts, in Japanese, which the model speaks. */
export const SAMPLES: Record<string, string> = {
  greeting: '[cheerful and animated]おはようございます！今日も一日、よろしくお願いします。',
  news: '[calm, matter-of-fact]明日の天気です。関東地方は朝から晴れて、日中は二十度近くまで気温が上がる見込みです。',
  story: '[calm, measured narration]むかしむかし、ある山のふもとに、小さな村がありました。[pause]村には、星を数えるのが好きな少女が住んでいました。',
  gentle: '<whisper>[tender, breathy]ねえ、ちょっとだけ、秘密の話をしてもいい？</whisper>',
};
