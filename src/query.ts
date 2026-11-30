/**
 * Search-box query grammar for the card browser — one box for almost everything.
 *
 *     charizard artist:arita rarity:"holo rare" set:base series:base type:fire
 *     stage:basic year:1999 num:4 hp>200 stage>1 date>2023 >$100 <$500 sort:value
 *
 *  - bare words        AND-ed, case-insensitive substring match on the card name
 *  - key:value         field filters (quote multi-word values); substring match
 *  - key OP value      numeric/date comparisons — hp>200, stage>1, date>=06-2024
 *  - >$N / <$N         price bounds (also >=$N / <=$N, and value>N without the $)
 *  - sort:field[:dir]  result ordering (default: name relevance); dir = asc | desc
 *
 * EXTRACTION-READY (shared-browse): pure functions, no app imports — the card
 * shape and the price lookup are injected. This module is the seam that will
 * move to the shared tcgscan-browse package consumed by both michi-maker and
 * tcgscan-app, so keep it dependency-free.
 */

/** The card fields the grammar can address. Both apps' catalog cards satisfy this. */
export interface QueryableCard {
  id: string;
  name: string;
  number: string;
  rarity: string;
  cardType: string[];
  setName: string;
  seriesId: string;
  releaseDate: string;
  illustrator: string;
  types: string[];
  stage: string;
  /** Printed HP, or null when the card has none / it's unknown. */
  hp: number | null;
  /** Evolution stage, 1-indexed (1 = Basic, 2 = Stage 1, …); -1 when unknown. */
  evolutionStage: number;
  /** Printing language ('en' | 'ja') — addressed by the `lang:` field. Optional so a caller with
   *  a pre-language card shape still satisfies the interface; absent is treated as English. */
  language?: string;
  /** Artwork scene caption — addressed by `theme:` / `art:` only. Optional: sparse in the
   *  catalog, and a host with no captions at all still satisfies the interface. */
  sceneCaption?: string;
  /** Scene tags from the same pass, searched together with the caption. */
  sceneTags?: string[];
  /**
   * How much of the card is the picture: 'special_illustration_rare', 'illustration_rare',
   * 'named_full_art', 'double_rare', 'measured', or '' (the pipeline's `full_art_kind`). Read by
   * the themed ranking only — see runQuery.
   */
  fullArtKind?: string;
}

/** The attribute a `sort:` orders by. Direction is carried separately (see SortDir). */
export type QuerySort = 'relevance' | 'value' | 'date' | 'name' | 'hp' | 'stage';
export type SortDir = 'asc' | 'desc';

/** A numeric/date comparison filter — `hp>200`, `stage>1`, `date>=06-2024`. */
export type CompareField = 'hp' | 'stage' | 'date';
export type CompareOp = '>' | '>=' | '<' | '<=' | '=';
export interface Comparison {
  field: CompareField;
  op: CompareOp;
  /** Numeric fields: the number as typed. Date field: a normalized yyyy[-mm[-dd]] prefix. */
  value: string;
}

export interface ParsedQuery {
  /** Bare words — every one must appear in the card name. */
  words: string[];
  /** key -> value filters (already lowercased). */
  /** `exact`: a theme typed in quotes (theme:"katana"), which a host's synonym groups never widen (MIC-024). */
  fields: { key: FieldKey; value: string; exact?: boolean }[];
  /** Numeric/date comparison filters (hp / evolution stage / release date). */
  comparisons: Comparison[];
  minPrice: number | null;
  maxPrice: number | null;
  /** Collection filter: true = own it, false = missing it, null = no filter. Evaluated only
   *  when the caller supplies an owned-id set (a warm, signed-in concept); ignored otherwise. */
  owned: boolean | null;
  sort: QuerySort;
  sortDir: SortDir;
  /** True when anything beyond bare name words is present. */
  hasStructure: boolean;
}

export type FieldKey =
  | 'artist'
  | 'illustrator'
  | 'rarity'
  | 'set'
  | 'series'
  | 'type'
  | 'stage'
  | 'year'
  | 'num'
  | 'lang'
  /** Artwork scene: the caption and tags a vision model wrote about the picture.
   *  Deliberately NOT part of the bare-word haystack — see `lowered`. */
  | 'theme';

const FIELD_ALIASES: Record<string, FieldKey> = {
  artist: 'artist',
  illustrator: 'artist',
  rarity: 'rarity',
  set: 'set',
  series: 'series',
  type: 'type',
  types: 'type',
  stage: 'stage',
  year: 'year',
  num: 'num',
  theme: 'theme',
  art: 'theme',
  // scene: is an artwork namespace (ART_NAMESPACES), parsed before this table is consulted.
  number: 'num',
  lang: 'lang',
  language: 'lang',
};

/**
 * THE ARTWORK NAMESPACES. An artwork tag is carried both bare and qualified (`water` and
 * `scene:water`), so `<namespace>:<value>` is a themed search on the qualified string: exact
 * where the bare word is broad. `pokemon:pikachu` is the cards that verifiably SHOW a Pikachu;
 * `theme:pikachu` adds every tag containing the word. Both forms go out as a theme field
 * (theme:object:sparkles), included or, with a leading minus, excluded (theme:-object:sparkles).
 */
const ART_NAMESPACES = new Set([
  'scene', 'object', 'action', 'mood', 'style', 'medium', 'flag', 'pokemon', 'people',
  // The structural tags (data project migration 45) are tags like any other -- the export
  // emits them qualified-only -- so since migration 49 they take the same door: scale:small
  // goes out as theme:scale:small and the server matches the token exactly. Before 49 they
  // had server-side keys of their own that this parser never sent (only the negated form
  // reached it); now the positive form works and there is one path instead of four.
  'cameo', 'scale', 'subjects',
  // A secondary game's identity tags (Lorcana, One Piece): the data project writes them as
  // character:<name> where Pokémon's say pokemon:<name> (theme_games.game_tags), so
  // character:elsa is that game's pokemon:pikachu. The server rule is the same one, an exact
  // qualified token (theme_word_regex, migration 49), in search_cards and theme_search alike.
  // No Pokémon card carries the tag, so on Pokémon it still matches nothing, as the bare word did.
  'character',
  // The cameo sheet's Trainers tab (data project b59e379, TCG-043) ships trainer:<slug>,
  // qualified only (red and blue are colours), so trainer:misty is the way to that tag.
  'trainer',
]);

/** Kept as a name for the negation branch below; it is the same set now (migration 49). */
const NEGATABLE_NAMESPACES = ART_NAMESPACES;

/**
 * `lang:` values normalize to the raw 'en'/'ja' codes HERE, on the client, so the field arrives at
 * the server as an exact code and `search_cards` can compare it with plain equality. Keeping the
 * synonyms client-side is what lets warm and cold search stay byte-identical (the parity rule in
 * AGENTS.md) — the server never has to know that "japanese" and "jp" mean the same thing.
 * An unrecognized value is left as typed, so it simply matches nothing.
 */
const LANG_ALIASES: Record<string, string> = {
  en: 'en',
  eng: 'en',
  english: 'en',
  ja: 'ja',
  jp: 'ja',
  jpn: 'ja',
  japan: 'ja',
  japanese: 'ja',
};

/** Sort field aliases → (canonical field, implied direction when the alias carries one). */
const SORT_ALIASES: Record<string, { field: QuerySort; dir?: SortDir }> = {
  value: { field: 'value' },
  price: { field: 'value' },
  worth: { field: 'value' },
  name: { field: 'name' },
  alpha: { field: 'name' },
  date: { field: 'date' },
  released: { field: 'date' },
  release: { field: 'date' },
  newest: { field: 'date', dir: 'desc' },
  new: { field: 'date', dir: 'desc' },
  oldest: { field: 'date', dir: 'asc' },
  old: { field: 'date', dir: 'asc' },
  hp: { field: 'hp' },
  stage: { field: 'stage' },
  evo: { field: 'stage' },
  evolution: { field: 'stage' },
  relevance: { field: 'relevance' },
  rel: { field: 'relevance' },
  best: { field: 'relevance' },
};

/**
 * Natural direction for each sort field when none is given (priciest/newest/highest first). THE ONE
 * TABLE: the browser's sort chips read it too (tcgscan-app's list-order pick: one direction map).
 */
export const SORT_DEFAULT_DIR: Record<QuerySort, SortDir> = {
  relevance: 'desc',
  value: 'desc',
  date: 'desc',
  name: 'asc',
  hp: 'desc',
  stage: 'asc',
};

/** Keys that address the release date via a comparison (`date>2023`, `year>=2010`). */
const DATE_COMPARE_KEYS = new Set(['date', 'release_date', 'releasedate', 'released', 'year']);

/** Collection-membership keys (`have:`, `owned:`, `collection:`, `own:`) and their value words. */
const OWNED_KEYS = new Set(['have', 'owned', 'own', 'collection']);
const OWNED_TRUE = new Set(['yes', 'y', 'true', 'owned', 'own', 'mine', 'have', '1']);
const OWNED_FALSE = new Set(['no', 'n', 'false', 'missing', 'miss', 'need', 'unowned', '0']);

/** Resolve an ownership value word to true (owned) / false (missing) / null (unrecognized). */
function parseOwned(v: string): boolean | null {
  if (OWNED_TRUE.has(v)) return true;
  if (OWNED_FALSE.has(v)) return false;
  return null;
}

/**
 * Normalize a (possibly partial) date to a comparable yyyy[-mm[-dd]] prefix, so a lexical
 * string compare against a card's yyyy-mm-dd release date behaves like a real date compare:
 *   2023            -> "2023"        (year)
 *   06-2024 / 6/2024 -> "2024-06"    (month-year, month first)
 *   2024-06         -> "2024-06"     (year-month)
 *   2024-06-15      -> "2024-06-15"  (full date)
 * Returns null for anything unparseable (caller then treats the token as a plain word).
 */
function normalizeDatePrefix(v: string): string | null {
  const s = v.trim();
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d{4})$/))) return m[1];
  if ((m = s.match(/^(\d{1,2})[-/](\d{4})$/))) return `${m[2]}-${m[1].padStart(2, '0')}`;
  if ((m = s.match(/^(\d{4})[-/](\d{1,2})$/))) return `${m[1]}-${m[2].padStart(2, '0')}`;
  if ((m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/)))
    return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  return null;
}

/** Resolve a `sort:` value (which may carry a `:dir` suffix) to a field + direction. */
function parseSort(rawValue: string): { sort: QuerySort; dir: SortDir } | null {
  const [fieldTok, dirTok] = rawValue.toLowerCase().split(':', 2);
  const alias = SORT_ALIASES[fieldTok];
  if (!alias) return null;
  let dir = alias.dir ?? SORT_DEFAULT_DIR[alias.field];
  if (dirTok === 'asc' || dirTok === 'ascending' || dirTok === 'up') dir = 'asc';
  else if (dirTok === 'desc' || dirTok === 'descending' || dirTok === 'down') dir = 'desc';
  return { sort: alias.field, dir };
}

/** `rarity:"holo rare"` / `artist:arita` / `hp>200` / `>$100` / bare words — quote-aware. */
export function parseQuery(raw: string): ParsedQuery {
  const out: ParsedQuery = {
    words: [],
    fields: [],
    comparisons: [],
    minPrice: null,
    maxPrice: null,
    owned: null,
    sort: 'relevance',
    sortDir: 'desc',
    hasStructure: false,
  };
  // Tokenize: key:"quoted value" | key:value | -key:value | "quoted words" | word | >$n | key>n
  const tokens = raw.match(/-?[a-zA-Z]+:"[^"]*"|[a-zA-Z_]+[<>]=?[^\s"]+|-?[a-zA-Z]+:[^\s"]+|"[^"]*"|[^\s"]+/g) ?? [];
  for (const token of tokens) {
    // Bare price bound: >$100, <=$5 (the $ is optional so >100 works too).
    const price = token.match(/^(>=|<=|>|<)\$?(\d+(?:\.\d+)?)$/);
    if (price) {
      const n = parseFloat(price[2]);
      if (price[1].startsWith('>')) out.minPrice = n;
      else out.maxPrice = n;
      out.hasStructure = true;
      continue;
    }
    // Keyed comparison: hp>200, stage>1, date>=06-2024, value>100.
    const comp = token.match(/^([a-zA-Z_]+)(>=|<=|>|<)(.+)$/);
    if (comp && addComparison(out, comp[1].toLowerCase(), comp[2] as CompareOp, comp[3])) {
      out.hasStructure = true;
      continue;
    }
    const kv = token.match(/^(-?)([a-zA-Z]+):(.+)$/);
    if (kv) {
      const negated = kv[1] === '-';
      const rawKey = kv[2].toLowerCase();
      const quoted = kv[3].startsWith('"');
      const value = kv[3].replace(/^"|"$/g, '').toLowerCase().trim();
      // EXCLUSION: `-theme:beach` (the form people know from GitHub and Gmail) is what the manual
      // documents; the server's contract is a minus on the VALUE (`theme:-beach`, data project
      // migration 45), so the kit rewrites one to the other on the way out and accepts both. Only
      // the themed fields negate; a minus on any other key is left to fall through as a word. An
      // empty negation (`-theme:` cannot tokenize, but `theme:-` can) is dropped rather than sent,
      // where the server would read it as a positive match on "-" and find nothing.
      if (negated || (FIELD_ALIASES[rawKey] === 'theme' && value.startsWith('-'))) {
        // NAMESPACED EXCLUSION keeps its namespace. theme: and art: are deliberately bare, so
        // `-theme:water` negates the word wherever it appears; but `-scene:water` means "not a
        // water SCENE" and goes out as theme:-scene:water, which the server matches exactly
        // against the qualified tag. Stripping the namespace excluded every card with any tag
        // containing the word (object, action, the bare legacy tag) and could cancel the positive
        // term outright (theme:water -scene:water came back empty). The same shape works for the
        // other namespaces the artwork carries, so they negate here too, negation only: a
        // positive object:sparkles is not a field this parser knows.
        const namespace = FIELD_ALIASES[rawKey] === 'theme' && rawKey !== 'scene' ? '' : NEGATABLE_NAMESPACES.has(rawKey) ? rawKey : null;
        if (namespace !== null) {
          const bare = value.replace(/^-+/, '');
          if (bare) {
            out.fields.push({ key: 'theme', value: namespace ? `-${namespace}:${bare}` : `-${bare}` });
            out.hasStructure = true;
          }
          continue;
        }
        if (negated) {
          const word = token.toLowerCase().trim();
          if (word) out.words.push(word);
          continue;
        }
      }
      if (rawKey === 'sort') {
        const s = parseSort(value);
        if (s) {
          out.sort = s.sort;
          out.sortDir = s.dir;
        }
        out.hasStructure = true;
        continue;
      }
      // Collection membership: have:yes / owned:no / collection:missing (warm-only, needs the
      // app's owned-id set at query time; see runQuery). Unrecognized value -> treat as a word.
      if (OWNED_KEYS.has(rawKey)) {
        const o = parseOwned(value);
        if (o !== null) {
          out.owned = o;
          out.hasStructure = true;
          continue;
        }
      }
      // Colon form of a numeric/date field means "equals": hp:120, date:2023.
      if (value && addComparison(out, rawKey, '=', value)) {
        out.hasStructure = true;
        continue;
      }
      // A namespaced INCLUSION: object:sparkles is the themed search on the qualified tag (see
      // ART_NAMESPACES), the precise cousin of theme:sparkles.
      if (ART_NAMESPACES.has(rawKey) && value) {
        // scene:-beach, the minus on the value, is the same exclusion as -scene:beach.
        const bare = value.replace(/^-+/, '');
        if (bare) {
          out.fields.push({ key: 'theme', value: value.startsWith('-') ? `-${rawKey}:${bare}` : `${rawKey}:${bare}` });
          out.hasStructure = true;
        }
        continue;
      }
      // A namespace with an EMPTY value (`cameo:""`) asks for any card carrying that tag family.
      // It goes out as the bare namespace word, which the server's bare rule prefix-matches
      // against `cameo` and every `cameo:<species>` (migration 49).
      if (ART_NAMESPACES.has(rawKey) && !value) {
        out.fields.push({ key: 'theme', value: rawKey });
        out.hasStructure = true;
        continue;
      }
      const key = FIELD_ALIASES[rawKey];
      if (key && value) {
        // `lang:` resolves its synonyms to the raw code here so client and server compare the
        // same thing; every other field keeps the typed value (they're substring matches).
        // A QUOTED THEME IS EXACT (MIC-024): theme:"katana" searches katana alone even where the
        // host's synonym groups would widen the unquoted word to its group.
        if (key === 'theme' && quoted) out.fields.push({ key, value, exact: true });
        else out.fields.push({ key, value: key === 'lang' ? (LANG_ALIASES[value] ?? value) : value });
        out.hasStructure = true;
        continue;
      }
      // Unknown key — treat the whole token as a name word so typos still search.
    }
    const word = token.replace(/^"|"$/g, '').toLowerCase().trim();
    if (word) out.words.push(word);
  }
  return out;
}

/**
 * Try to record `key OP value` as a comparison filter. Returns true when the key names a
 * numeric/date field AND the value parses; false otherwise (caller falls back to a word).
 */
function addComparison(out: ParsedQuery, key: string, op: CompareOp, rawValue: string): boolean {
  const value = rawValue.replace(/^"|"$/g, '').trim();
  if (key === 'hp') {
    if (!/^\d+(?:\.\d+)?$/.test(value)) return false;
    out.comparisons.push({ field: 'hp', op, value });
    return true;
  }
  if (key === 'stage') {
    if (!/^-?\d+$/.test(value)) return false; // stage:basic stays a string field, not this
    out.comparisons.push({ field: 'stage', op, value });
    return true;
  }
  if (key === 'value' || key === 'price' || key === 'worth') {
    const n = parseFloat(value);
    if (!isFinite(n)) return false;
    if (op === '>' || op === '>=') out.minPrice = n;
    else if (op === '<' || op === '<=') out.maxPrice = n;
    else {
      out.minPrice = n;
      out.maxPrice = n;
    }
    return true;
  }
  if (DATE_COMPARE_KEYS.has(key)) {
    const prefix = normalizeDatePrefix(value);
    if (!prefix) return false;
    out.comparisons.push({ field: 'date', op, value: prefix });
    return true;
  }
  return false;
}

function fieldValues(card: QueryableCard, key: FieldKey): string[] {
  switch (key) {
    case 'artist':
    case 'illustrator':
      return card.illustrator ? [card.illustrator] : [];
    case 'theme':
      // Caption and tags as separate values: `fieldValues` semantics are "match ANY", so
      // `theme:sunset` hits whether the word is in the sentence or in the tag list.
      return card.sceneCaption || card.sceneTags?.length
        ? [card.sceneCaption ?? '', ...(card.sceneTags ?? [])].filter(Boolean)
        : [];
    case 'rarity':
      return card.rarity ? [card.rarity] : [];
    case 'set':
      return card.setName ? [card.setName] : [];
    case 'series':
      return card.seriesId ? [card.seriesId] : [];
    case 'type':
      // both the TCG energy type (Fire) and the card type (Pokemon/Trainer/…)
      return [...card.types, ...card.cardType];
    case 'stage':
      return card.stage ? [card.stage] : [];
    case 'year':
      return card.releaseDate ? [card.releaseDate.slice(0, 4)] : [];
    case 'num':
      return card.number ? [card.number] : [];
    case 'lang':
      // The raw code, matching the normalized `lang:` value (see LANG_ALIASES). Cards from a
      // pre-language source have no field; they are English by construction.
      return [card.language === 'ja' ? 'ja' : 'en'];
  }
}

function numCompare(a: number, op: CompareOp, b: number): boolean {
  switch (op) {
    case '>':
      return a > b;
    case '>=':
      return a >= b;
    case '<':
      return a < b;
    case '<=':
      return a <= b;
    case '=':
      return a === b;
  }
}

/** Does the card satisfy one numeric/date comparison? Unknown values never match (excluded). */
function matchComparison(card: QueryableCard, c: Comparison): boolean {
  if (c.field === 'hp') {
    if (card.hp == null) return false;
    return numCompare(card.hp, c.op, parseFloat(c.value));
  }
  if (c.field === 'stage') {
    if (card.evolutionStage < 0) return false;
    return numCompare(card.evolutionStage, c.op, parseFloat(c.value));
  }
  // date — lexical compare against the normalized prefix (see normalizeDatePrefix). `>`/`>=`
  // both mean "in or after that period" (so date>2023 includes all of 2023), matching intent.
  const d = card.releaseDate;
  if (!d) return false;
  const p = c.value;
  switch (c.op) {
    case '=':
      return d.startsWith(p);
    case '>':
    case '>=':
      return d >= p;
    case '<':
      return d < p;
    case '<=':
      return d <= p + '￿'; // any date within the period sorts before this sentinel
  }
}

/**
 * Per-card lowercased search text, cached (cards are stable objects). Split into `entity`
 * fields (the card's own identity — illustrator, rarity, type, …) and `container` fields
 * (its set + series). A bare word matches entities freely, but container matches are
 * suppressed for words that are really card names (see `classifyNameWords`) — otherwise
 * searching "pikachu" drags in every card of a "Pikachu"-named set (Magikarp, Fletchling…).
 */
const loweredCache = new WeakMap<
  QueryableCard,
  { name: string; entity: string[]; container: string[] }
>();

function lowered(card: QueryableCard): { name: string; entity: string[]; container: string[] } {
  let entry = loweredCache.get(card);
  if (!entry) {
    entry = {
      name: card.name.toLowerCase(),
      // sceneCaption/sceneTags are deliberately ABSENT here. They are reachable only through
      // `theme:` — folding caption prose into the bare-word haystack would mean "energy" (336
      // captions, and also a card type) and "powerful" (215) start dragging in hundreds of
      // unrelated cards on ordinary searches.
      entity: [card.illustrator, card.rarity, card.stage, card.number, ...card.types, ...card.cardType]
        .filter(Boolean)
        .map((v) => v.toLowerCase()),
      container: [card.setName, card.seriesId].filter(Boolean).map((v) => v.toLowerCase()),
    };
    loweredCache.set(card, entry);
  }
  return entry;
}

/** A bare word matching this many card NAMES is treated as a name — its set/series (container)
 *  matches are then ignored, so a Pokémon search doesn't pull in a same-named set's other cards. */
const NAME_WORD_MIN = 3;

/**
 * The subset of `words` that behave like card names (match ≥ NAME_WORD_MIN names in `cards`).
 * For these, container (set/series) matches don't count. Words that name few/no cards — e.g.
 * "jungle", "sword" — aren't flagged, so typing a set/series name still finds its cards.
 */
function classifyNameWords(cards: QueryableCard[], words: string[]): Set<string> {
  const out = new Set<string>();
  for (const w of words) {
    let count = 0;
    for (const card of cards) {
      if (lowered(card).name.includes(w) && ++count >= NAME_WORD_MIN) {
        out.add(w);
        break;
      }
    }
  }
  return out;
}

/**
 * Relevance score for `card` against the query — 0 rejects, higher ranks earlier.
 * Bare words match ANY field ("arita" finds the illustrator, "sword" finds
 * Sword & Shield cards), every word must land somewhere (AND), and name hits
 * outrank other-field hits so "charizard" still puts Charizards first.
 */
export function scoreCard(
  card: QueryableCard,
  q: ParsedQuery,
  priceOf: (id: string) => number,
  opts?: { nameWords?: Set<string>; ownedIds?: ReadonlySet<string> },
): number {
  const { name, entity, container } = lowered(card);
  const nameWords = opts?.nameWords;
  let score = 1;
  for (const w of q.words) {
    if (name.includes(w)) {
      score += name.startsWith(w) ? 5 : 3;
    } else if (entity.some((v) => v.includes(w))) {
      score += 1;
    } else if (container.some((v) => v.includes(w)) && !nameWords?.has(w)) {
      // Set/series hit — counts unless the word is really a card name (then it's noise).
      score += 1;
    } else {
      return 0; // every bare word must match somewhere
    }
  }
  for (const { key, value } of q.fields) {
    if (!fieldValues(card, key).some((v) => v.toLowerCase().includes(value))) return 0;
  }
  for (const c of q.comparisons) {
    if (!matchComparison(card, c)) return 0;
  }
  if (q.minPrice !== null || q.maxPrice !== null) {
    const price = priceOf(card.id);
    if (q.minPrice !== null && price < q.minPrice) return 0;
    if (q.maxPrice !== null && price > q.maxPrice) return 0;
  }
  // Collection filter — only when the caller supplied an owned-id set (warm/signed-in). Without
  // it the predicate can't be evaluated, so it's silently ignored rather than rejecting all.
  if (q.owned !== null && opts?.ownedIds) {
    if (opts.ownedIds.has(card.id) !== q.owned) return 0;
  }
  return score;
}

/** Does `card` satisfy the query? (scoreCard > 0.) */
export function matchCard(
  card: QueryableCard,
  q: ParsedQuery,
  priceOf: (id: string) => number,
): boolean {
  return scoreCard(card, q, priceOf) > 0;
}

/**
 * The query minus its theme fields: the LOCAL half of a server-themed search. A secondary game's
 * theme terms are answered by the data project's `theme_search` (search.ts `searchThemes`); the
 * rest of the query (rarity:, set:, price, have:, comparisons) is answered here over its public
 * catalog. Its bundle carries no captions, so a theme field left in would reject every card
 * (`fieldValues(card, 'theme')` is empty, and scoreCard returns 0 on it).
 */
export function withoutTheme(q: ParsedQuery): ParsedQuery {
  return { ...q, fields: q.fields.filter((f) => f.key !== 'theme') };
}

/**
 * FILTER ONLY, ORDER KEPT. The cards of `cards` that satisfy `q`, in the order given. runQuery
 * re-sorts by score, which would throw away the server's theme ranking; this does not, so a
 * relevance-sorted themed result stays in server order. scoreCard starts at 1 and returns 0 only
 * on a failed constraint, so `> 0` is a pure filter. Without `nameWords` a bare word counts on
 * any field, set and series included, which is what the server's `search_text` match does too.
 */
export function filterCards<T extends QueryableCard>(
  cards: T[],
  q: ParsedQuery,
  priceOf: (id: string) => number,
  ownedIds?: ReadonlySet<string>,
): T[] {
  return cards.filter((c) => scoreCard(c, q, priceOf, { ownedIds }) > 0);
}

/** The themed-search band per `full_art_kind`: the server's comparator, verbatim. Unlisted → 2. */
const ART_BAND: Record<string, number> = {
  special_illustration_rare: 0,
  illustration_rare: 0,
  named_full_art: 1,
};

/**
 * The one-call search: filter + rank + cap. Relevance = score desc (stable
 * within ties); explicit sort:value/newest/name overrides. A theme:/art: query
 * bands by artwork kind first (see inside).
 */
export function runQuery<T extends QueryableCard>(
  cards: T[],
  q: ParsedQuery,
  priceOf: (id: string) => number,
  limit = 200,
  ownedIds?: ReadonlySet<string>,
): T[] {
  // Flag which bare words are really card names, so their set/series matches don't pollute.
  const nameWords = classifyNameWords(cards, q.words);
  const scored: { card: T; score: number }[] = [];
  for (const card of cards) {
    const s = scoreCard(card, q, priceOf, { nameWords, ownedIds });
    if (s > 0) scored.push({ card, score: s });
  }
  if (q.sort === 'relevance') {
    // THEMED SEARCHES RANK THE PICTURE FIRST. `theme:ocean` is a search for artwork, and an
    // Illustration Rare or Special Illustration Rare IS the artwork — the card is the picture.
    // A named "(Full Art)" shows a character on a backdrop; everything else shows a frame. The
    // server's `search_cards` (tcgscan-data migration 42) bands by `full_art_kind` under exactly
    // two conditions, mirrored here so warm and cold search agree: a theme:/art: field is
    // present, and the sort is relevance (an explicit sort:name/value/date/hp/stage is the person
    // asking for something specific and is left alone). Without the band, 77 ocean results
    // opened on twelve Ultra Rare full arts with the sixty IR/SIR matches underneath them.
    const themed = q.fields.some((f) => f.key === 'theme');
    const band = (c: T): number => (themed ? (ART_BAND[c.fullArtKind ?? ''] ?? 2) : 0);
    // Tiebreak by id so this matches the server's `search_cards` ordering exactly (warm == cold).
    scored.sort(
      (a, b) => band(a.card) - band(b.card) || b.score - a.score || a.card.id.localeCompare(b.card.id),
    );
    return scored.slice(0, limit).map((s) => s.card);
  }
  return sortCards(
    scored.map((s) => s.card),
    q,
    priceOf,
  ).slice(0, limit);
}

/**
 * Stable sort by a nullable key, with unknown (null) keys always sunk to the bottom
 * regardless of direction — so `sort:hp` and `sort:hp:asc` both leave HP-less cards last.
 * Equal keys (and the unknown bucket) tiebreak by id, matching the server's trailing `id`.
 */
function sortByKey<T extends QueryableCard>(
  cards: T[],
  keyOf: (c: T) => number | string | null,
  dir: SortDir,
  compare: (a: number | string, b: number | string) => number,
): T[] {
  const known: T[] = [];
  const unknown: T[] = [];
  for (const c of cards) (keyOf(c) == null ? unknown : known).push(c);
  const mul = dir === 'asc' ? 1 : -1;
  known.sort((a, b) => mul * compare(keyOf(a)!, keyOf(b)!) || a.id.localeCompare(b.id));
  unknown.sort((a, b) => a.id.localeCompare(b.id));
  return [...known, ...unknown];
}

/** Order results per the query's sort field + direction (relevance = input order). */
export function sortCards<T extends QueryableCard>(
  cards: T[],
  q: ParsedQuery,
  priceOf: (id: string) => number,
): T[] {
  const mul = q.sortDir === 'asc' ? 1 : -1;
  switch (q.sort) {
    case 'value':
      return [...cards].sort(
        (a, b) => mul * (priceOf(a.id) - priceOf(b.id)) || a.id.localeCompare(b.id),
      );
    case 'name':
      return [...cards].sort((a, b) => mul * a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    case 'date':
      return sortByKey(cards, (c) => c.releaseDate || null, q.sortDir, (a, b) =>
        String(a).localeCompare(String(b)),
      );
    case 'hp':
      return sortByKey(cards, (c) => c.hp, q.sortDir, (a, b) => (a as number) - (b as number));
    case 'stage':
      return sortByKey(
        cards,
        (c) => (c.evolutionStage >= 0 ? c.evolutionStage : null),
        q.sortDir,
        (a, b) => (a as number) - (b as number),
      );
    default:
      return cards; // relevance
  }
}

/** Display fields a bare word is attributed to, in tally order (name first). */
const WORD_FIELDS: { label: string; values: (c: QueryableCard) => string[] }[] = [
  { label: 'name', values: (c) => [c.name] },
  { label: 'artist', values: (c) => (c.illustrator ? [c.illustrator] : []) },
  { label: 'set', values: (c) => (c.setName ? [c.setName] : []) },
  { label: 'series', values: (c) => (c.seriesId ? [c.seriesId] : []) },
  { label: 'rarity', values: (c) => (c.rarity ? [c.rarity] : []) },
  { label: 'type', values: (c) => [...c.types, ...c.cardType] },
  { label: 'stage', values: (c) => (c.stage ? [c.stage] : []) },
  { label: 'num', values: (c) => (c.number ? [c.number] : []) },
];

/** `holo rare` -> `"holo rare"`; single words stay bare. */
function quoteIfSpaced(v: string): string {
  return v.includes(' ') ? `"${v}"` : v;
}

const usd = (n: number) => `$${n.toFixed(2)}`;

/**
 * Terse echo of how the query was UNDERSTOOD — shown under the search box.
 * Bare words are attributed to the field they predominantly matched across the
 * results (pass `matched`), so "arita fire >0 <100" echoes as
 *     artist=arita & type=fire & ($0.00 ≤ value ≤ $100.00)
 * A word with mixed/unknowable attribution stays as "word".
 */
export function describeQuery(q: ParsedQuery, matched: QueryableCard[] = []): string {
  const parts: string[] = [];
  const sample = matched.slice(0, 200);
  for (const w of q.words) {
    let label = '';
    if (sample.length > 0) {
      let best = 0;
      for (const f of WORD_FIELDS) {
        const n = sample.filter((c) => f.values(c).some((v) => v.toLowerCase().includes(w))).length;
        if (n > best) {
          best = n;
          label = f.label;
        }
      }
      // Only attribute when the field explains (nearly) every result.
      if (best < sample.length * 0.9) label = '';
    }
    parts.push(label && label !== 'name' ? `${label}=${quoteIfSpaced(w)}` : `"${w}"`);
  }
  for (const f of q.fields) parts.push(`${f.key}=${quoteIfSpaced(f.value)}`);
  for (const c of q.comparisons) parts.push(`${c.field}${c.op}${c.value}`);
  if (q.minPrice !== null && q.maxPrice !== null) {
    parts.push(`(${usd(q.minPrice)} ≤ value ≤ ${usd(q.maxPrice)})`);
  } else if (q.minPrice !== null) {
    parts.push(`(value ≥ ${usd(q.minPrice)})`);
  } else if (q.maxPrice !== null) {
    parts.push(`(value ≤ ${usd(q.maxPrice)})`);
  }
  if (q.owned !== null) parts.push(q.owned ? 'owned' : 'missing');
  if (q.sort !== 'relevance') parts.push(`sort=${q.sort}${q.sortDir === 'asc' ? '↑' : '↓'}`);
  return parts.join(' & ');
}

/** Placeholder/help line advertising the grammar (shared by both apps' search boxes). */
export const QUERY_HINT = 'try: set:delta reign sort:value';

/**
 * The search user manual — data, not UI, so every app renders the same manual
 * in its own components (the "?" help panel).
 */
/** The "?" panel's tabs, in display order. A section belongs to exactly one. */
export type ManualTab = 'basics' | 'fields' | 'artwork' | 'collection' | 'more';
export const MANUAL_TABS: { id: ManualTab; label: string }[] = [
  { id: 'basics', label: 'Basics' },
  { id: 'fields', label: 'Fields' },
  { id: 'artwork', label: 'Artwork' },
  { id: 'collection', label: 'Collection' },
  { id: 'more', label: 'More' },
];

export interface ManualSection {
  title: string;
  /** Which tab of the "?" panel shows this section (see MANUAL_TABS). */
  tab: ManualTab;
  rows: [code: string, description: string][];
}

/**
 * The two rows the artwork section gains when a host's synonym groups are on (MIC-024): the
 * unquoted word searches its group, the quoted one is exact. Only shown where it is true.
 */
export const SYNONYM_MANUAL_ROWS: [string, string][] = [
  ['theme:garbage', 'also finds similar words (trash, junk, litter…) in one search'],
  ['theme:"garbage"', 'in quotes: that exact word only, no similar words'],
];

export const QUERY_MANUAL: ManualSection[] = [
  {
    title: 'Just type words',
    tab: 'basics',
    rows: [
      ['charizard', 'matches names first, then artist, set, series, rarity, type, stage, number'],
      ['arita fire', 'every word must match somewhere, combine freely'],
    ],
  },
  {
    title: 'Target a field',
    tab: 'fields',
    rows: [
      ['artist:arita', 'illustrator (alias: illustrator:)'],
      ['theme:underwater', 'what the artwork shows, see the Artwork tab'],
      ['rarity:"holo rare"', 'rarity, quote multi-word values'],
      ['set:base', 'set name'],
      ['series:sword', 'series name'],
      ['type:fire', 'energy type or card type (Pokemon / Trainer / …)'],
      ['stage:basic', 'evolution stage by name (Basic, Stage1, VMAX, …)'],
      ['num:4', 'collector number (alias: number:)'],
      ['lang:ja', 'Japanese printings (lang:en for English; jp / japanese / eng all work)'],
    ],
  },
  {
    // ARTWORK SEARCH: what the picture shows. Examples name a few scenes that read well on a
    // page; the vocabulary itself is not listed, on purpose. Plain words about a picture work.
    title: 'Search the picture',
    tab: 'artwork',
    rows: [
      ['theme:forest', 'cards whose ARTWORK shows a forest (alias: art:)'],
      ['pokemon:pikachu', 'cards that show a Pikachu, whatever the name says; scene:, object:, mood: and action: narrow the same way'],
      ['character:elsa', 'Lorcana / One Piece: cards that show Elsa (multi-word names: theme:luffy)'],
      ['theme:night theme:city', 'two ideas, both must show; each theme you add narrows it'],
      ['theme:water -theme:beach', 'a leading minus takes an idea away'],
      ['theme:snow type:water', 'stacks with every other field, sort and filter'],
      ['theme:sunset rarity:illustration', 'the full-art printings of a scene'],
      // Informational rows carry the … mark, the convention a host cheatsheet uses to tell a
      // note from a runnable example.
      ['forest, water, snow, night…', 'try what you see: city, sky, sunset, flowers, any plain word about a picture'],
      ['top few…', 'free accounts see the top matches and how many more there are; PRO and VIP see every match'],
    ],
  },
  {
    title: 'Compare numbers & dates',
    tab: 'basics',
    rows: [
      ['>$100', 'value at least $100 (also <$5, >=, <=, or value>100)'],
      ['hp>200', 'printed HP, also hp<=60, hp:120 (exactly)'],
      ['stage>1', 'evolved forms (Basic = 1, Stage 1 = 2, …); stage:basic matches by name'],
      ['date>2023', 'released in 2023 or later (release_date: works too)'],
      ['date>=06-2024', 'partial dates ok: 2023, 06-2024, or 2024-06-15'],
      ['year:1999', 'exact release year'],
    ],
  },
  {
    title: 'Sort',
    tab: 'basics',
    rows: [
      ['sort:value', 'priciest first (tiles show values), add :asc for cheapest'],
      ['sort:newest', 'newest release first (sort:oldest for oldest)'],
      ['sort:hp', 'highest HP first'],
      ['sort:stage', 'Basic → most evolved'],
      ['sort:name', 'alphabetical (sort:name:desc for Z→A)'],
      ['…:asc / …:desc', 'add to any sort to flip its direction'],
    ],
  },
  {
    title: 'Your collection',
    tab: 'collection',
    rows: [
      ['have:no', 'cards you’re missing, combine with set:… to fill a set'],
      ['have:yes', 'cards you already own (alias: owned:, collection:)'],
      ['✓ Owned / Missing', 'the collection chip toggles have:yes / have:no'],
    ],
  },
  {
    title: 'More',
    tab: 'more',
    rows: [
      ['grey line', 'shows how your search was understood, tweak from there'],
      ['≈ similar', 'select a card, then tap ≈ similar for visual look-alikes'],
      ['View <artist>', "tap a card → View <artist> to see all of that illustrator's cards"],
      ['Filters', 'the chip filters combine with any search'],
      ['Color', 'Tri-Color Search: pick up to 3 weighted colors to find cards by palette'],
      ['☆ save', 'star a search to pin it as a one-tap chip (long-press the chip to remove)'],
      ['price tag', "the corner tag on each card is its latest market value"],
    ],
  },
  {
    title: 'On the web',
    tab: 'more',
    rows: [
      ['↑ ↓ ← →', 'arrow keys move the card focus; Enter opens it, Esc closes'],
      ['Ctrl/Shift-click', 'select several cards, release to act on all of them'],
      ['share the URL', 'the address bar tracks your search, copy the link to share this exact view'],
    ],
  },
];
