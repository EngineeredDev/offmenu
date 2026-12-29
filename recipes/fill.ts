// The token filler of recipes: parameter checks, the template's tokens and blocks, and the manifest
// text `offmenu install` writes. The portal copies this file into its image beside catalog.json and
// renders the same text, so it imports nothing at all: no node: module, no other file of this repository. The patterns
// it repeats from manifest/schema.json and manifest/validate.ts are checked against those files by recipes.test.ts.
//
// What makes a value safe here, whatever the template says:
// - a token stands only inside a single-quoted YAML value, and its value is written with ' doubled, so it ends no string;
// - no value holds a newline, a control or an invisible character, so it can start no line and add no field;
// - a parameter value holds no quote at all and no "{{", and tokens are replaced in one pass, so a value is never read
//   again as a token;
// - a token that stands in a command (command, processes.*.command, release.command) gets a value with no space and no
//   shell syntax, checked on the value itself.
// recipes/recipes.ts then checks the whole text with the manifest validator before anything is written.

/** A refusal of the filler: `code` is the stable string `offmenu install --json` reports. */
export class FillError extends Error {
  declare code: "param_invalid" | "param_required" | "usage" | "template";
  constructor(code: FillError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export type ParamType = "enum" | "integer" | "email" | "host" | "url" | "string";

/** One parameter of recipe.yaml (`parameters.<key>`). */
export interface ParamDef {
  description: string;
  type: ParamType;
  values?: string[];
  pattern?: string;
  default?: string;
  required?: true;
}

/** What the filler reads of a recipe: recipe.yaml's fields, or the same fields of a catalog.json entry. */
export interface FillRecipe {
  name: string;
  version: number;
  summary: string;
  parameters?: Record<string, ParamDef>;
  access?: { requireGroup?: true };
}

/** The installation's values the tokens need. */
export interface FillContext {
  /** The configuration's `domain`. */
  domain: string;
  profile: "cloud" | "local";
  /** The local profile's laptop port (configuration `local.port`); 80 when absent. */
  localPort?: number;
  /** The configuration's `cluster.podRange`. */
  podRange: string;
  /** The project in the name of a tier 1 app's bucket (configuration `tier1.secretsProject`); absent without the gcp group, and then no recipe gets `{{bucket}}`. */
  filesProject?: string;
}

/** What the installer chose: the options of `offmenu install`, or the portal's form. */
export interface InstallerInput {
  name: string;
  owner: string;
  coOwner?: string;
  /** --description; the recipe's summary when absent. */
  description?: string;
  groups: string[];
  users: string[];
  everyone: boolean;
  serviceAccounts: string[];
  /** --param <key>=<value>, as given (defaults are not listed here). */
  params: Record<string, string>;
}

/** The manifest install writes: its text, the header line, the filled template and the parameter values used. */
export interface Rendered {
  text: string;
  header: string;
  filledTemplate: string;
  params: Record<string, string>;
  access: ManifestAccess | null;
}

export interface ManifestAccess {
  everyone?: true;
  groups?: string[];
  users?: string[];
  serviceAccounts?: string[];
}

export const INSTALLER_TOKENS = ["name", "owner", "host", "origin", "group", "podRange", "bucket"] as const;
export const PARAM_KEY = /^[a-z][a-zA-Z0-9]{0,31}$/;
export const PARAM_TYPES: ParamType[] = ["enum", "integer", "email", "host", "url", "string"];

// manifest/schema.json $defs.email (any domain) and $defs.egressHost; the url rule.
export const EMAIL_PATTERN = "^[a-z0-9]([a-z0-9._+-]{0,62}[a-z0-9])?@([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$";
export const HOST_PATTERN = "^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$";
export const URL_PATTERN = "^https?://[a-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$";
const INTEGER_PATTERN = "^-?(0|[1-9][0-9]{0,17})$";
const TYPE_PATTERNS: Partial<Record<ParamType, RegExp>> = {
  integer: new RegExp(INTEGER_PATTERN, "u"),
  email: new RegExp(EMAIL_PATTERN, "u"),
  host: new RegExp(HOST_PATTERN, "u"),
  url: new RegExp(URL_PATTERN, "u"),
};
const TYPE_RULES: Record<ParamType, string> = {
  enum: "one of the listed values",
  integer: "a whole number in decimal",
  email: "an email address in lowercase",
  host: "a host name in lowercase, such as example.com",
  url: "an http:// or https:// address with no query, such as https://example.com/path",
  string: "text that matches the parameter's pattern",
};

// The characters the checks refuse, as exact sets of code points; the regular expressions below are made from them, so
// the two cannot differ (recipes.test.ts also walks U+0000 to U+FFFF against the regular expressions written out).
/** manifest/validate.ts FORBIDDEN_CHAR plus LF, U+2028 and U+2029: C0 and C1 controls, DEL, zero-width and bidi controls, BOM. */
export const FORBIDDEN_SET: CharSet = [
  [0x00, 0x1f],
  [0x7f, 0x9f],
  [0x200b, 0x200f],
  [0x2028, 0x2029],
  [0x202a, 0x202e],
  [0x2066, 0x2069],
  [0xfeff, 0xfeff],
];
export const QUOTE_SET: CharSet = [
  [0x22, 0x22],
  [0x27, 0x27],
];
/** What a parameter value may never hold: a quote, a control or an invisible character. */
export const VALUE_UNSAFE_SET: CharSet = normalizeSet([...QUOTE_SET, ...FORBIDDEN_SET]);
/** Every code point JavaScript's \s matches. */
export const WHITESPACE_SET: CharSet = [
  [0x09, 0x0d],
  [0x20, 0x20],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff],
];
/** What a value in a command may not hold: whitespace and the shell's syntax (and [ ] #). */
export const SHELL_SET: CharSet = normalizeSet([
  ...WHITESPACE_SET,
  ...[...";&|$`'\"\\<>(){}*?![]#"].map((c): [number, number] => [c.codePointAt(0)!, c.codePointAt(0)!]),
]);
/** A regular expression that matches one character of `set`. */
function setRegex(set: CharSet): RegExp {
  const hex = (cp: number) => `\\u{${cp.toString(16)}}`;
  return new RegExp(`[${set.map(([lo, hi]) => (lo === hi ? hex(lo) : `${hex(lo)}-${hex(hi)}`)).join("")}]`, "u");
}
export const FORBIDDEN_CHAR = setRegex(FORBIDDEN_SET);
export const SHELL_UNSAFE = setRegex(SHELL_SET);
// manifest/validate.ts SECRET_NAME and SECRET_VALUE: a parameter is never a secret.
const SECRET_NAME = /(^|_)(SECRET|SECRETS|PASSWORD|PASSWD|PASS|PWD|TOKEN|TOKENS|PRIVATE|CREDENTIAL|CREDENTIALS|APIKEY|DSN)(_|$)|ACCESS_KEY|API_KEY|_KEY$|^KEY$/;
const SECRET_VALUE: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]+-----/, "a PEM block"],
  [/[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@/i, "a URL with a password"],
  [/(?=[A-Za-z0-9+/=_]*[0-9])(?=[A-Za-z0-9+/=_]*[A-Za-z])[A-Za-z0-9+/=_]{32,}/, "a long unbroken token"],
];
export const MAX_VALUE = 1024;
/** A string parameter's value is at most this long, so its pattern runs on bounded input (the portal runs it too). */
export const MAX_STRING_VALUE = 200;

// ---------------------------------------------------------------------------------------------
// The pattern format of a string parameter. A small closed grammar, matched by the
// one-pass matcher below and never by RegExp: it runs on what an installer (or a portal visitor) types, so it must be
// fast on any input. It is fast by construction: no input position can be matched two ways (the determinism rule),
// so the matcher reads each character once and never goes back.
//
//   pattern := "^" unit+ "$"
//   unit    := item | group
//   item    := atom quant?
//   group   := "(" "?:"? literal item+ ")" quant?        the literal (the separator) has no quantifier; no nesting
//   atom    := literal | class
//   literal := a character other than \ ^ $ . | ? * + ( ) [ ] { }, or \ followed by an ASCII punctuation character
//   class   := "[" (char | char "-" char)+ "]"          char: other than ] \ (and not ^ first), or \ and punctuation
//   quant   := "?" | "{" n "}" | "{" m "," n "}"         0 <= m <= n, 1 <= n <= 200

/** A set of code points as sorted, disjoint, inclusive ranges. */
export type CharSet = [number, number][];
interface PatternItem {
  kind: "item";
  set: CharSet;
  min: number;
  max: number;
}
interface PatternGroup {
  kind: "group";
  sep: number;
  items: PatternItem[];
  min: number;
  max: number;
}
type PatternUnit = PatternItem | PatternGroup;
/** A pattern of the format, parsed and checked: what matchPattern runs. */
export interface Pattern {
  units: PatternUnit[];
}

export const MAX_PATTERN_REPEAT = 200;
const SURROGATES: CharSet = [[0xd800, 0xdfff]];
const META = new Set("\\^$.|?*+()[]{}");
const PUNCTUATION = /^[!-/:-@[-`{-~]$/u;

function normalizeSet(ranges: CharSet): CharSet {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out: CharSet = [];
  for (const [lo, hi] of sorted) {
    const last = out[out.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else out.push([lo, hi]);
  }
  return out;
}
export const setHas = (set: CharSet, cp: number): boolean => set.some(([lo, hi]) => cp >= lo && cp <= hi);
const setUnion = (...sets: CharSet[]): CharSet => normalizeSet(sets.flat().map(([lo, hi]) => [lo, hi] as [number, number]));
/** The first code point in both sets (exact: ranges compared, nothing sampled), or null. */
export const setOverlap = (a: CharSet, b: CharSet): number | null => {
  for (const [alo, ahi] of a) for (const [blo, bhi] of b) if (alo <= bhi && blo <= ahi) return Math.max(alo, blo);
  return null;
};
const showChar = (cp: number): string => JSON.stringify(String.fromCodePoint(cp));

class PatternRefusal extends Error {}

/** Parses a pattern of the format; throws PatternRefusal with what is outside it. */
function parsePattern(source: string): Pattern {
  const cps = [...source];
  let i = 0;
  const refuse = (what: string): never => {
    throw new PatternRefusal(what);
  };
  if (cps[0] !== "^") refuse("does not start with ^");
  i = 1;
  const escaped = (): number => {
    const c = cps[i + 1];
    if (c === undefined || !PUNCTUATION.test(c)) refuse(`uses the escape \\${c ?? ""}; only \\ and a punctuation character (such as \\. \\- \\/) are allowed`);
    i += 2;
    return c!.codePointAt(0)!;
  };
  const literal = (): number | null => {
    const c = cps[i];
    if (c === "\\") return escaped();
    if (c === undefined || META.has(c)) return null;
    if (setHas(SURROGATES, c.codePointAt(0)!)) refuse("has a surrogate code point (U+D800 to U+DFFF), which is not a character");
    i += 1;
    return c.codePointAt(0)!;
  };
  const classSet = (): CharSet => {
    i += 1;
    if (cps[i] === "^") refuse("uses a negated class [^...]; list the characters allowed");
    const ranges: CharSet = [];
    const classChar = (): number => {
      const c = cps[i];
      if (c === undefined) refuse("has a class [ with no ]");
      if (c === "\\") return escaped();
      i += 1;
      return c!.codePointAt(0)!;
    };
    while (cps[i] !== "]") {
      const lo = classChar();
      if (cps[i] === "-" && cps[i + 1] !== "]" && cps[i + 1] !== undefined) {
        i += 1;
        const hi = classChar();
        if (hi < lo) refuse(`has the range ${showChar(lo)}-${showChar(hi)}, which runs backwards`);
        ranges.push([lo, hi]);
      } else ranges.push([lo, lo]);
    }
    i += 1;
    if (!ranges.length) refuse("has an empty class []");
    const set = normalizeSet(ranges);
    if (setOverlap(set, SURROGATES) !== null) refuse("has a class with surrogate code points (U+D800 to U+DFFF), which are not characters");
    return set;
  };
  const quantifier = (): { min: number; max: number } => {
    const c = cps[i];
    if (c === "*" || c === "+") refuse(`uses ${c}; give a bound instead, such as {1,20}`);
    if (c === "?") {
      i += 1;
      if (cps[i] === "?" || cps[i] === "+") refuse("uses a lazy or possessive quantifier");
      return { min: 0, max: 1 };
    }
    if (c !== "{") return { min: 1, max: 1 };
    const m = /^\{(\d{1,4})(?:,(\d{0,4}))?\}/.exec(cps.slice(i, i + 11).join(""));
    if (!m) refuse("has a { that is not {n} or {m,n}");
    if ([m![1], m![2] ?? ""].some((n) => /^0\d/.test(n))) refuse(`has {${m![0].slice(1, -1)}}; write a count with no leading zero`);
    const min = Number(m![1]);
    if (m![2] === "") refuse(`uses {${min},}; give an upper bound, at most ${MAX_PATTERN_REPEAT}`);
    const max = m![2] === undefined ? min : Number(m![2]);
    if (max < 1 || max > MAX_PATTERN_REPEAT || min > max)
      refuse(`has {${m![0].slice(1, -1)}}; a bound is {n} or {m,n} with m <= n and 1 <= n <= ${MAX_PATTERN_REPEAT}`);
    i += m![0].length;
    if (cps[i] === "?" || cps[i] === "+") refuse("uses a lazy or possessive quantifier");
    return { min, max };
  };
  const item = (): PatternItem | null => {
    const c = cps[i];
    let set: CharSet;
    if (c === "[") set = classSet();
    else {
      const cp = literal();
      if (cp === null) return null;
      set = [[cp, cp]];
    }
    return { kind: "item", set, ...quantifier() };
  };
  const units: PatternUnit[] = [];
  while (i < cps.length) {
    const c = cps[i];
    if (c === "$" && i === cps.length - 1) {
      if (!units.length) refuse("matches nothing between ^ and $");
      return { units };
    }
    if (c === "|") refuse("uses | (alternation); use type enum for a list of values");
    if (c === "(") {
      i += 1;
      if (cps[i] === "?") {
        if (cps[i + 1] !== ":") refuse("uses a lookaround or a named group");
        i += 2;
      }
      const sep = literal();
      if (sep === null) refuse("has a group that does not start with a separator (one plain character, such as , or -)");
      if (["?", "{", "*", "+"].includes(cps[i])) refuse("quantifies a group's separator; the separator is one character, once");
      const items: PatternItem[] = [];
      while (cps[i] !== ")") {
        if (cps[i] === "(") refuse("nests a group in a group");
        if (cps[i] === "|") refuse("uses | (alternation); use type enum for a list of values");
        const inner = item();
        if (!inner) refuse(cps[i] === undefined ? "has a ( with no )" : `has ${JSON.stringify(cps[i])} where a character or a class is expected`);
        items.push(inner!);
      }
      i += 1;
      if (!items.length) refuse("has a group with only a separator");
      units.push({ kind: "group", sep: sep!, items, ...quantifier() });
      continue;
    }
    const next = item();
    if (!next) refuse(c === "$" ? "has $ before the end" : `has ${JSON.stringify(c)} where a character, a class or a group is expected`);
    units.push(next!);
  }
  return refuse("does not end with $");
}

/** The characters that can start `units[from..]`, through optional units, with `after` when all of them are optional. */
function firstOf(units: PatternUnit[], from: number, after: CharSet): CharSet {
  const sets: CharSet[] = [];
  for (let k = from; k < units.length; k += 1) {
    const u = units[k];
    sets.push(u.kind === "item" ? u.set : [[u.sep, u.sep]]);
    if (u.min > 0) return setUnion(...sets);
  }
  return setUnion(...sets, after);
}

/**
 * The determinism rule: wherever a unit may stop or be skipped (a variable count, an optional unit, a group that may
 * repeat or end), the characters that continue it are none of those that can come next. `after`: what can follow
 * this sequence.
 */
function checkDeterminism(units: PatternUnit[], after: CharSet): void {
  units.forEach((u, k) => {
    const next = firstOf(units, k + 1, after);
    if (u.kind === "item") {
      const clash = u.min < u.max ? setOverlap(u.set, next) : null;
      if (clash !== null)
        throw new PatternRefusal(
          `can match ${showChar(clash)} two ways: a run of a repeated item may stop before it or take it; what follows must start with characters the run cannot take`,
        );
      return;
    }
    if (u.min < u.max && setHas(next, u.sep))
      throw new PatternRefusal(
        `can match ${showChar(u.sep)} two ways: the group's separator may start another round or what follows; choose a separator nothing after the group starts with`,
      );
    checkDeterminism(u.items, setUnion(u.max > 1 ? [[u.sep, u.sep]] : [], next));
  });
}

/** The pattern of the format, or why `source` is not one (a phrase, as "uses *; give a bound instead"). */
export function compilePattern(source: string): { pattern: Pattern; problem: null } | { pattern: null; problem: string } {
  try {
    const pattern = parsePattern(source);
    checkDeterminism(pattern.units, []);
    return { pattern, problem: null };
  } catch (error) {
    if (error instanceof PatternRefusal) return { pattern: null, problem: error.message };
    throw error;
  }
}

/** Why `source` is not a pattern of the format, or null. */
export const patternProblem = (source: string): string | null => compilePattern(source).problem;

/**
 * Whether `value` matches: one pass, each character read once (the determinism rule makes the greedy choice right).
 * `steps`, when given, counts the character comparisons made: a test reads it to check the work stays linear.
 */
export function matchPattern(pattern: Pattern, value: string, steps?: { count: number }): boolean {
  const cps = [...value].map((c) => c.codePointAt(0)!);
  let at = 0;
  const run = (item: PatternItem): boolean => {
    let count = 0;
    while (count < item.max && at < cps.length && (steps && (steps.count += 1), setHas(item.set, cps[at]))) {
      at += 1;
      count += 1;
    }
    return count >= item.min;
  };
  for (const unit of pattern.units) {
    if (unit.kind === "item") {
      if (!run(unit)) return false;
      continue;
    }
    let rounds = 0;
    while (rounds < unit.max && at < cps.length && (steps && (steps.count += 1), cps[at] === unit.sep)) {
      at += 1;
      if (!unit.items.every(run)) return false;
      rounds += 1;
    }
    if (rounds < unit.min) return false;
  }
  return at === cps.length;
}

/** Every character a value of the pattern can hold. */
export const patternChars = (pattern: Pattern): CharSet =>
  setUnion(...pattern.units.flatMap((u) => (u.kind === "item" ? [u.set] : [[[u.sep, u.sep]] as CharSet, ...u.items.map((i) => i.set)])));
/** The characters a value of the pattern can start with. */
export const patternFirst = (pattern: Pattern): CharSet => firstOf(pattern.units, 0, []);

/** A parameter key as an environment-style name (tenantHost: TENANT_HOST), for the secret-name rule. */
export const keyAsEnvName = (key: string): string => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
export const looksLikeSecretParam = (key: string): boolean => SECRET_NAME.test(keyAsEnvName(key));
export const secretValueReason = (value: string): string | null => SECRET_VALUE.find(([pattern]) => pattern.test(value))?.[1] ?? null;

/** A value for a message: JSON, cut at 60 characters, so a hostile value is shown, never acted on. */
export const shown = (value: string): string => {
  const text = JSON.stringify(value);
  return text.length > 60 ? `${text.slice(0, 57)}..."` : text;
};

/** Why `value` is not an allowed value of a parameter defined by `def`, or null. */
export function paramValueProblem(def: ParamDef, value: string): string | null {
  if (typeof value !== "string" || value.length === 0) return "is empty";
  if (value.length > MAX_VALUE) return `is ${value.length} characters; at most ${MAX_VALUE}`;
  if (FORBIDDEN_CHAR.test(value)) return "holds a newline, a control or an invisible character";
  if (/['"]/.test(value)) return "holds a quote";
  if (value.includes("{{") || value.includes("}}")) return 'holds "{{" or "}}"';
  if (def.type === "enum") {
    if (!(def.values ?? []).includes(value)) return `must be one of: ${(def.values ?? []).join(", ")}`;
  } else if (def.type === "string") {
    if (value.length > MAX_STRING_VALUE) return `is ${value.length} characters; a string parameter is at most ${MAX_STRING_VALUE}`;
    const compiled = def.pattern === undefined ? { pattern: null, problem: "is missing" } : compilePattern(def.pattern);
    if (compiled.pattern === null) return `cannot be checked: its pattern ${compiled.problem}`;
    if (!matchPattern(compiled.pattern, value)) return `must match ${def.pattern}`;
  } else if (!TYPE_PATTERNS[def.type]!.test(value)) return `must be ${TYPE_RULES[def.type]}`;
  const reason = secretValueReason(value);
  if (reason) return `looks like a secret (${reason}); a secret is never a parameter`;
  return null;
}

/**
 * The parameter values to fill: each given one checked, then the defaults. Throws FillError: an unknown key or a bad
 * value (param_invalid), a required one missing (param_required).
 */
export function checkParams(recipe: FillRecipe, given: Record<string, string>): Record<string, string> {
  const defs = recipe.parameters ?? {};
  const out: Record<string, string> = {};
  for (const key of Object.keys(given)) {
    if (!Object.hasOwn(defs, key)) {
      const known = Object.keys(defs);
      throw new FillError(
        "param_invalid",
        `--param ${key}: recipe ${recipe.name} has no such parameter (${known.length ? `it has: ${known.join(", ")}` : "it has none"})`,
      );
    }
  }
  for (const [key, def] of Object.entries(defs)) {
    const value = Object.hasOwn(given, key) ? given[key] : def.default;
    if (value === undefined) {
      if (def.required) throw new FillError("param_required", `--param ${key}: is required. ${def.description}`);
      continue;
    }
    const problem = paramValueProblem(def, value);
    if (problem) throw new FillError("param_invalid", `--param ${key}=${shown(value)}: ${problem}. ${def.description}`);
    out[key] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The template: its lines, blocks and tokens.

export const BLOCK_START = /^#@if param\.([A-Za-z0-9]+)$/;
export const BLOCK_END = "#@end";
const TOKEN = /\{\{([^{}]*)\}\}/g;
const PAIR = /^( *)([A-Za-z][A-Za-z0-9_-]*):(?: (.*))?$/;
const ITEM = /^( *)- ?(.*)$/;

/** One token in the template: where it stands. */
export interface TokenPlace {
  /** The text between the braces: `owner`, `param.role`. */
  token: string;
  line: number;
  /** The field it fills, as `env.GF_SERVER_ROOT_URL`, `command[]`, `processes.worker.command[]`. Null in a comment. */
  path: string | null;
  /** It stands inside a single-quoted value. */
  quoted: boolean;
  /** The block it is in (the parameter of the `#@if` line), or null. */
  block: string | null;
  /** It stands first in its value: in a command, a whole argument's start. */
  atStart: boolean;
}

/** One line of a template that holds YAML: where it sits. */
export interface TemplateLine {
  line: number;
  /** The field: `env.A`, or `egress.hosts[]` for a list item. */
  path: string;
  /** The field that holds it: `env`, `egress.hosts`, or "" at the top. */
  container: string;
  /** It has a value of its own (a `KEY: value` with a value, or a `- item`), so nothing can sit below it. */
  leaf: boolean;
  block: string | null;
}

/** One `#@if` block: its parameter and lines (1-based, the directive lines excluded). */
export interface Block {
  param: string;
  start: number;
  end: number;
}

/** Where a value may stand in a template, and which of those places is a command. */
export const TOKEN_PLACES = [
  /^env\.[A-Z][A-Z0-9_]*$/,
  /^command\[\]$/,
  /^processes\.[a-z][a-z0-9-]*\.command\[\]$/,
  /^release\.command\[\]$/,
  /^egress\.hosts\[\]$/,
];
export const COMMAND_PLACES = [/^command\[\]$/, /^processes\.[a-z][a-z0-9-]*\.command\[\]$/, /^release\.command\[\]$/];
export const isTokenPlace = (path: string | null): boolean => path !== null && TOKEN_PLACES.some((p) => p.test(path));
export const isCommandPlace = (path: string | null): boolean => path !== null && COMMAND_PLACES.some((p) => p.test(path));

/** The [start, end) of the single-quoted value that starts at `from` in `line`, or null when it is not one. */
function quotedSpan(line: string, from: number): [number, number] | null {
  if (line[from] !== "'") return null;
  for (let i = from + 1; i < line.length; i += 1) {
    if (line[i] !== "'") continue;
    if (line[i + 1] === "'") {
      i += 1;
      continue;
    }
    return [from + 1, i];
  }
  return null;
}

/**
 * The blocks and the tokens of a template, with the field each token fills. Throws FillError("template") for a block
 * that is not well formed: an unknown directive, a nested block, an `#@end` with no `#@if`, a block left open.
 */
export function scanTemplate(template: string): { blocks: Block[]; places: TokenPlace[]; lines: TemplateLine[]; text: string } {
  const lines = template.split("\n");
  const blocks: Block[] = [];
  const places: TokenPlace[] = [];
  const yamlLines: TemplateLine[] = [];
  const stack: { indent: number; key: string; open: boolean }[] = [];
  let block: Block | null = null;
  lines.forEach((text, index) => {
    const line = index + 1;
    const start = text.match(BLOCK_START);
    if (start) {
      if (block) throw new FillError("template", `line ${line}: #@if inside the block of line ${block.start - 1}; blocks do not nest`);
      block = { param: start[1], start: line + 1, end: line + 1 };
      return;
    }
    if (text === BLOCK_END) {
      if (!block) throw new FillError("template", `line ${line}: #@end with no #@if`);
      block.end = line;
      blocks.push(block);
      block = null;
      return;
    }
    if (/^\s*#@/.test(text))
      throw new FillError("template", `line ${line}: unknown directive ${shown(text.trim())}; only "#@if param.<key>" and "#@end", at the start of a line`);
    const inBlock = (block as Block | null)?.param ?? null;
    const found = [...text.matchAll(TOKEN)];
    const stray = text.replace(TOKEN, "").match(/\{\{|\}\}/);
    if (stray) places.push({ token: stray[0], line, path: null, quoted: false, block: inBlock, atStart: false });
    const trimmed = text.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      for (const m of found) places.push({ token: m[1], line, path: null, quoted: false, block: inBlock, atStart: false });
      return;
    }
    let path: string | null = null;
    let valueAt = -1;
    const pair = text.match(PAIR);
    const item = pair ? null : text.match(ITEM);
    if (pair) {
      const indent = pair[1].length;
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
      path = [...stack.map((s) => s.key), pair[2]].join(".");
      const value = (pair[3] ?? "").trim();
      const open = value === "" || value.startsWith("#");
      yamlLines.push({ line, path, container: stack.map((s) => s.key).join("."), leaf: !open, block: inBlock });
      stack.push({ indent, key: pair[2], open });
      valueAt = pair[3] === undefined ? -1 : text.length - pair[3].length + (pair[3].length - pair[3].trimStart().length);
    } else if (item) {
      const indent = item[1].length;
      while (stack.length && (stack[stack.length - 1].indent > indent || (stack[stack.length - 1].indent === indent && !stack[stack.length - 1].open)))
        stack.pop();
      const container = stack.map((s) => s.key).join(".");
      path = `${container}[]`;
      yamlLines.push({ line, path, container, leaf: true, block: inBlock });
      valueAt = item[1].length + (text.slice(item[1].length).startsWith("- ") ? 2 : 1);
    }
    const span = valueAt >= 0 ? quotedSpan(text, valueAt) : null;
    for (const m of found) {
      const at = m.index ?? 0;
      const quoted = span !== null && at >= span[0] && at + m[0].length <= span[1];
      places.push({ token: m[1], line, path, quoted, block: inBlock, atStart: span !== null && at === span[0] });
    }
  });
  if (block) throw new FillError("template", `line ${(block as Block).start - 1}: #@if param.${(block as Block).param} has no #@end`);
  return { blocks, places, lines: yamlLines, text: template };
}

/** The fields an `#@if` block may add lines to: env lines, egress hosts and secret names, never anything else. */
export const BLOCK_CONTAINERS = ["env", "egress.hosts", "secrets"];

/**
 * Why a block is not allowed, or null. A block holds only leaf lines (`KEY: value` with a value, or `- item`), all in
 * one of BLOCK_CONTAINERS, the field the line before the `#@if` is in (or is). So dropping a block removes those lines
 * and nothing else: no later line moves to another field, and every other field is the same whatever is set.
 */
export function blockProblem(scan: { blocks: Block[]; lines: TemplateLine[] }): { line: number; problem: string } | null {
  for (const block of scan.blocks) {
    const inside = scan.lines.filter((l) => l.line >= block.start && l.line < block.end);
    const before = [...scan.lines].reverse().find((l) => l.line < block.start - 1);
    const container = before ? (before.leaf ? before.container : before.path) : "";
    for (const line of inside) {
      if (!line.leaf)
        return { line: line.line, problem: `opens the field ${line.path} inside an #@if block; a block holds only lines with a value of their own` };
      if (line.container !== container)
        return {
          line: line.line,
          problem: `is in ${line.container || "the top level"}, not in ${container || "the top level"} where the line before the #@if is; a block adds lines to one field only`,
        };
      if (!BLOCK_CONTAINERS.includes(line.container))
        return { line: line.line, problem: `is in ${line.container || "the top level"}; a block may add lines only to ${BLOCK_CONTAINERS.join(", ")}` };
    }
  }
  return null;
}

/** The token names a template may hold: the installer's, and param.<key> for the recipe's parameters. */
export const knownToken = (token: string, recipe: FillRecipe): boolean =>
  (INSTALLER_TOKENS as readonly string[]).includes(token) || (token.startsWith("param.") && Object.hasOwn(recipe.parameters ?? {}, token.slice(6)));

/**
 * The template with its blocks kept or dropped and its tokens filled. `values` maps a token (`owner`, `param.role`) to
 * its value; a block stays when its parameter is in `values`. Throws FillError: a token in a place a value may not
 * stand (template), a token whose value is missing in a kept block (param_required), a value a command cannot take.
 */
export function fillTemplate(template: string, values: Record<string, string>, recipe: FillRecipe): string {
  const whole = scanTemplate(template);
  const blocked = blockProblem(whole);
  if (blocked) throw new FillError("template", `line ${blocked.line}: ${blocked.problem}`);
  for (const place of whole.places)
    if (!knownToken(place.token, recipe)) throw new FillError("template", `line ${place.line}: ${shown(place.token)} is not a token`);
  // The template as this run keeps it, tokens not yet filled: every place is judged where it stands in that text.
  const kept = (line: number) => whole.blocks.every((b) => line < b.start - 1 || line > b.end || Object.hasOwn(values, `param.${b.param}`));
  const keptLines = template.split("\n").filter((text, index) => !(BLOCK_START.test(text) || text === BLOCK_END || !kept(index + 1)));
  const keptText = keptLines.join("\n");
  const blockOf = new Map<string, string | null>();
  for (const place of whole.places) if (kept(place.line)) blockOf.set(place.token, blockOf.get(place.token) ?? place.block);
  for (const place of scanTemplate(keptText).places) {
    if (!place.quoted || !isTokenPlace(place.path))
      throw new FillError(
        "template",
        `{{${place.token}}} stands where no value may (${place.path ?? "a comment"}${place.quoted ? "" : ", or outside a single-quoted value"})`,
      );
    const value = Object.hasOwn(values, place.token) ? values[place.token] : undefined;
    if (value === undefined) {
      const block = blockOf.get(place.token) ?? null;
      if (block && place.token.startsWith("param."))
        throw new FillError("param_required", `--param ${place.token.slice(6)}: is required when --param ${block} is set`);
      throw new FillError(place.token === "group" ? "usage" : "param_required", `{{${place.token}}} has no value`);
    }
    if (FORBIDDEN_CHAR.test(value)) throw new FillError("usage", `{{${place.token}}}: the value holds a newline, a control or an invisible character`);
    if (isCommandPlace(place.path) && SHELL_UNSAFE.test(value))
      throw new FillError(
        place.token.startsWith("param.") ? "param_invalid" : "usage",
        `{{${place.token}}}=${shown(value)}: it stands in a command (${place.path}), so it may hold no space and no shell syntax`,
      );
    if (isCommandPlace(place.path) && place.atStart && value.startsWith("-"))
      throw new FillError(
        place.token.startsWith("param.") ? "param_invalid" : "usage",
        `{{${place.token}}}=${shown(value)}: it starts an argument of a command (${place.path}), so it may not start with -`,
      );
  }
  return keptLines.map((text) => text.replace(TOKEN, (_, token: string) => values[token].replaceAll("'", "''"))).join("\n");
}

// ---------------------------------------------------------------------------------------------
// The manifest text.

const sh = (value: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);
const AMBIGUOUS = /^(true|false|null|y|n|yes|no|on|off)$/i;
/** A YAML value: plain when that cannot be read as anything but this string, else single-quoted with ' doubled. */
export const yamlString = (value: string): string =>
  /^[A-Za-z][A-Za-z0-9._@+-]*$/.test(value) && !AMBIGUOUS.test(value) ? value : `'${value.replaceAll("'", "''")}'`;

/** `{{origin}}`: generator/records.ts siteUrl without the trailing slash. */
export const originOf = (context: FillContext, host: string): string =>
  context.profile === "local" ? `http://${host}${(context.localPort ?? 80) === 80 ? "" : `:${context.localPort}`}` : `https://${host}`;

/** The `access` the manifest gets: the options given, else the owner (and the co-owner). Null for a worker. */
export function accessOf(input: InstallerInput, worker: boolean): ManifestAccess | null {
  if (worker) return null;
  const access: ManifestAccess = {};
  const chosen = input.everyone || input.groups.length > 0 || input.users.length > 0;
  if (input.everyone) access.everyone = true;
  if (input.groups.length) access.groups = [...input.groups];
  if (input.users.length) access.users = [...input.users];
  if (!chosen) access.users = [input.owner, ...(input.coOwner ? [input.coOwner] : [])];
  if (input.serviceAccounts.length) access.serviceAccounts = [...input.serviceAccounts];
  return access;
}

/** The command that repeats an install: every option that changes the manifest, values quoted for a shell. */
export function installCommandLine(recipe: string, input: InstallerInput): string {
  const parts = ["offmenu", "install", recipe, "--name", input.name, "--owner", input.owner];
  if (input.coOwner) parts.push("--co-owner", input.coOwner);
  // --description=<text> in one word: a text that starts with - would read as an option after a separate --description.
  if (input.description !== undefined) parts.push(`--description=${input.description}`);
  for (const group of input.groups) parts.push("--group", group);
  for (const user of input.users) parts.push("--user", user);
  if (input.everyone) parts.push("--everyone");
  for (const id of input.serviceAccounts) parts.push("--service-account", id);
  for (const key of Object.keys(input.params).sort()) parts.push("--param", `${key}=${input.params[key]}`);
  return parts.map(sh).join(" ");
}

/** The header line install writes first: where the manifest came from and how to repeat it. */
export const headerLine = (recipe: FillRecipe, input: InstallerInput): string =>
  `# offmenu install ${recipe.name} (recipe version ${recipe.version}): ${installCommandLine(recipe.name, input)}`;
/** The recipe a manifest's first line names, and its version, or null when the line is not install's. */
export function headerOf(text: string): { recipe: string; version: number } | null {
  const match = text.split("\n", 1)[0].match(/^# offmenu install ([a-z][a-z0-9]*(?:-[a-z0-9]+)*) \(recipe version ([1-9][0-9]*)\): /);
  return match ? { recipe: match[1], version: Number(match[2]) } : null;
}

/** Every installer value: one line, no control or invisible character (they reach the header line and the YAML). */
function checkInstallerValues(input: InstallerInput): void {
  const one = (option: string, value: string | undefined) => {
    if (value === undefined) return;
    if (typeof value !== "string" || value.length === 0 || value.length > MAX_VALUE || FORBIDDEN_CHAR.test(value))
      throw new FillError("usage", `${option} ${shown(String(value))}: one line of 1 to ${MAX_VALUE} characters with no control or invisible character`);
  };
  one("--name", input.name);
  one("--owner", input.owner);
  one("--co-owner", input.coOwner);
  one("--description", input.description);
  for (const group of input.groups) one("--group", group);
  for (const user of input.users) one("--user", user);
  for (const id of input.serviceAccounts) one("--service-account", id);
  for (const [key, value] of Object.entries(input.params)) {
    if (!PARAM_KEY.test(key)) throw new FillError("param_invalid", `--param ${shown(key)}: not a parameter name`);
    one(`--param ${key}`, value);
  }
}

/**
 * The manifest `offmenu install` writes for `recipe` with `input`: the header line, the installer's fields, the access,
 * then the template filled. Throws FillError. The text is not yet checked by the validator (recipes/recipes.ts does).
 */
export function renderManifest(recipe: FillRecipe, template: string, input: InstallerInput, context: FillContext): Rendered {
  checkInstallerValues(input);
  const params = checkParams(recipe, input.params);
  if (recipe.access?.requireGroup && !input.groups.length)
    throw new FillError("param_required", `--group: is required. Recipe ${recipe.name} lets in a group, and its first --group fills {{group}}`);
  const host = `${input.name}.${context.domain}`;
  const values: Record<string, string> = {
    name: input.name,
    owner: input.owner,
    host,
    origin: originOf(context, host),
    podRange: context.podRange,
  };
  if (context.filesProject !== undefined) values.bucket = `offmenu-files-${input.name}-${context.filesProject}`;
  if (input.groups.length) values.group = input.groups[0];
  for (const [key, value] of Object.entries(params)) values[`param.${key}`] = value;
  const filledTemplate = fillTemplate(template, values, recipe);
  const worker = /^kind: *worker *(#.*)?$/m.test(filledTemplate);
  if (worker && (input.everyone || input.groups.length || input.users.length || input.serviceAccounts.length))
    throw new FillError(
      "usage",
      `recipe ${recipe.name} makes a worker, which no visitor opens: --everyone, --group, --user and --service-account do not apply`,
    );
  const access = accessOf(input, worker);
  const header = headerLine(recipe, input);
  const lines = [
    header,
    `name: ${yamlString(input.name)}`,
    `description: ${yamlString(input.description ?? recipe.summary)}`,
    `owner: ${yamlString(input.owner)}`,
  ];
  if (input.coOwner) lines.push(`coOwner: ${yamlString(input.coOwner)}`);
  lines.push("source:", "  laptop: true");
  if (access) {
    lines.push("access:");
    if (access.everyone) lines.push("  everyone: true");
    for (const key of ["groups", "users", "serviceAccounts"] as const) {
      if (!access[key]) continue;
      lines.push(`  ${key}:`);
      for (const value of access[key]) lines.push(`    - ${yamlString(value)}`);
    }
  }
  const body = filledTemplate.endsWith("\n") ? filledTemplate : `${filledTemplate}\n`;
  return { text: `${lines.join("\n")}\n${body}`, header, filledTemplate, params, access };
}
