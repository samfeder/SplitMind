// A small scanner for the regex literals in a TypeScript source (the TypeScript compiler API is not available to tests:
// TypeScript 7 ships as a native binary). It skips comments, strings and template text, and decides whether a "/" starts
// a regex by the token before it. It is for the "the origin predicate is the only origin check" source tests (#213,
// #219), which must catch any regex literal that mentions http, not only one that starts with ^https?:.
//
// Limits (it is a heuristic, not a parser; do not grow it into one):
// - A regex right after ")" is read as a division: `if (x) /http/.test(y)` is missed.
// - A regex at the start of a line after a statement with no semicolon (ASI) is read as a division when the last token was
//   a word, ")" or "]": `x = y\n/http/.test(z)` is missed.
// - After a postfix `++` or `--` a division "/" is taken for the start of a regex (the last character is "+" or "-"), so
//   `a++ / b / c` reads "/ b /" as a literal and can report a bogus one.
// - `new RegExp("https?:")` and other regexes built from strings are not literals and are not seen.
// The scripts under test are written so these cases do not occur; the scanner's own tests below pin what it does catch.

const BEFORE_REGEX = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);
const KEYWORDS_BEFORE_REGEX = new Set(["return", "typeof", "case", "in", "of", "void", "delete", "throw", "else", "do", "yield", "await"]);

/** The source text between the slashes of every regex literal in `source`, flags excluded, in order. */
export function regexLiterals(source: string): string[] {
  const found: string[] = [];
  // Brace depth at each open "${" inside a template literal; a "}" at that depth returns to the template text.
  const templates: number[] = [];
  let depth = 0;
  let last = ""; // the last significant character outside comments and strings
  let lastWord = ""; // the identifier that just ended, if the last token was a word
  let i = 0;

  const skipQuoted = (quote: string): void => {
    i++;
    while (i < source.length && source[i] !== quote) i += source[i] === "\\" ? 2 : 1;
    i++;
  };
  const skipTemplateText = (): void => {
    // Positioned just after a "`" or after the "}" that closes a "${": runs to the next "${" or the closing "`".
    while (i < source.length) {
      const char = source[i]!;
      if (char === "\\") i += 2;
      else if (char === "`") {
        i++;
        return;
      } else if (char === "$" && source[i + 1] === "{") {
        i += 2;
        templates.push(depth);
        depth++;
        return;
      } else i++;
    }
  };

  while (i < source.length) {
    const char = source[i]!;
    const next = source[i + 1];
    if (/\s/.test(char)) {
      i++;
    } else if (char === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
    } else if (char === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
    } else if (char === '"' || char === "'") {
      skipQuoted(char);
      last = '"';
      lastWord = "";
    } else if (char === "`") {
      i++;
      skipTemplateText();
      last = i >= 2 && source.slice(i - 2, i) === "${" ? "{" : "`";
      lastWord = "";
    } else if (char === "}" && templates.length > 0 && templates[templates.length - 1] === depth - 1) {
      templates.pop();
      depth--;
      i++;
      skipTemplateText();
      last = i >= 2 && source.slice(i - 2, i) === "${" ? "{" : "`";
      lastWord = "";
    } else if (char === "/" && (last === "" || BEFORE_REGEX.has(last) || KEYWORDS_BEFORE_REGEX.has(lastWord))) {
      let end = i + 1;
      let inClass = false;
      while (end < source.length && (inClass || source[end] !== "/")) {
        if (source[end] === "\\") end++;
        else if (source[end] === "[") inClass = true;
        else if (source[end] === "]") inClass = false;
        end++;
      }
      found.push(source.slice(i + 1, end));
      i = end + 1;
      while (i < source.length && /[a-z]/i.test(source[i]!)) i++;
      last = "/";
      lastWord = "";
    } else if (/[A-Za-z0-9_$]/.test(char)) {
      let end = i;
      while (end < source.length && /[A-Za-z0-9_$]/.test(source[end]!)) end++;
      lastWord = source.slice(i, end);
      last = "a";
      i = end;
    } else {
      if (char === "{") depth++;
      if (char === "}") depth--;
      last = char;
      lastWord = "";
      i++;
    }
  }
  return found;
}

/** The regex literals in `source` whose text contains "http", in any case. */
export function httpRegexLiterals(source: string): string[] {
  return regexLiterals(source).filter((literal) => /http/i.test(literal));
}
