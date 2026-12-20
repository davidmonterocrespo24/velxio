/**
 * A program cut into pieces, each with what it is, so that the page of an
 * example can show it in the editor's colours. A few hundred bytes on purpose:
 * it goes with every one of those pages, and the editor's own highlighter
 * weighs more than a whole page.
 *
 * It tells words apart, it does not parse: no lookbehind (Safari has it only
 * since 16.4), and every pattern reads the text once.
 */

export type CodeKind = 'comment' | 'string' | 'number' | 'keyword' | 'directive' | 'type' | 'function' | 'constant';

export interface CodePiece {
  text: string;
  /** What it is. Nothing for names, signs and spaces. */
  kind?: CodeKind;
}

interface Language {
  /** Groups named after what they match; `word` is looked up in `keywords`. */
  pattern: RegExp;
  keywords: Set<string>;
}

const words = (list: string): Set<string> => new Set(list.split(' '));

/** Quoted text to its closing quote, or to the end of the line. */
const QUOTED = String.raw`"(?:[^"\\\n]|\\[\s\S])*"?|'(?:[^'\\\n]|\\[\s\S])*'?`;
/** The end of the text: the page can cut a long program in the middle of a comment. */
const END = String.raw`(?![\s\S])`;
const BLOCK_COMMENT = String.raw`\/\*[\s\S]*?(?:\*\/|${END})`;
const WORD = String.raw`(?<word>[A-Za-z_]\w*)`;

const CPP: Language = {
  pattern: new RegExp(
    [
      String.raw`(?<comment>\/\/.*|${BLOCK_COMMENT})`,
      String.raw`(?<directive>^[ \t]*#[ \t]*\w+)`,
      String.raw`(?<string>R"(?<mark>[^()\\\s"]{0,16})\([\s\S]*?(?:\)\k<mark>"|${END})|${QUOTED})`,
      String.raw`(?<number>0[xX][\da-fA-F']+[uUlL]*|0[bB][01']+[uUlL]*|(?:\d+(?:'\d+)*(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[uUlLfF]*)`,
      WORD,
    ].join('|'),
    'gm',
  ),
  keywords: words(
    'alignas asm auto bool break case catch char class const const_cast constexpr continue default delete do double ' +
      'dynamic_cast else enum explicit extern false float for friend goto if inline int long mutable namespace new ' +
      'noexcept nullptr operator override private protected public register reinterpret_cast return short signed sizeof ' +
      'static static_assert static_cast struct switch template this throw true try typedef typename union unsigned using ' +
      'virtual void volatile while',
  ),
};

const PYTHON: Language = {
  pattern: new RegExp(
    [
      String.raw`(?<comment>#.*)`,
      String.raw`(?<directive>^[ \t]*@[\w.]+)`,
      String.raw`(?<string>[rbfuRBFU]{0,2}(?:"""[\s\S]*?(?:"""|${END})|'''[\s\S]*?(?:'''|${END})|${QUOTED}))`,
      String.raw`(?<number>0[xX][\da-fA-F_]+|0[bB][01_]+|(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?j?)`,
      WORD,
    ].join('|'),
    'gm',
  ),
  keywords: words(
    'False None True and as assert async await break class continue def del elif else except finally for from global if ' +
      'import in is lambda nonlocal not or pass raise return try while with yield',
  ),
};

/** The first word of a line is the instruction, or the name of a place when a colon ends it. */
const ASSEMBLY: Language = {
  pattern: new RegExp(
    [
      String.raw`(?<comment>;.*|\/\/.*|${BLOCK_COMMENT})`,
      String.raw`(?<function>^[A-Za-z_.][\w.]*:)`,
      String.raw`(?<directive>^[ \t]*(?:\.\w+|(?:ORG|EQU|DB|DW|DS|END)\b))`,
      String.raw`(?<keyword>^[ \t]+[A-Za-z]\w*)`,
      String.raw`(?<string>${QUOTED})`,
      String.raw`(?<number>0[xX][\da-fA-F]+|\d[\da-fA-F]*[hH]?)`,
      WORD,
    ].join('|'),
    'gm',
  ),
  keywords: new Set(),
};

const languageOf = (file: string): Language => (/\.py$/i.test(file) ? PYTHON : /\.(s|asm)$/i.test(file) ? ASSEMBLY : CPP);

/** What a word is, by how it is written and by the parenthesis that opens after it. */
function kindOfWord(word: string, language: Language, isCalled: boolean): CodeKind | undefined {
  if (language.keywords.has(word)) return 'keyword';
  if (language === ASSEMBLY) return undefined;
  if (language === CPP && /_t$|^byte$|^boolean$/.test(word)) return 'type';
  // In Python a capital that is called makes an object: Pin(2). In C++ it is a function: pixels.Color(0, 0, 9).
  if (isCalled && !(language === PYTHON && /^[A-Z]\w*[a-z]/.test(word))) return 'function';
  if (/^[A-Z]\w*[a-z]/.test(word)) return 'type';
  return /^[A-Z][A-Z\d_]+$/.test(word) ? 'constant' : undefined;
}

/** The program in `file`, in pieces that put together are the same text. */
export function codePieces(file: string, code: string): CodePiece[] {
  const language = languageOf(file);
  const pieces: CodePiece[] = [];
  let done = 0;
  const add = (from: number, to: number, kind: CodeKind): void => {
    if (from > done) pieces.push({ text: code.slice(done, from) });
    pieces.push({ text: code.slice(from, to), kind });
    done = to;
  };
  for (const found of code.matchAll(language.pattern)) {
    const { word, mark: _mark, ...rest } = found.groups!;
    const from = found.index!;
    const to = from + found[0].length;
    if (from < done) continue;
    if (word !== undefined) {
      const kind = kindOfWord(word, language, /^[ \t]*\(/.test(code.slice(to, to + 8)));
      if (kind) add(from, to, kind);
      continue;
    }
    add(from, to, Object.keys(rest).find((name) => rest[name] !== undefined) as CodeKind);
    // The file an #include names between < and > is text, as in quotes.
    const included = /include$/.test(found[0]) && /^[ \t]*<[^>\n]*>/.exec(code.slice(to, to + 200));
    if (included) add(to, to + included[0].length, 'string');
  }
  if (done < code.length) pieces.push({ text: code.slice(done) });
  return pieces;
}
