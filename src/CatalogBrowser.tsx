/**
 * Taxonomy browse for the 1×1 "Cards" section of the CardPicker.
 *
 * Drives a Series → Set → Card drill-down over the ~28k-card catalog with a single
 * virtualized FlatList as the primary scroller, so we never nest a VirtualizedList inside
 * the picker sheet. The Series and Set levels render as COMPACT TEXT ROWS (michi has no
 * set/series logo assets, so we never draw big blank cover squares — an optional tiny logo
 * shows only when `coverUri` is present). The Card level renders a DENSE grid whose column
 * count is derived from the measured container width, so tiles stay small instead of being
 * stretched to a fixed column count.
 *
 * Search + filtering are built on a DATA-DRIVEN FACET FRAMEWORK (see the `FACETS` block
 * below): a free-text box overrides the drill-down into a flat grid, and a compact,
 * expandable facet bar filters both the card-list and the search results. Filtering is AND
 * across facets and OR within a single facet's selected values. Adding a new attribute
 * facet later (illustrator, Pokémon type, evolution stage, …) is a one-line change — see
 * the EXTENSION SEAM comment on `FACETS`.
 *
 * App-agnostic by construction: colors come from an injected `BrowseTheme` (default
 * light), navigation is via callbacks (`onOpenCard`/`onPickCard`, no router import), and
 * the card action sheet is filled in by the app via `cardActions` (see actions.ts).
 */
import { hasThemeSynonyms, similarWordsAlways, useSimilarWords, wordForms, type SimilarExpansion } from './synonyms';
import { Image } from 'expo-image';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AccessibilityInfo,
  Animated,
  FlatList,
  type LayoutChangeEvent,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';

import {
  describeQuery,
  filterCards,
  parseQuery,
  QUERY_HINT,
  MANUAL_TABS,
  QUERY_MANUAL,
  SYNONYM_MANUAL_ROWS,
  type ManualTab,
  runQuery,
  sortCards,
  withoutTheme,
  type QuerySort,
  type SortDir,
} from './query';
import {
  CARD_GRID_GAP,
  CARD_SIZE_FRACTION,
  CARD_SIZE_SCALE,
  cardGridColumns,
  cardTierFor,
  cardTileWidthFor,
  quickPillSize,
  quickTextSize,
} from './cardSize';
import { browseState, subscribeBrowseCommand, type CardSize } from './state';
import {
  hydrateSavedSearches,
  isSearchSaved,
  listSavedSearches,
  removeSavedSearch,
  subscribeSavedSearches,
  toggleSavedSearch,
  type SavedSearch,
} from './savedSearches';
import { CardActionModal, MultiCardActionModal } from './CardActionModal';
import { SeriesAnalytics, SetAnalytics } from './analytics';
import {
  resolveActions,
  type BrowserBuiltins,
  type CardAction,
  type CardActionsFactory,
} from './actions';
import {
  formatSetDate,
  seriesDateRange,
  useCatalogStatus,
  type Catalog,
  type CardLanguage,
  type CatalogCard,
  type CatalogLoadStatus,
  type CatalogSeries,
  type CatalogSet,
  type VUnionGroup,
} from './catalog';
import { cardThumbUrl } from './config';
import { applyFeatureLocks, isLocked, lockedQueryNotice, type BrowseFeature } from './features';
import { useImageManifest } from './images';
import { LANGUAGE_ORDER, languageLabel, useBrowseLanguages } from './language';
import { LanguageToggle } from './LanguageToggle';
import { Segmented } from './Segmented';
import { formatUsd, usePriceSummary } from './prices';
import {
  releaseTag,
  RELEASE_TAG_FONT_SIZE,
  RELEASE_TAG_LINE_HEIGHT,
  type ReleaseTag,
} from './releaseTag';
import { findSimilarWeighted, similarAvailable, type SimilarStep } from './similar';
import {
  fetchCardsByIds,
  fetchSetCards,
  groupByOrder,
  localTypeGroup,
  mergeThemeHits,
  searchCards,
  searchFacetsWithCounts,
  searchThemes,
  serverSearchAvailable,
  themeFacets,
  type ThemeFacetCounts,
  type ThemeFrame,
  type ThemeHit,
  type ThemeQuery,
  type ThemeToolbar,
} from './search';
import { useTaxonomy, type TaxonomySource } from './taxonomy';
import { resolveTheme, tileShadow as baseTileShadow, type BrowseTheme } from './theme';
import { ThemeFilterBar, type ThemeTypeGroup } from './ThemeFilterBar';
import { PixelGlyph, QuickScreen, isPlusLabel } from './QuickGlyph';
import { count } from './counts';
import { MultiSelectButton, SecondaryButton, SecondaryButtonText } from './SelectButton';
import { SORT_DEFAULT_DIR } from './query';

/** Animated.delay for a LOOP: the stock delay is a timing with isInteraction true, which on web
 *  holds InteractionManager for the whole pause and freezes every FlatList (MIC-031). */
function loopPause(ms: number) {
  return Animated.timing(new Animated.Value(0), { toValue: 1, duration: ms, isInteraction: false, useNativeDriver: false });
}

/** Rows of cards revealed per "page" — the grid renders this many, then grows on scroll
 *  (infinite scroll). Full result sets aren't capped; the FlatList just virtualizes them. */
const PAGE_SIZE = 90;
/** Dense grid tuning: aim each card tile at ~this width, then pack as many columns as fit. */
const TARGET_TILE_W = 72;
const GRID_GAP = CARD_GRID_GAP;
const CARD_ASPECT = 88 / 63; // height / width of a standard portrait card
/** Fixed extra height under each card thumb: name line + its margin + inter-row gap. */
const CARD_LABEL_H = 14;
const ROW_GAP = 6;
/** Series/set tiles: target width (packs into 3–5 columns by page width) + a fixed tile height
 *  (must match the `taxTile` style so getItemLayout can skip offscreen rows). */
const TARGET_TAX_TILE_W = 250;
const TAX_TILE_H = 176;
/** How many of the first cards to warm through the image cache when a view changes. */
const PREFETCH_COUNT = 12;
/**
 * A secondary game's theme search (`themeServer`): ids per lazy page, ids per DRAIN call, and the
 * deepest offset `theme_search` serves. A page is ids and rank facts only (~70 B a row), so a
 * page is several grid windows; draining a whole One Piece result is a handful of calls.
 */
const THEME_PAGE = 300;
const THEME_DRAIN_PAGE = 1000;
const THEME_MAX_OFFSET = 20000;

// ---------------------------------------------------------------------------
// FACET FRAMEWORK
// ---------------------------------------------------------------------------

/**
 * A data-driven filter descriptor. Each facet knows how to read its value(s) off a card
 * and how to enumerate the distinct values present in a set of cards. Multi-valued facets
 * (e.g. cardType) return several values per card; single-valued ones return `[]` when the
 * field is absent, so a facet with no data simply never renders a chip row.
 */
interface Facet {
  /** Stable key used for selection state. */
  key: string;
  /** Human label for the chip row header. */
  label: string;
  /** The values this card has for the facet ([] when the field is absent/empty). */
  valuesOf: (card: CatalogCard) => string[];
  /** Distinct values across `cards`, already ordered for display. */
  available: (cards: CatalogCard[]) => string[];
}

/** Distinct, alphabetically-sorted values pulled off `cards` via `pick`. */
function distinctSorted(cards: CatalogCard[], pick: (c: CatalogCard) => string[]): string[] {
  return [...new Set(cards.flatMap(pick).filter(Boolean))].sort();
}

/** Gapless HP buckets (from the corpus HP distribution) — categorical chips for the HP facet. */
const HP_BUCKETS: { label: string; max: number }[] = [
  { label: '≤ 60', max: 60 },
  { label: '70–100', max: 100 },
  { label: '110–150', max: 150 },
  { label: '160–200', max: 200 },
  { label: '210+', max: Infinity },
];
function hpBucket(hp: number): string {
  return (HP_BUCKETS.find((b) => hp <= b.max) ?? HP_BUCKETS[HP_BUCKETS.length - 1]).label;
}

/** Evolution-stage chip labels, indexed by the 1-indexed evolutionStage (Basic = 1). */
const EVO_LABELS = ['Basic', 'Stage 1', 'Stage 2', 'Stage 3+'];
function evoLabel(stage: number): string {
  return EVO_LABELS[Math.min(stage - 1, EVO_LABELS.length - 1)] ?? EVO_LABELS[0];
}
/** Keep facet chips in a fixed order (not alphabetized), dropping labels absent from `cards`. */
function orderedPresent(labels: string[], cards: CatalogCard[], labelOf: (c: CatalogCard) => string | null): string[] {
  const present = new Set(cards.map(labelOf).filter((v): v is string => v != null));
  return labels.filter((l) => present.has(l));
}

/** UI sort control: the fields the sort chips offer + each field's natural default direction. */
const SORT_OPTIONS: { field: QuerySort; label: string }[] = [
  { field: 'relevance', label: 'Relevance' },
  { field: 'value', label: 'Value' },
  { field: 'date', label: 'Date' },
  { field: 'hp', label: 'HP' },
  { field: 'stage', label: 'Evolution' },
  { field: 'name', label: 'Name' },
];

/** UI size control: the tile-size steps offered by the Size chips. */
const SIZE_OPTIONS: { size: CardSize; label: string; a11y: string }[] = [
  { size: 'S', label: 'S', a11y: 'Small cards' },
  { size: 'M', label: 'M', a11y: 'Medium cards' },
  { size: 'L', label: 'L', a11y: 'Large cards' },
];
/**
 * Below this measured content width the search row stacks (input on one line, EN/JP + ★ + ? on
 * the next). Chosen from the real constraint rather than a device: the full placeholder needs
 * roughly 300pt to read, and the controls take ~150pt with the language toggle shown, so a single
 * row stops working somewhere just under 500. A 430pt phone (the largest common one) lands
 * comfortably in the compact branch; a 768pt tablet or a split-screen desktop pane stays wide.
 */
const COMPACT_SEARCH_W = 500;
/**
 * Below this width the toolbar goes COMPACT: every facet is a dropdown chip and Sort is one too,
 * so the whole control strip is one or two wrapping rows instead of a stack of horizontally
 * scrolling chip rows, which on a phone were both tall and hard to scroll without also scrolling
 * the page. Above it, facets with up to INLINE_FACET_MAX values stay as inline chips (one tap,
 * every value visible) and only the long ones (Set) become dropdowns.
 */
const COMPACT_BAR_W = 720;
const INLINE_FACET_MAX = 6;

/** Stable array identity for the one sort the `sortByValue` lock covers (avoids a new array
 *  per render feeding SortBar's props). */
const SORT_LOCKED_BY_VALUE: QuerySort[] = ['value'];

/** Filters a shelf answers itself (or that only name its scope); any other facet picked on a shelf
 *  opens a card grid. See `shelfCardFilter`. */
const SHELF_KEYS = new Set(['language', 'year', 'series', 'set']);

/** Display order for cold-mode facet values (server returns them unordered). */
function orderFacetValues(key: string, values: string[]): string[] {
  const uniq = [...new Set(values)];
  if (key === 'hp') {
    const order = HP_BUCKETS.map((b) => b.label);
    return uniq.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  }
  if (key === 'evolution') return uniq.sort((a, b) => EVO_LABELS.indexOf(a) - EVO_LABELS.indexOf(b));
  if (key === 'size') return uniq.sort((a, b) => (a === 'Standard' ? -1 : b === 'Standard' ? 1 : 0));
  if (key === 'year') return uniq.sort().reverse(); // newest first, like the warm facet
  return uniq.sort();
}

/** tqdm-style one-liner for the load badge: "☁ Server search · full browse 45% · 3.2/8.8 MB · 4s left". */
function loadLabel(s: CatalogLoadStatus, coldSearch: boolean): string {
  // No load in flight (e.g. guests: the app never requests the catalog) — server search IS the
  // mode, don't imply a download is coming.
  if (s.status === 'idle') return coldSearch ? 'Server search, instant' : 'Loading cards…';
  if (s.status === 'error')
    return coldSearch ? 'Server search, instant' : 'Catalog failed to load, pull to retry';
  const prefix = coldSearch ? 'Server search · full browse' : 'Loading cards';
  const pct = Math.round(s.progress * 100);
  const mb = (n: number) => (n / 1e6).toFixed(1);
  const bytes =
    s.status === 'downloading' && s.receivedBytes > 0
      ? ` · ${mb(s.receivedBytes)}/${mb(s.totalBytes)} MB`
      : '';
  const eta = s.etaSeconds > 0 ? ` · ${s.etaSeconds}s left` : '';
  return `${prefix} ${pct}%${bytes}${eta}`;
}

/**
 * The facets we can populate from today's catalog. Filtering is AND across entries and OR
 * within a single entry's selected values (see `applyFacets`).
 *
 * ┌─────────────────────────── EXTENSION SEAM ───────────────────────────┐
 * │ To add a new attribute facet (e.g. illustrator, Pokémon type, evo     │
 * │ stage) the ONLY changes required are:                                 │
 * │   1. add the field to `CatalogCard` in src/lib/catalog.ts (+ its      │
 * │      normalization from the raw row in the LocalCatalog constructor), │
 * │   2. add ONE descriptor entry to this array, e.g.                     │
 * │        {                                                              │
 * │          key: 'illustrator',                                          │
 * │          label: 'Illustrator',                                        │
 * │          valuesOf: (c) => (c.illustrator ? [c.illustrator] : []),     │
 * │          available: (cards) =>                                        │
 * │            distinctSorted(cards, (c) => c.illustrator ? [c.illustrator] : []), │
 * │        }                                                              │
 * │ No UI, filtering, or list code changes — a facet with no data yields  │
 * │ `[]` from `available` and is skipped automatically. Multi-value       │
 * │ facets (e.g. a card belonging to several types) just return several   │
 * │ values from `valuesOf` and `distinctSorted` handles the flattening.   │
 * └───────────────────────────────────────────────────────────────────────┘
 */
const FACETS: Facet[] = [
  {
    key: 'rarity',
    label: 'Rarity',
    valuesOf: (c) => (c.rarity ? [c.rarity] : []),
    available: (cards) => distinctSorted(cards, (c) => (c.rarity ? [c.rarity] : [])),
  },
  {
    key: 'cardType',
    label: 'Type',
    valuesOf: (c) => c.cardType ?? [],
    available: (cards) => distinctSorted(cards, (c) => c.cardType ?? []),
  },
  {
    // Printing language (English / Japanese). Only surfaces once the catalog
    // actually holds both languages — a single-language catalog yields [] from
    // `available` and the facet is skipped automatically (see the seam note).
    key: 'language',
    label: 'Language',
    valuesOf: (c) => [c.language === 'ja' ? 'Japanese' : 'English'],
    available: (cards) => {
      const vals = distinctSorted(cards, (c) => [c.language === 'ja' ? 'Japanese' : 'English']);
      return vals.length > 1 ? vals : [];
    },
  },
  {
    key: 'year',
    label: 'Year',
    valuesOf: (c) => (c.releaseDate ? [c.releaseDate.slice(0, 4)] : []),
    // Newest years first.
    available: (cards) =>
      distinctSorted(cards, (c) => (c.releaseDate ? [c.releaseDate.slice(0, 4)] : [])).reverse(),
  },
  {
    key: 'series',
    label: 'Series',
    valuesOf: (c) => (c.seriesId ? [c.seriesId] : []),
    available: (cards) => distinctSorted(cards, (c) => (c.seriesId ? [c.seriesId] : [])),
  },
  {
    key: 'set',
    label: 'Set',
    valuesOf: (c) => (c.setName ? [c.setName] : []),
    available: (cards) => distinctSorted(cards, (c) => (c.setName ? [c.setName] : [])),
  },
  {
    // Card footprint. 'Standard' / 'Jumbo' come off each card's kind and filter cards
    // normally; 'V-UNION' is injected as a value in the component (it has no per-card
    // signal) and, when selected, surfaces assembled V-UNION group tiles — see the `data`
    // memo. Selecting only 'V-UNION' matches no plain card (correct: groups show instead).
    key: 'size',
    label: 'Size',
    valuesOf: (c) => [c.kind === 'jumbo' ? 'Jumbo' : 'Standard'],
    available: (cards) => distinctSorted(cards, (c) => [c.kind === 'jumbo' ? 'Jumbo' : 'Standard']),
  },
  {
    // Printed HP, bucketed into categorical chips (the query grammar's hp>N is finer-grained).
    key: 'hp',
    label: 'HP',
    valuesOf: (c) => (c.hp == null ? [] : [hpBucket(c.hp)]),
    available: (cards) =>
      orderedPresent(HP_BUCKETS.map((b) => b.label), cards, (c) => (c.hp == null ? null : hpBucket(c.hp))),
  },
  {
    // Evolution stage, driven by evolution_stage_index (Basic / Stage 1 / Stage 2), NOT the TCG
    // `stage` string. The grammar's stage>N filters this same 1-indexed value.
    key: 'evolution',
    label: 'Evolution',
    valuesOf: (c) => (c.evolutionStage > 0 ? [evoLabel(c.evolutionStage)] : []),
    available: (cards) =>
      orderedPresent(EVO_LABELS, cards, (c) => (c.evolutionStage > 0 ? evoLabel(c.evolutionStage) : null)),
  },
];

/** Synthetic Size facet value that switches the browse to V-UNION group tiles. */
const VUNION_SIZE = 'V-UNION';

// ---------------------------------------------------------------------------
// SHAREABLE URL STATE (web only)
// ---------------------------------------------------------------------------

/** Query-param carrying the serialized browse view (?browse=…). */
const URL_PARAM = 'browse';

/** Web only: hydrate the session browseState from a shared ?browse= link — runs once per page
 *  load (module scope), before any browser mounts, so the deep-linked view is the first paint. */
function hydrateFromUrl(): void {
  if (Platform.OS !== 'web' || typeof window === 'undefined' || !window.location) return;
  try {
    const raw = new URLSearchParams(window.location.search).get(URL_PARAM);
    if (!raw) return;
    const s = JSON.parse(raw) as Partial<{
      q: string;
      sr: string;
      st: string;
      f: Record<string, string[]>;
      o: { field: QuerySort; dir: SortDir };
      tf: string;
      tt: unknown;
      tg: unknown;
    }>;
    browseState.cardQuery = typeof s.q === 'string' ? s.q : '';
    browseState.seriesId = typeof s.sr === 'string' ? s.sr : null;
    browseState.setId = typeof s.st === 'string' ? s.st : null;
    browseState.selection = s.f && typeof s.f === 'object' ? s.f : {};
    browseState.sortSel = s.o && typeof s.o === 'object' ? s.o : null;
    // A secondary game's theme toolbar (see writeUrlState); absent means its defaults.
    browseState.themeFrame = s.tf === 'full' || s.tf === 'window' ? s.tf : 'all';
    browseState.themeTypes = Array.isArray(s.tt) ? s.tt.filter((v): v is string => typeof v === 'string') : [];
    browseState.themeGroup = typeof s.tg === 'boolean' ? s.tg : undefined;
  } catch {
    // malformed link — start clean
  }
}
hydrateFromUrl();

/** Web only: mirror the current view into the address bar (replaceState — no history spam), so
 *  copying the URL shares this exact search/drill-down/filters/sort. Cleared at the default root.
 *  `withTheme` (a browser with a `themeServer`) also writes the theme toolbar as tf/tt/tg, each
 *  omitted at its default; a Pokémon browser never writes them, so its links are unchanged. */
function writeUrlState(withTheme = false): void {
  if (Platform.OS !== 'web' || typeof window === 'undefined' || !window.history?.replaceState) return;
  try {
    const url = new URL(window.location.href);
    const s = browseState;
    const atRoot =
      !s.cardQuery && !s.seriesId && !s.setId && Object.keys(s.selection).length === 0 && !s.sortSel;
    if (atRoot) url.searchParams.delete(URL_PARAM);
    else
      url.searchParams.set(
        URL_PARAM,
        JSON.stringify({
          q: s.cardQuery || undefined,
          sr: s.seriesId ?? undefined,
          st: s.setId ?? undefined,
          f: Object.keys(s.selection).length ? s.selection : undefined,
          o: s.sortSel ?? undefined,
          tf: withTheme && s.themeFrame && s.themeFrame !== 'all' ? s.themeFrame : undefined,
          tt: withTheme && s.themeTypes?.length ? s.themeTypes : undefined,
          tg: withTheme && s.themeGroup != null ? s.themeGroup : undefined,
        }),
      );
    window.history.replaceState(window.history.state, '', url.toString());
  } catch {
    // URL manipulation unavailable — non-fatal
  }
}

/** Selection state: facet key → the values OR-ed together for that facet. */
type FacetSelection = Record<string, string[]>;

/** Apply the current selection: AND across facets, OR within one facet's values. */
function applyFacets(cards: CatalogCard[], selection: FacetSelection): CatalogCard[] {
  const active = FACETS.filter((f) => (selection[f.key]?.length ?? 0) > 0);
  if (active.length === 0) return cards;
  return cards.filter((card) =>
    active.every((f) => {
      const chosen = selection[f.key];
      return f.valuesOf(card).some((v) => chosen.includes(v));
    }),
  );
}

// ---------------------------------------------------------------------------

type BrowseItem =
  | { kind: 'series'; series: CatalogSeries }
  | { kind: 'set'; set: CatalogSet }
  /** `groupStart`: the first tile of a type group in a grouped theme result carries its label. */
  | { kind: 'card'; card: CatalogCard; groupStart?: ThemeTypeGroup }
  | { kind: 'vunion'; group: VUnionGroup };

/** Modifier flags read off a web keyboard event (DOM lib isn't in the RN typings). */
type KeyModifiers = { ctrlKey: boolean; shiftKey: boolean; metaKey: boolean };

/** The slice of a web keydown event the grid's arrow-key navigation reads. */
type KeyNavEvent = { key: string; target?: unknown; preventDefault?: () => void };

type Styles = ReturnType<typeof makeStyles>;

interface CatalogBrowserProps {
  /**
   * The in-memory catalog. Pass `undefined`/`null` while it's still loading to get the COLD
   * path: text search runs against the data server's `search_cards` RPC (instant, no catalog),
   * and the drill-down / facets / similar surface once the catalog resolves (the consumer just
   * passes it through from `useCatalog`). When set, everything is on-device as before.
   */
  catalog?: Catalog | null;
  /** The card currently placed in the pocket (for the selected highlight), if any. */
  selectedCardId?: string;
  /**
   * Legacy/default primary action. When supplied and `cardActions` is omitted, the sheet
   * shows a "Place in pocket" / Replace "<occupant>" primary that calls this — preserving
   * poke-michi's binder behavior. Apps with a richer action set pass `cardActions` instead.
   * The full `card` rides along so COLD-mode picks (no catalog to re-resolve the id against)
   * still carry kind/name — e.g. a guest placing a jumbo gets its real 2×2 footprint.
   */
  onPickCard?: (cardId: string, card?: CatalogCard) => void;
  /**
   * Place an assembled V-UNION (its four ordered piece ids) — the Size=V-UNION group tiles
   * call this. Omit if the app can't place a 2×2 V-UNION (the group tiles then no-op).
   */
  onPickVUnion?: (pieces: readonly string[]) => void;
  /**
   * Multi-select batch placement: the ids selected via Ctrl/Shift-click (web). Wired to the
   * "Add all to a binder" action. Omit to hide that action (e.g. surfaces with no binder).
   * `cards` carries the resolved cards for the ids that could be resolved (see onPickCard).
   */
  onPickCards?: (cardIds: string[], cards?: CatalogCard[], action?: number) => void;
  /**
   * Opt-in: several batch-add buttons side by side in the selection panel instead of the one
   * (e.g. ["Add to hand", "Add to page"]); onPickCards gets the pressed one's index as `action`.
   */
  pickCardsActions?: readonly string[];
  /** Opt-in: the selection panel widens and its cards scale to fill it (fitSelectionGrid). */
  bigSelection?: boolean;
  /**
   * Label for the multi-select batch-add button, worded for the app's container —
   * e.g. poke-michi's default "Add all to a binder", tcgscan-app's "Add all to portfolio".
   */
  pickCardsLabel?: string;
  /**
   * "Add all N cards to a binder" over a card result (a search, a set, similar cards): every match
   * in the order shown, under the language bound, facets and sort. A local list is whole already;
   * a server search is drained page by page first. At most `addAllMax` (default 1000), in order;
   * `total` is how many matched. Omit to hide the row. (michi MIC-091)
   */
  onAddAllResults?: (cardIds: string[], cards: CatalogCard[], total: number) => void;
  /** The most cards one "Add all" hands over (default 1000). */
  addAllMax?: number;
  /**
   * The words on the "Add all" button: `n` cards it would hand over (at most `addAllMax`) of
   * `total` matches. Default "Add all N cards to a binder" / "Add the first N to a binder". (0.9.105)
   */
  addAllLabel?: (n: number, total: number, compact: boolean) => string;
  /**
   * Put "Add all" in the results row, in place of the count line, beside Select and Clear,
   * instead of on its own row under it. The count is in the button's label then; the row shows
   * the count line as before whenever there is nothing to add. Default false. (michi MIC-091, 0.9.105)
   */
  addAllInRow?: boolean;
  /**
   * Add all, Select, Clear (and Cancel / Retry) in the results row as ONE secondary button style
   * (SelectButton.tsx SECONDARY_ROW_BUTTON): outlined, 36px drawn with a 44px touch area, no accent
   * fill; Select's ON state is a tint with a 2px link outline. Default false: the text links and the
   * solid select pill as before. (michi MIC-091, 0.9.105)
   */
  secondaryRow?: boolean;
  /**
   * App-supplied per-card action list for the tap sheet. Receives the browser's
   * `BrowserBuiltins` (findSimilar / viewSet / viewIllustrator, each present only when
   * applicable) so the app composes
   * `[...appActions, builtins.findSimilar, builtins.viewSet, builtins.viewIllustrator]`.
   * When omitted, the sheet falls back to the `onPickCard` default above.
   */
  cardActions?: CardActionsFactory;
  /**
   * Optional inline quick action rendered as a compact corner pill on each card tile
   * (e.g. tcgscan-app's "＋" add, michi's quick-place). Return `undefined` to omit it for a
   * card. Its `label` should be short (a glyph or 1–2 chars) — it's tiny. Tapping it fires
   * the action WITHOUT opening the sheet. Reuses the shared `CardAction` model. Its `onPress` may
   * return `false` when nothing happened; the pill then skips its brief check.
   */
  quickAction?: (card: CatalogCard) => CardAction | undefined;
  /**
   * INTERCEPT A PLAIN TILE TAP. Return true to say the tap was consumed — the single-card sheet
   * does not open and nothing else happens with it.
   *
   * For a host that has put the browser into a mode where tapping a card means something other
   * than "tell me about this card": michi's colour eyedropper, where the sheet opening in front of
   * the grid is the whole problem. Without this the only tap that does not open the sheet is the
   * `quickAction` pill, which is a deliberately tiny target and reads as a second, separate thing
   * to hit rather than "the card".
   *
   * Select mode still wins: a tap there is already spoken for.
   */
  onCardTap?: (card: CatalogCard) => boolean;
  /** Where analytics tiles/bars navigate on tap. Defaults to `onPickCard`. */
  onOpenCard?: (cardId: string) => void;
  /** Artwork-panel + tonal-insert sections, rendered as the list footer so they stay
   *  reachable below the browse without a second scroller. */
  footer: ReactNode;
  /** Surface value analytics: a Cards | Analytics toggle in a set (SetAnalytics)
   *  plus a headline value under each card tile. Off by default — apps that don't
   *  want pricing (e.g. michi's binder picker) simply omit it. */
  analytics?: boolean;
  /**
   * Gate the analytics PANELS behind this node (tile values stay visible): when set, the
   * Analytics tab renders it instead of SetAnalytics/SeriesAnalytics — e.g. a "sign in to
   * see set analytics" CTA for guests — and the tab gets an accent highlight to draw the
   * eye. Only meaningful with `analytics` enabled; omit for the normal full experience.
   */
  analyticsLocked?: ReactNode;
  /** Injected color contract (partial override merged over the light default). */
  theme?: Partial<BrowseTheme>;
  /**
   * Target width (px) for each card thumbnail — the grid packs as many columns as fit, then
   * divides the measured width evenly, so a larger value yields fewer, bigger cards. Defaults
   * to the dense browse default; consumers wanting binder-sized cards pass e.g. ~140.
   */
  cardTileWidth?: number;
  /** Height (px) of each series/set art tile. Larger = taller cover art. Defaults to the
   *  standard tile height. */
  taxTileHeight?: number;
  /**
   * One-shot "find similar to all" seed: card ids to run a multi-card similarity search on
   * as soon as this browser mounts. Unlike `sendBrowseCommand({type:'similarMany'})`, this is
   * an explicit prop, so it can't be intercepted by another `CatalogBrowser` mounted elsewhere
   * on the screen — the binder picker uses it so its seed survives the per-pocket remount.
   * Applied once per distinct array reference (pass a fresh array to re-run).
   */
  initialSimilar?: string[];
  /**
   * Constrain this browser instance to one or more printing languages — the upstream app decides
   * which language(s) this browser shows (e.g. an EN-only or JP-only surface). When a single
   * language is pinned, the in-UI language facet chip auto-hides; with both allowed it stays,
   * letting the user toggle within the bound. Honored on the warm (catalog) and cold
   * (server-search) paths alike, and passed to the similarity + colour RPCs so THOSE results are
   * cut before the top-N rather than thinned afterwards.
   *
   * Omit it to follow the SHARED, user-facing preference instead (`useBrowseLanguages` /
   * `<LanguageToggle />`), which is the normal case — pass it only to pin a surface regardless of
   * what the user picked. Either way the default is unconstrained (both languages).
   */
  languages?: CardLanguage[];
  /**
   * Show the EN/JP toggle in the browser's search row, bound to the shared preference.
   *
   * DEFAULTS ON. Every surface that opens a browser to look at, add or replace a card should let
   * the collector say which printings they want, and the bound has to be set BEFORE the search
   * runs (it is passed to the server, so a constrained similarity search still returns a full 24
   * rather than 24-then-filtered-to-13). Making each host opt in meant a new browser silently
   * shipped without it, which is how the binder picker and the scan/settings pickers ended up
   * with no language control at all.
   *
   * Pass `false` only for a browser already constrained to one language by an explicit
   * `languages` prop, where the toggle would be a control that does nothing.
   */
  showLanguageToggle?: boolean;
  /**
   * Browse features the HOST has locked for this user (see `features.ts`). The kit stays
   * tier-agnostic: it enforces the lock and degrades gracefully, the app decides who is locked
   * and shows the upsell via `onLockedFeature`. Omit for an unrestricted browser.
   *
   * Locks apply to the query that actually RUNS, not just the chips, so a locked feature cannot
   * be reached by typing it into the search box either.
   */
  lockedFeatures?: BrowseFeature[];
  /**
   * Fired when the user reaches for a locked feature — the host opens its own upsell. Without it
   * a locked control is simply inert (still visibly locked, just not clickable-into-anything).
   */
  /**
   * Return `true` to say the host handled the lock and the action should PROCEED this once (a
   * per-use free sample the host just spent on it). Anything else refuses, as before. Honoured by
   * the one-shot similarity search; the other locked controls stay refused and the host lifts the
   * lock through `lockedFeatures`.
   */
  onLockedFeature?: (feature: BrowseFeature) => void | boolean;
  /**
   * Card-tile size (S/M/L) — the app's GLOBAL default for this browser. The in-toolbar Size toggle
   * still overrides it locally; when the app changes this prop (e.g. a home-screen size control),
   * the browser follows it. Omit to fall back to the session-sticky `browseState.cardSize` (default
   * M). Pair with `onCardSizeChange` to lift a local toggle back up to the global.
   */
  cardSize?: CardSize;
  /**
   * Fired when the in-toolbar Size toggle changes — wire it to the app's global size store so the
   * toolbar becomes another way to set the shared size (and other surfaces follow). Omit to keep
   * the toggle purely local to this browser.
   */
  onCardSizeChange?: (size: CardSize) => void;
  /**
   * The screen's top safe-area inset (status bar, notch). The phone's Sort & filter sheet covers
   * the screen from its top edge down to the group row, so its first control starts below this.
   * The kit has no safe-area dependency of its own; omit on web.
   */
  overlayTopInset?: number;
  /**
   * The Done button at the foot of the phone's Sort & filter sheet, drawn by the host so it is the
   * host's own button (tcgscan-app passes its tcgscan-ui primary Button; owner, 2026-11-03: Done
   * must look like the app's buttons). Omit for the kit's accent pill.
   */
  renderSheetDone?: (close: () => void) => ReactNode;
  /**
   * A control the host puts at the START of the Color / Theme row, inline with those buttons: the
   * binder picker's game dropdown (owner, 2026-10-25: the chip rows above the browser cost three
   * lines on a phone). Rendered on its own row when neither Color nor Theme is offered, so the
   * control is never lost with them.
   */
  featureRowLead?: ReactNode;
  /**
   * THE COMPACT HEADER (michi MIC-017, owner 2026-11-09). Opt-in. Row 1: the lead (game picker),
   * Filters, View (size and printing language, in a small panel); row 2: Color and Theme; then the
   * search. A handle under the search folds everything but the search away, and scrolling the cards
   * down folds it too; back at the top it opens again. Off, the header is as before.
   */
  compactHeader?: boolean;
  /**
   * HEADLESS (MIC-017 lab, opt-in): hide every control above the results (game and feature row,
   * search, group row, filter strips, theme toolbar, saved chips) and keep the results bar and the
   * grid. The host draws its own header and drives this browser with sendBrowseCommand({ type:
   * 'search', query }), which takes the full grammar (type:, set:, rarity:, sort:...).
   */
  headless?: boolean;
  /**
   * THE THUMB DOCK (MIC-017 piece 5, opt-in; needs compactHeader). In a phone-narrow browser the
   * header's controls move to a bar at the FOOT of the browser, where a thumb reaches them: the
   * search field, Filters (with a count of what is on), View, and the Color / Theme buttons.
   * Filters opens the same Filters sheet (sort at its foot). Nothing above the results but the
   * results line. Wider than a phone, the compact header is unchanged.
   */
  dock?: boolean;
  /** A host control at the end of the dock's button row (e.g. the app's menu), when docked. */
  dockExtra?: ReactNode;
  /**
   * RESULTS AS BINDER PAGES (MIC-017 piece 5, opt-in). Card results arrive as 3x3 pages you turn
   * (arrows, or a swipe), the way they will sit in a binder, with the search's terms and filters as
   * divider tabs on the page's edge: tap a tab to drop that term. Pages near the end ask for more.
   * An empty result keeps the ordinary empty state; shelves (series, sets) are unchanged.
   */
  resultsAsPages?: boolean;
  /**
   * NO RESULTS THAT EXPLAIN (MIC-017 piece 5, opt-in). An empty search says what it searched,
   * lists each word and filter as a chip that drops it in one tap, and adds the one or two hints
   * that fit (a language bound, a theme word, a long query).
   */
  explainEmpty?: boolean;
  /**
   * EXTRA CARD ACTIONS (MIC-032, opt-in): appended to the DEFAULT sheet (place / replace and the
   * built-ins) when the host passes no `cardActions`, so a host keeps the kit's own verbs and adds
   * one of its own (michi: "Share picture"). Ignored when `cardActions` is given.
   */
  moreCardActions?: CardActionsFactory;
  /**
   * LAYOUT CHOICES (michi style picker, MIC-017). Each defaults to today's width-based behaviour
   * (the phone's arrangement below COMPACT_BAR_W, the open strips above it); `true` forces the
   * phone's arrangement at every width:
   * - filtersSheet: Filters opens the sheet (filters, sort at its foot, Done) instead of open strips.
   * - typesDropdown: the picture types (energy) are one dropdown, not a row of chips.
   * - sortDropdown: sort is one dropdown, not a row of chips.
   * - artTypeInFilters: false keeps the art type row (All / Full / Windowed, Group) under the search
   *   even when Filters is a sheet; true moves it inside the sheet.
   */
  layout?: { filtersSheet?: boolean; typesDropdown?: boolean; sortDropdown?: boolean; artTypeInFilters?: boolean };
  /**
   * Open a color search (app-supplied UI). When set, a "Color" button appears in the search row;
   * the app opens its color picker and returns results via `sendBrowseCommand({type:'showCards'})`.
   * Omitted → no color button. Lives in the browser so every surface (browse + binder picker) has it.
   */
  onColorSearch?: () => void;
  /**
   * What that button says. "Tri-Color Search" named the MECHANISM, which meant nothing to a reader
   * who had not used it; a host that sells it as a way to search by colour should be able to say
   * so. Default keeps the old wording.
   */
  colorSearchLabel?: string;
  /**
   * "Theme Search" button beside Tri-Color: the host runs its demonstration (a ready-made result
   * set via `sendBrowseCommand({type:'showCards'})`, ungated) or its own picker. Omitted → no
   * button. Same row, same NEW! nudge, same glow.
   */
  onThemeSearch?: () => void;
  /**
   * SIMILAR WORDS EVENTS (MIC-024), for the host's analytics. `toggled` on a real flip of the
   * switch (never on load or restore); `searched` once per theme query that ran with the switch on
   * and widened a word, on its first page only, with that page's total. Carries group labels, never
   * the typed text.
   */
  onSimilarWordsEvent?: (e: SimilarWordsEvent) => void;
  /**
   * What that button says. "Theme Search" named the FEATURE, so a reader could not tell it from
   * the paid thing in the search box and pressed it expecting a picker; a host that runs one
   * fixed query as a demonstration should name the query instead. Default keeps the old wording.
   */
  themeSearchLabel?: string;
  /**
   * THE THEME BUTTON IS WORKING (opt-in, owner 2026-11-10: "buttons that take a little while ...
   * should show their state changes and be disabled while processing"). While true every theme
   * button is disabled and dimmed, so a second press cannot fire; the host says what is happening
   * through themeSearchLabel (e.g. "Rolling...").
   */
  themeSearchBusy?: boolean;
  /**
   * A SECONDARY GAME (Lorcana, One Piece): theme terms go to the data project's `theme_search`,
   * rows stay local. The game's public catalog carries no captions or tags, so a themed query
   * (`theme:`, `character:`, `scene:`, …) sends its theme terms, bare words, the toolbar's frame
   * and type chips, and grouping to the server, and maps the ranked ids it answers onto this
   * browser's own `catalog` rows, in server order. Everything else in the query (rarity:, set:,
   * price, have:, comparisons, facet chips, an explicit sort) runs on the device over those rows.
   * A browser with this prop NEVER calls `search_cards`, which only knows Pokémon.
   *
   * THE METER counts theme + words + frame + type matches, before rarity/set/price/have filters. A
   * free (clamped) caller gets the top N by theme rank; the device then filters and sorts those N,
   * so `sort:value` orders the best-ranked N, it does not find the N most valuable. A paid caller
   * (the host's themed-search proxy) gets every hit: with a sort or a device-only filter in play,
   * the browser fetches the whole result before it shows any of it, so the sort and the filters see
   * all of it.
   *
   * `game` is the registry key ('lorcana'); `typeLabel` / `typeGroups` (the registry's type groups,
   * in display order) name and colour the toolbar's type chips and group labels; `tools: false`
   * hides the toolbar (frame, chips, grouping) and searches all art. Needs a loaded `catalog` (the
   * ids are mapped onto it), so a host mounts the browser once it has one. Omit for Pokémon:
   * nothing changes.
   */
  themeServer?: {
    game: string;
    typeLabel?: string;
    typeGroups?: ThemeTypeGroup[];
    tools?: boolean;
  };
  /**
   * POKEMON'S THEME TOOLBAR, for a browser WITHOUT `themeServer` (Pokemon themed search runs on
   * `search_cards`). The same ThemeFilterBar a secondary game gets: All art / Full art / Windowed,
   * type chips (the energy types, Trainer, Energy) and "Group by {typeLabel}". A host passes it only
   * while the data project's registry row says so (`theme_search_games.pokemon.tools`), which it
   * flips on once `search_cards` understands the toolbar (tcgscan-data migration 81).
   *
   * Shown only while a themed query is on screen. Its controls become extra `p_fields` entries of
   * that query (search.ts `themeToolbarFields`): `frame`, `tgroup` per chip, `group`=`type`. At its
   * defaults it adds none, and without this prop every request is byte-identical to before.
   * Grouping: a paid (unclamped) page arrives in type order; a free (clamped) caller gets the best N
   * by rank, which are grouped here by `typeGroups` order, as for a secondary game. Group labels are
   * the server's `type_group` when a row carries it, else the card's own (`localTypeGroup`). Chip
   * counts show when `search_facets` answers them (facets `frame` / `tgroup`); until then the chips
   * show without numbers. Ignored when `themeServer` is set.
   */
  themeTools?: {
    typeLabel?: string;
    typeGroups?: ThemeTypeGroup[];
  };
  /**
   * The set of card ids the user OWNS (own ≥ 1 copy) — a collection-aware overlay layer the app
   * supplies (kit stays source-agnostic). When present: card tiles show an owned check, set tiles
   * show "X / Y · N%" completion, and the `have:` search token (have:yes / have:no, via the
   * Collection chip) filters by ownership. Omit → no collection UI (guests / no inventory). It's a
   * warm concept — ownership is client-side data, so it applies to the catalog (warm) path; cold
   * server search can't filter by it.
   */
  ownedIds?: ReadonlySet<string>;
}

/**
 * Series → Set → Card browser. Search overrides the drill-down; the facet bar applies to
 * the card-list and search-result levels only.
 */
/** What CatalogBrowser reports about the Similar words switch (MIC-024). */
export type SimilarWordsEvent =
  | { type: 'toggled'; game: string; on: boolean }
  | { type: 'searched'; game: string; expanded: SimilarExpansion[]; hits: number };

/** "Also searching: trash, junk, litter (+12)" — one clause per widened word. */
export function describeExpansions(list: readonly SimilarExpansion[], shown = 4, prefix = 'Also searching:'): string {
  const parts = list.map((e) => {
    // One entry per word, not per form: "trash can" stands for "trash cans" too (MIC-024).
    const seen = new Set<string>(wordForms(e.word));
    const words = e.also.filter((w) => {
      const forms = wordForms(w);
      if (forms.some((f) => seen.has(f))) return false;
      forms.forEach((f) => seen.add(f));
      return true;
    });
    const head = words.slice(0, shown).join(', ');
    const more = words.length - shown;
    return list.length > 1 ? `${e.word}: ${head}${more > 0 ? ` (+${more})` : ''}` : `${head}${more > 0 ? ` (+${more})` : ''}`;
  });
  return `${prefix} ${parts.join('; ')}`;
}

export function CatalogBrowser({
  catalog,
  selectedCardId,
  onPickCard,
  onPickVUnion,
  onPickCards,
  pickCardsLabel,
  onAddAllResults,
  addAllMax = 1000,
  addAllLabel,
  addAllInRow = false,
  secondaryRow = false,
  pickCardsActions,
  bigSelection = false,
  cardActions,
  quickAction,
  onCardTap,
  onOpenCard,
  footer,
  analytics,
  analyticsLocked,
  theme: themeProp,
  cardTileWidth = TARGET_TILE_W,
  taxTileHeight = TAX_TILE_H,
  initialSimilar,
  languages: languagesProp,
  showLanguageToggle = true,
  lockedFeatures,
  onLockedFeature,
  cardSize: cardSizeProp,
  onCardSizeChange,
  overlayTopInset = 0,
  renderSheetDone,
  featureRowLead,
  compactHeader = false,
  headless = false,
  dock = false,
  dockExtra,
  resultsAsPages = false,
  explainEmpty = false,
  moreCardActions,
  layout,
  onColorSearch,
  onThemeSearch,
  onSimilarWordsEvent,
  colorSearchLabel = 'Tri-Color Search',
  themeSearchLabel = 'Theme Search',
  themeSearchBusy = false,
  themeServer,
  themeTools: themeToolsProp,
  ownedIds,
}: CatalogBrowserProps) {
  const theme = useMemo(() => resolveTheme(themeProp), [themeProp]);
  // Card-tile size step (scales `cardTileWidth`). Seeded from the app's global `cardSize` prop when
  // given, else the session-sticky browseState. The toolbar toggle overrides locally; when the
  // global prop changes the browser follows it (global-default + local-override).
  //
  // Declared before `styles` because the Size step now sizes the SERIES/SET tiles too (the control
  // is offered at the taxonomy level, where a knob that moved nothing would be a lie), and their
  // height is baked into the stylesheet.
  const [cardSize, setCardSize] = useState<CardSize>(cardSizeProp ?? browseState.cardSize);
  useEffect(() => {
    if (cardSizeProp) setCardSize(cardSizeProp);
  }, [cardSizeProp]);
  // M is the norm the tile height was authored at, so the scale is taken RELATIVE to M: M renders
  // exactly as it always has, S/L step around it.
  const taxTileH = Math.round((taxTileHeight * CARD_SIZE_SCALE[cardSize]) / CARD_SIZE_SCALE.M);
  const styles = useMemo(() => makeStyles(theme, taxTileH), [theme, taxTileH]);
  // Hydrate the content-hashed image manifest and repaint tiles when it lands —
  // card images resolve by id (cardThumbUrl), not from URLs in the catalog.
  useImageManifest();
  // Catalog load phase — drives the search-source badge (on-device vs, later, server search).
  const catalogStatus = useCatalogStatus();

  // Oscillating "NEW!" nudge next to the Tri-Color / Theme Search buttons (only while shown).
  const newWiggle = useRef(new Animated.Value(0)).current;
  const featureRow = !!(onColorSearch || onThemeSearch);
  useEffect(() => {
    if (!featureRow) return;
    const anim = Animated.loop(
      Animated.sequence([
        Animated.timing(newWiggle, { isInteraction: false, toValue: 1, duration: 1600, useNativeDriver: false }),
        Animated.timing(newWiggle, { isInteraction: false, toValue: 0, duration: 1600, useNativeDriver: false }),
      ]),
    );
    anim.start();
    return () => anim.stop();
  }, [featureRow, newWiggle]);

  // Printing-language bound: an explicit `languages` prop PINS this browser; otherwise it follows
  // the shared, user-facing preference (the EN/JP toggle). Subscribing here is what makes a toggle
  // rendered anywhere on the screen re-run this browser's searches.
  const [sharedLanguages] = useBrowseLanguages();
  const langPinned = !!languagesProp?.length;
  const languages = langPinned ? languagesProp! : sharedLanguages;
  // A PINNED browser ignores the shared preference, so its toggle would be a control that changes
  // nothing on screen. Hide it rather than lie about it — hosts get the toggle by NOT pinning.
  const languageToggleVisible = showLanguageToggle && !langPinned;

  // → a stable Set (null = unconstrained, i.e. every language allowed). Keyed by the sorted codes
  // so an inline array prop doesn't thrash memo identity. `langOk` gates the warm/local card lists;
  // every server path is constrained server-side via the `languages` arg to the RPC calls.
  const langSet = useMemo(
    () => (languages.length && languages.length < LANGUAGE_ORDER.length ? new Set(languages) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [languages.join(',')],
  );
  const langOk = (c: CatalogCard) => !langSet || langSet.has(c.language);

  // Hydrate from the session browse state so reopening the picker restores the
  // last search/drill-down/similar view (one search often feeds several pockets).
  const [cardQuery, setCardQuery] = useState(browseState.cardQuery);
  // Debounce so a keystroke doesn't scan ~28k names synchronously.
  const [cardQueryDebounced, setCardQueryDebounced] = useState(browseState.cardQuery);
  useEffect(() => {
    const handle = setTimeout(() => setCardQueryDebounced(cardQuery), 250);
    return () => clearTimeout(handle);
  }, [cardQuery]);

  const [seriesId, setSeriesId] = useState<string | null>(browseState.seriesId);
  const [setId, setSetId] = useState<string | null>(browseState.setId);
  const [selection, setSelection] = useState<FacetSelection>(browseState.selection);

  /**
   * The language bound actually sent to the server: the instance/shared bound, narrowed by the
   * in-UI Language facet chip. `undefined` = unconstrained; `[]` = contradictory (chip and bound
   * disagree), which the clients pass through as "no rows" rather than silently unconstraining.
   *
   * Folding the chip in here is what makes it a real PRE-filter. It used to be warm-only: the
   * chip's values were sent as a `language` facet key, which `search_cards` doesn't know and
   * ignores, so in cold mode the chip looked active while the server returned everything.
   */
  const langArg = useMemo<CardLanguage[] | undefined>(() => {
    const bound = langSet ? ([...langSet] as CardLanguage[]) : null;
    const chip = selection.language ?? [];
    if (chip.length === 0) return bound ?? undefined;
    const fromChip = LANGUAGE_ORDER.filter((c) => chip.includes(languageLabel(c)));
    return bound ? bound.filter((c) => fromChip.includes(c)) : fromChip;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [langSet, selection.language?.join(',')]);

  // UI sort control: null → follow the search box's `sort:` (else relevance).
  const [sortSel, setSortSel] = useState<{ field: QuerySort; dir: SortDir } | null>(
    browseState.sortSel,
  );
  // A secondary game's theme toolbar (ThemeFilterBar), session-sticky like the rest: a remount on
  // a game switch, a shared link and a starred search all keep it. `themeGroupSel` is null until
  // the Group switch is flipped by hand; until then grouping follows the frame (owner decision 7:
  // Windowed groups by type), and a frame change hands it back to that default.
  const [themeFrame, setThemeFrame] = useState<ThemeFrame>(browseState.themeFrame ?? 'all');
  const [themeTypes, setThemeTypes] = useState<string[]>(browseState.themeTypes ?? []);
  const [themeGroupSel, setThemeGroupSel] = useState<boolean | null>(browseState.themeGroup ?? null);
  // Local toggle: apply + lift to the app's global store (if wired).
  const pickCardSize = (s: CardSize) => {
    setCardSize(s);
    onCardSizeChange?.(s);
  };
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  /** On a phone, the control rows fold away once a search has results; Tools brings them back. */
  const [toolsOpen, setToolsOpen] = useState(false);
  // Saved searches — starred query+facets+sort combos, shared across every mounted browser
  // (see savedSearches.ts for the per-platform persistence story).
  const [savedList, setSavedList] = useState<SavedSearch[]>(listSavedSearches());
  useEffect(() => subscribeSavedSearches(() => setSavedList([...listSavedSearches()])), []);
  // Pull the app's persisted stars in (native has no localStorage, so without a store they would
  // not survive a relaunch). Idempotent and cheap after the first call, and it notifies through
  // the subscription above rather than setting state here.
  useEffect(() => {
    void hydrateSavedSearches();
  }, []);
  // "Find similar" mode: results of the data server's embedding RPC for one card.
  const [similarTo, setSimilarTo] = useState<{ ids: string[]; name: string; injected?: boolean } | null>(
    browseState.similarTo,
  );
  const [similarCards, setSimilarCards] = useState<CatalogCard[]>(browseState.similarCards);
  // The ongoing similarity session (seed + every more/less refinement) — see similar.ts.
  const [similarSteps, setSimilarSteps] = useState<SimilarStep[]>(browseState.similarSteps);
  // True only while a similarity request is actually in flight. Without this, an empty result
  // (RPC failure/timeout fails soft to []) was indistinguishable from "still searching" and the
  // grid showed "Searching…" forever — the user's only way out was a full page refresh.
  const [similarBusy, setSimilarBusy] = useState(false);
  const similarReq = useRef(0);

  // Cold path (catalog not loaded yet): text search runs against the server's search_cards RPC.
  // We accumulate pages, guarding against out-of-order responses with a monotonic request token.
  const warm = Boolean(catalog);
  // A THEMED QUERY IS ALWAYS A SERVER QUERY, warm or not. The data project meters `theme:` for
  // anonymous callers (top N rows, true total) and answers a host's paid path unmetered; a warm
  // client that answered from its own bundle would make that meter decorative — a free account
  // is one sign-up from the whole tag set — and it is also what lets the captions leave the
  // bundle. It is the PARSER'S verdict (`parsed` is built further down, so the query is parsed
  // here too): a regex over theme:/art:/scene: missed every other artwork namespace (pokemon:,
  // object:, mood:, ...), which then ran warm over a bundle with no captions and found nothing.
  // A theme the host has LOCKED is stripped by applyFeatureLocks and runs as an ordinary query,
  // so it stays warm.
  const themeParsedRaw = useMemo(
    () => parseQuery(cardQueryDebounced.trim()).fields.some((f) => f.key === 'theme'),
    [cardQueryDebounced],
  );
  const themedQuery = themeParsedRaw && !isLocked(lockedFeatures, 'themeSearch');
  // SIMILAR WORDS (MIC-024): the host's synonym groups, behind one shared switch. Off is today's
  // search exactly; on, a theme word searches its whole group as a union. Flipping it refetches.
  const [similarOn, setSimilarOn] = useSimilarWords();
  const similarGame = themeServer ? themeServer.game : 'pokemon';
  // Always-on hosts get the union with no switch and no hint line (similarWordsAlways).
  const synonymsAvailable = hasThemeSynonyms(similarGame) && !similarWordsAlways();
  const [serverExpanded, setServerExpanded] = useState<SimilarExpansion[]>([]);
  const [themeExpanded, setThemeExpanded] = useState<SimilarExpansion[]>([]);
  // The compact header's fold (compactHeader): folded by the handle or by scrolling the cards down.
  const [headerFolded, setHeaderFolded] = useState(false);
  /** Folded = only the search and the handle show; every strip under the search hides too. */
  const headerAway = headless || (compactHeader && headerFolded);
  const [viewOpen, setViewOpen] = useState(false);
  const foldY = useRef(0);
  /** A desk-wide compact header has no fold (owner, 2026-11-09): kept current below, read by the scroll fold. */
  const wideHeaderRef = useRef(false);
  const similarEventRef = useRef(onSimilarWordsEvent);
  similarEventRef.current = onSimilarWordsEvent;
  const reportSearched = (game: string, expanded: readonly SimilarExpansion[] | undefined, hits: number) => {
    if (!expanded?.length) return;
    similarEventRef.current?.({ type: 'searched', game, expanded: [...expanded], hits });
  };
  // A SECONDARY GAME (`themeServer`) never takes this path: `search_cards` only knows Pokémon, so
  // its themed queries go to `theme_search` instead (see `themeServerActive`) and everything else
  // runs on its own catalog.
  const coldSearch = !themeServer && (!warm || themedQuery) && serverSearchAvailable();
  const [serverCards, setServerCards] = useState<CatalogCard[]>([]);
  const [serverPrice, setServerPrice] = useState<Record<string, number>>({});
  const [serverTotal, setServerTotal] = useState(0);
  /** The meter: the direct path handed back only the free depth of a themed query. */
  const [serverClamped, setServerClamped] = useState(false);
  /** ...and it should not have: the host's paid path refused or failed (see SearchPage.degraded). */
  const [serverDegraded, setServerDegraded] = useState(false);
  /**
   * ...or the server did not answer at all (SearchPage.failed). Kept apart from an empty result
   * so the empty state can say "not responding, retry" instead of "No cards match", which is what
   * a statement timeout on the data project looked like for as long as it lasted.
   */
  const [serverFailed, setServerFailed] = useState(false);
  const [serverLoading, setServerLoading] = useState(false);
  // Cold facet bar: facet key → values for the current query (search_facets, exclude-self).
  const [serverFacets, setServerFacets] = useState<Record<string, string[]>>({});
  const serverOffset = useRef(0);
  const serverToken = useRef(0);
  // Cold drill-down: the tiny public taxonomy stands in for the catalog's series/sets, and a
  // set's cards are fetched from the server on drill (cached per set in the search module).
  const taxonomy = useTaxonomy(coldSearch);
  const tax: TaxonomySource | null = catalog ?? taxonomy;
  const [coldSetCards, setColdSetCards] = useState<CatalogCard[]>([]);
  const [coldSetLoading, setColdSetLoading] = useState(false);
  useEffect(() => {
    if (catalog || !setId || !coldSearch) {
      setColdSetCards([]);
      return;
    }
    let stale = false;
    setColdSetLoading(true);
    fetchSetCards(setId, langArg).then((cards) => {
      if (stale) return;
      setColdSetCards(cards);
      setColdSetLoading(false);
    });
    return () => {
      stale = true;
    };
  }, [catalog, coldSearch, setId, langArg]);
  /** Resolve ids to cards: catalog when warm, a server fetch when cold. */
  const resolveIds = useCallback(
    async (ids: string[]): Promise<CatalogCard[]> => {
      if (catalog) {
        return ids.map((id) => catalog.getCard(id)).filter((c): c is CatalogCard => Boolean(c));
      }
      return fetchCardsByIds(ids);
    },
    [catalog],
  );
  // Cold-resolved cards by id (occupant, similar-source thumbs, command targets) — filled by
  // the effects below so synchronous lookups work without the catalog.
  const [coldCards, setColdCards] = useState<Record<string, CatalogCard>>({});
  /** Best-effort synchronous lookup for thumbs/sheets: catalog, cold cache, or the current view. */
  const findCard = (id: string): CatalogCard | undefined =>
    catalog?.getCard(id) ?? coldCards[id] ?? viewCardsRef.current.find((c) => c.id === id);
  const viewCardsRef = useRef<CatalogCard[]>([]);
  // Cold: resolve the pocket occupant + any similar-source ids that aren't otherwise findable,
  // so the "≈ similar to what's here" shortcut and the source-thumb sheets work for guests.
  useEffect(() => {
    if (catalog) return;
    const wanted = [...(selectedCardId ? [selectedCardId] : []), ...(similarTo?.ids ?? [])];
    const missing = wanted.filter((id) => !coldCards[id]);
    if (missing.length === 0) return;
    let stale = false;
    fetchCardsByIds(missing).then((cards) => {
      if (stale || cards.length === 0) return;
      setColdCards((prev) => ({ ...prev, ...Object.fromEntries(cards.map((c) => [c.id, c])) }));
    });
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalog, selectedCardId, similarTo]);

  // Write every change back so the next mount resumes here.
  useEffect(() => {
    Object.assign(browseState, {
      cardQuery,
      seriesId,
      setId,
      selection,
      sortSel,
      cardSize,
      similarTo,
      similarCards,
      similarSteps,
      themeFrame,
      themeTypes,
      themeGroup: themeGroupSel ?? undefined,
    });
    writeUrlState(!!themeServer || !!themeToolsProp);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardQuery, seriesId, setId, selection, sortSel, cardSize, similarTo, similarCards, similarSteps, themeFrame, themeTypes, themeGroupSel, !!themeServer, !!themeToolsProp]);
  // Tapping a card opens the action sheet (app-supplied actions + built-ins)
  // instead of silently replacing the pocket's occupant.
  const [actionCard, setActionCard] = useState<CatalogCard | null>(null);

  // Multi-select (WEB ONLY): Ctrl/Shift-click toggles cards into `selectedIds`; releasing the
  // modifier with 2+ selected opens the batch sheet. Native has no modifier keys, so this stays
  // dormant there. modifierHeld/selectedIdsRef mirror live values for the window keyup listener
  // (registered once) without re-binding it each render.
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [multiOpen, setMultiOpen] = useState(false);
  // Explicit select mode — the cross-platform path (native has no Ctrl/Shift): toggle it on,
  // tap cards to select, then "Continue". Web additionally supports Ctrl/Shift-click.
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const modifierHeld = useRef(false);
  const selectedIdsRef = useRef<string[]>([]);
  selectedIdsRef.current = selectedIds;
  const clearSelection = () => setSelectedIds([]);
  const toggleSelected = (id: string) =>
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  // Keyboard navigation (WEB ONLY): arrow keys move a focus ring through the grid, Enter opens
  // the focused item (card sheet / drill into series-set), Escape closes the sheet or drops the
  // ring. The window listener is registered once; `keyNavRef` is refreshed every render so the
  // handler always sees the live grid without re-binding.
  const [focusIdx, setFocusIdx] = useState(-1);
  const listRef = useRef<FlatList<BrowseItem>>(null);
  // RESULTS AS PAGES TURN BY ARROW KEY (michi, 2026-11-11: "navigate with mouse wheel scroll and or
  // left right arrows"): while the pointer is over the pages or focus is inside them, Left / Right
  // turn a spread instead of moving the grid's focus ring. Refreshed every render (see below).
  const pagedNavRef = useRef<{ on: boolean; inside: () => boolean; turn: (dir: 1 | -1) => void }>({ on: false, inside: () => false, turn: () => {} });
  const keyNavRef = useRef<{
    count: number;
    cols: number;
    focus: number;
    modalOpen: boolean;
    enter: (index: number) => void;
    escape: () => void;
  }>({ count: 0, cols: 1, focus: -1, modalOpen: false, enter: () => {}, escape: () => {} });
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const g = globalThis as {
      addEventListener?: (t: string, cb: (e: KeyNavEvent) => void) => void;
      removeEventListener?: (t: string, cb: (e: KeyNavEvent) => void) => void;
    };
    if (!g.addEventListener) return;
    const onKey = (e: KeyNavEvent) => {
      // Never hijack typing — the search box (or any input) keeps its keys.
      const tag = (e.target as { tagName?: string } | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      const nav = keyNavRef.current;
      if (e.key === 'Escape') {
        nav.escape();
        return;
      }
      const pg = pagedNavRef.current;
      if (!nav.modalOpen && pg.on && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && pg.inside()) {
        e.preventDefault?.();
        pg.turn(e.key === 'ArrowRight' ? 1 : -1);
        return;
      }
      if (nav.modalOpen || nav.count === 0) return; // modals own their keys
      const delta =
        e.key === 'ArrowRight' ? 1
        : e.key === 'ArrowLeft' ? -1
        : e.key === 'ArrowDown' ? nav.cols
        : e.key === 'ArrowUp' ? -nav.cols
        : null;
      if (delta != null) {
        e.preventDefault?.();
        const next = Math.max(0, Math.min(nav.count - 1, nav.focus < 0 ? 0 : nav.focus + delta));
        setFocusIdx(next);
        try {
          listRef.current?.scrollToIndex({ index: next, viewPosition: 0.5 });
        } catch {
          // out-of-window index — the list will land close enough on the next batch
        }
        return;
      }
      if (e.key === 'Enter' && nav.focus >= 0) {
        e.preventDefault?.();
        nav.enter(nav.focus);
      }
    };
    g.addEventListener('keydown', onKey);
    return () => g.removeEventListener?.('keydown', onKey);
  }, []);

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const g = globalThis as {
      addEventListener?: (t: string, cb: (e: KeyModifiers) => void) => void;
      removeEventListener?: (t: string, cb: (e: KeyModifiers) => void) => void;
    };
    if (!g.addEventListener) return;
    const down = (e: KeyModifiers) => {
      if (e.ctrlKey || e.shiftKey || e.metaKey) modifierHeld.current = true;
    };
    const up = (e: KeyModifiers) => {
      if (e.ctrlKey || e.shiftKey || e.metaKey) return; // another modifier still down
      modifierHeld.current = false;
      if (selectedIdsRef.current.length >= 2) setMultiOpen(true);
    };
    g.addEventListener('keydown', down);
    g.addEventListener('keyup', up);
    return () => {
      g.removeEventListener?.('keydown', down);
      g.removeEventListener?.('keyup', up);
    };
  }, []);
  // Cards | Analytics toggle within a set OR a series (only when `analytics` is enabled).
  // Resets to the card/set grid whenever the drilled-into series or set changes.
  const [analyticsTab, setAnalyticsTab] = useState<'cards' | 'analytics'>('cards');
  useEffect(() => {
    setAnalyticsTab('cards');
  }, [seriesId, setId]);

  // Headline card values (load-once) — powers >$N queries, sort:value, and value labels.
  // Warm: the price summary. Cold: the `cur` the RPC returned with each hit.
  const priceSummary = usePriceSummary();
  // The public price summary serves both tiers; cold search hits also carry their own `cur`.
  const priceOf = (id: string) => priceSummary?.[id]?.cur ?? serverPrice[id] ?? 0;

  // Measured content width → dense column count. 0 until the first layout pass.
  const [containerWidth, setContainerWidth] = useState(0);
  // THE BROWSER'S OWN BOX in the window, read when the Filters sheet opens: the sheet drops over the
  // browser (the editor's dock, /browse's results column), centred, not across the whole page
  // (michi, 2026-11-11). On a native app the browser is the screen, so nothing changes there.
  const browserRef = useRef<View>(null);
  const [browserBox, setBrowserBox] = useState<{ x: number; w: number } | null>(null);
  const onLayout = (e: LayoutChangeEvent) => {
    const w = e.nativeEvent.layout.width;
    if (w > 0 && Math.abs(w - containerWidth) > 0.5) setContainerWidth(w);
  };
  // Phone-width search layout (see the search row). `containerWidth` is 0 before the first layout
  // pass; treating that as NOT compact keeps the wide layout as the default and avoids a visible
  // one-frame reflow on desktop, where the stacked form would otherwise flash first.
  const compactSearch = containerWidth > 0 && containerWidth < COMPACT_SEARCH_W;
  const compactBar = containerWidth > 0 && containerWidth < COMPACT_BAR_W;
  // The thumb dock (dock): a phone-narrow compact browser draws its controls at its foot.
  const docked = dock && compactHeader && !headless && compactBar;
  // THE DESK HEADER (MIC-017, owner 2026-11-09: "on desktop we can make all the collapsed UI fit
  // nicely on 1-2 rows, and maybe the HIDE FILTERS thing would actually not be necessary"): at
  // desk width the compact header is one row of buttons and the search, with no fold handle.
  const wideHeader = compactHeader && containerWidth >= COMPACT_BAR_W;
  wideHeaderRef.current = wideHeader;
  useEffect(() => {
    if (wideHeader && headerFolded) setHeaderFolded(false);
  }, [wideHeader, headerFolded]);

  const clearFilters = () => setSelection({});

  const q = cardQueryDebounced.trim();
  /*
    FILTERS AT EVERY LEVEL (owner, 2026-11-03). On the series and set shelves a filter is either a
    SHELF filter (SHELF_KEYS: Year narrows the tiles in place; series/set/language name the scope)
    or a CARD filter (Rarity, Type, HP...), which turns the shelf into a card grid scoped to where
    you are: every card in this series, or in the whole game at the top. That grid is a search
    with no words, warm (runQuery over the catalog) or cold (search_cards answers facets alone).
  */
  const shelfCardFilter =
    !q && !similarTo && !setId && Object.entries(selection).some(([k, v]) => !SHELF_KEYS.has(k) && v.length > 0);
  const searching = q.length > 0 || shelfCardFilter;
  // Cold (no catalog): search + similar are server-backed, and the drill-down runs off the
  // tiny public taxonomy (per-set cards fetched on drill). 'coldidle' only while the taxonomy
  // itself is still loading / unavailable.
  const level: 'search' | 'similar' | 'cards' | 'sets' | 'series' | 'coldidle' = searching
    ? 'search'
    : similarTo
      ? 'similar'
      : !tax
        ? 'coldidle'
        : setId
          ? 'cards'
          : seriesId
            ? 'sets'
            : 'series';
  const isCardLevel = level === 'cards' || level === 'search' || level === 'similar';
  // A new view (drill, search, similar) invalidates the keyboard-focus index.
  useEffect(() => {
    setFocusIdx(-1);
  }, [level, seriesId, setId, q]);

  // Series + sets are language-tagged (explicit field, else derived) — constrain the taxonomy
  // drill-down to the allowed language(s), same as the card lists, so an EN-only browser never
  // shows JP series/set tiles.
  // A Year filter narrows the tiles themselves: a set by its release year, a series by any of its
  // sets'. The unfiltered lists feed the Year options, so a picked year never hides the others.
  const yearKey = (selection.year ?? []).join(',');
  const allSeries = useMemo(
    () => (tax?.listSeries() ?? []).filter((s) => !langSet || langSet.has(s.language)),
    [tax, langSet],
  );
  const allSets = useMemo(
    () => (tax && seriesId ? tax.listSets(seriesId) : []).filter((s) => !langSet || langSet.has(s.language)),
    [tax, seriesId, langSet],
  );
  const series = useMemo(() => {
    const years = yearKey ? yearKey.split(',') : [];
    if (!years.length || !tax) return allSeries;
    return allSeries.filter((s) => tax.listSets(s.id).some((st) => years.includes(st.releaseDate.slice(0, 4))));
  }, [allSeries, tax, yearKey]);
  const sets = useMemo(() => {
    const years = yearKey ? yearKey.split(',') : [];
    return years.length ? allSets.filter((st) => years.includes(st.releaseDate.slice(0, 4))) : allSets;
  }, [allSets, yearKey]);

  // Collection completion: owned-card counts per set + series, for the "X/Y · N%" tile overlays.
  // Warm-only (needs the catalog to map a card id -> its set/series); one pass over ownedIds via
  // the catalog, memoized so it only recomputes when the inventory or catalog changes. setId is
  // language-specific, so counts stay correct under an EN/JP language bound with no extra work.
  const ownedCounts = useMemo(() => {
    const bySet = new Map<string, number>();
    const bySeries = new Map<string, number>();
    if (catalog && ownedIds && ownedIds.size > 0) {
      for (const c of catalog.listAll()) {
        if (!ownedIds.has(c.id)) continue;
        bySet.set(c.setId, (bySet.get(c.setId) ?? 0) + 1);
        bySeries.set(c.seriesId, (bySeries.get(c.seriesId) ?? 0) + 1);
      }
    }
    return { bySet, bySeries };
  }, [catalog, ownedIds]);
  const showCompletion = Boolean(catalog && ownedIds && ownedIds.size > 0);

  // The parsed search-box query (grammar: words, key:value fields, price bounds, sort).
  const parsed = useMemo(() => parseQuery(q), [q]);
  // Effective sort: the UI sort control wins; otherwise the search box's `sort:` (or relevance).
  const effSort = useMemo<{ field: QuerySort; dir: SortDir }>(() => {
    if (sortSel) return sortSel;
    if (parsed.sort !== 'relevance') return { field: parsed.sort, dir: parsed.sortDir };
    return { field: 'relevance', dir: 'desc' };
  }, [sortSel, parsed.sort, parsed.sortDir]);
  // The query actually run/described/labelled, with the effective sort folded in — then stripped
  // of any host-locked feature. Enforcing HERE (rather than only on the chips) is what stops a
  // locked user reaching the feature by typing `sort:value` or `>$100` into the box; every
  // consumer downstream — warm runQuery, the cold RPC, facets, the query echo — reads effParsed.
  const effParsed = useMemo(
    () => applyFeatureLocks({ ...parsed, sort: effSort.field, sortDir: effSort.dir }, lockedFeatures),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [parsed, effSort, lockedFeatures?.join(',')],
  );
  // A LOCKED theme: TYPED INTO THE BOX. The notice below says it was dropped; this also tells the
  // host, once per distinct query, so it can put its own offer in front of the person — the
  // notice is passive and easy to miss under a grid that still returned something.
  const themeTyped = parsed.fields.some((f) => f.key === 'theme');
  const themeLocked = themeTyped && isLocked(lockedFeatures, 'themeSearch');
  // ONLY FOR A QUERY TYPED INTO THIS BROWSER. The search box is shared state, so a locked theme
  // left in it on one screen is still there when a second browser mounts (the binder's card
  // picker, say) — and firing the host's offer on mount for a query nobody typed just now sent a
  // person to the plans page for tapping a pocket. The key seen at mount is taken as already
  // dealt with; only a CHANGE after that reaches the host. The passive notice still shows.
  const themeKey = themeLocked ? parsed.fields.filter((f) => f.key === 'theme').map((f) => f.value).join('|') : '';
  const lastThemeNotified = useRef<string | null>(null);
  useEffect(() => {
    if (lastThemeNotified.current === null) {
      lastThemeNotified.current = themeKey;
      return;
    }
    if (!themeKey || lastThemeNotified.current === themeKey) {
      if (!themeKey) lastThemeNotified.current = '';
      return;
    }
    lastThemeNotified.current = themeKey;
    onLockedFeature?.('themeSearch');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [themeKey]);
  // What the lock dropped from what the user typed, so the UI can say so instead of appearing
  // to disagree with the query.
  const lockNotice = useMemo(
    () => lockedQueryNotice({ ...parsed, sort: effSort.field, sortDir: effSort.dir }, lockedFeatures),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [parsed, effSort, lockedFeatures?.join(',')],
  );

  // ---- A SECONDARY GAME'S THEME SEARCH (`themeServer`) ----------------------------------------
  // The themed half of the query (theme terms, bare words, the toolbar) goes to `theme_search`,
  // which answers ranked ids; `viewCards` maps them onto this browser's catalog and runs the rest
  // of the query there. A theme the host has locked was stripped by applyFeatureLocks, so the
  // query runs as an ordinary local one and this stays off.
  const themeServerActive =
    Boolean(themeServer && catalog) && searching && effParsed.fields.some((f) => f.key === 'theme');
  /** Pokemon's toolbar (`themeTools`): a browser without `themeServer` whose host offers it. */
  const pokeTools = !themeServer && !!themeToolsProp;
  /** The registry offers the toolbar. Without it the search is all art, no chips, ungrouped. */
  const themeTools = themeServer ? themeServer.tools !== false : pokeTools;
  const themeGroups = (themeServer ? themeServer.typeGroups : themeToolsProp?.typeGroups) ?? [];
  const themeTypeLabel = themeServer ? themeServer.typeLabel : themeToolsProp?.typeLabel;
  const themeGroupKeys = themeGroups.map((g) => g.key).join('|');
  // Only THIS game's group keys reach the server: a remount on a game switch reseeds the chips from
  // the shared browseState, which can still hold the previous game's inks.
  const themeTypesEff = useMemo(
    () => (themeTools ? themeTypes.filter((k) => themeGroups.some((g) => g.key === k)) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [themeTools, themeTypes, themeGroupKeys],
  );
  const themeFrameEff: ThemeFrame = themeTools ? themeFrame : 'all';
  const themeGroupOn = themeTools && themeGroups.length > 0 && (themeGroupSel ?? themeFrameEff === 'window');
  const themeQuery = useMemo<ThemeQuery>(
    () => ({
      themes: effParsed.fields.filter((f) => f.key === 'theme').map((f) => f.value),
      exactThemes: effParsed.fields.filter((f) => f.key === 'theme' && f.exact).map((f) => f.value),
      words: effParsed.words,
      frame: themeFrameEff,
      types: themeTypesEff,
      group: themeGroupOn,
    }),
    [effParsed, themeFrameEff, themeTypesEff, themeGroupOn],
  );
  // ---- POKEMON'S THEME TOOLBAR (`themeTools`) ----------------------------------------------------
  // A themed Pokemon query is a `search_cards` query (cold, or warm through `themedQuery`); the
  // toolbar rides on it as extra p_fields (search.ts ThemeToolbar). Off, or at its defaults, every
  // request body is exactly what it was.
  const pokeToolbarActive =
    pokeTools && coldSearch && searching && effParsed.fields.some((f) => f.key === 'theme');
  const pokeToolbarKey = pokeToolbarActive ? JSON.stringify([themeFrameEff, themeTypesEff, themeGroupOn]) : '';
  const pokeToolbar = useMemo<ThemeToolbar | undefined>(
    () => (pokeToolbarActive ? { frame: themeFrameEff, types: themeTypesEff, group: themeGroupOn } : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pokeToolbarKey],
  );
  /** Pokemon chip counts from `search_facets` (facets frame / tgroup); null until it answers them. */
  const [pokeCounts, setPokeCounts] = useState<ThemeFacetCounts | null>(null);
  /** Either game's toolbar is on screen (a themed result whose toolbar the host offers). */
  const toolbarActive = themeTools && (themeServerActive || pokeToolbarActive);
  /** What one result set answers: a change refetches from page 0. '' while inactive. */
  const themeReqKey = themeServerActive ? JSON.stringify([themeServer!.game, themeQuery, langArg ?? null, similarOn]) : '';
  /** The chip counts' key: the same query minus grouping, which counts nothing. */
  const themeCountKey =
    themeServerActive && themeTools
      ? JSON.stringify([themeServer!.game, { ...themeQuery, group: false }, langArg ?? null, similarOn])
      : '';
  // WHEN EVERY HIT MUST BE HERE BEFORE ANY IS SHOWN (CP-3): an explicit sort, or a filter only the
  // device can apply (rarity:, set:, lang:, price, comparisons, have:, a facet chip). Either one
  // over a partial result would be wrong rather than merely short: a value sort that only saw the
  // first page, or a rarity filter that found 4 of 40. The Language chip is not one of them: it is
  // folded into `langArg`, which the server already applies.
  const themeLocal = useMemo(() => withoutTheme(effParsed), [effParsed]);
  const themeNeedsAll =
    effSort.field !== 'relevance' ||
    themeLocal.fields.length > 0 ||
    themeLocal.comparisons.length > 0 ||
    themeLocal.minPrice != null ||
    themeLocal.maxPrice != null ||
    (themeLocal.owned != null && !!ownedIds) ||
    Object.entries(selection).some(([key, values]) => key !== 'language' && values.length > 0);
  const [themeHits, setThemeHits] = useState<ThemeHit[]>([]);
  const [themeTotal, setThemeTotal] = useState(0);
  /** The meter, as on the cold path: a free caller got the top `free_theme_depth` hits only. */
  const [themeClamped, setThemeClamped] = useState(false);
  /** ...and should not have: the host's paid path broke (ThemePage.degraded). */
  const [themeDegraded, setThemeDegraded] = useState(false);
  /** The server did not answer (ThemePage.failed): "not responding, retry", never "No cards match". */
  const [themeFailed, setThemeFailed] = useState(false);
  const [themeLoading, setThemeLoading] = useState(false);
  /** No further page can be had: every hit is here, the server stopped short, or the offset cap. */
  const [themeEnd, setThemeEnd] = useState(true);
  const [themeCounts, setThemeCounts] = useState<ThemeFacetCounts | null>(null);
  /** Bumped by the theme Retry: refetches the same query (never `search_cards`). */
  const [themeAttempt, setThemeAttempt] = useState(0);
  const themeToken = useRef(0);
  /** The request the theme state above answers. Until it equals `themeReqKey`, the render between
   *  a query change and its fetch reads as loading rather than as "No cards match". */
  const themeStateKey = useRef('');
  const themePending = themeServerActive && (themeLoading || themeStateKey.current !== themeReqKey);
  /** More pages exist and may be fetched (never on a clamped page: the meter says what is withheld). */
  const themeMore = !themeClamped && !themeEnd;

  // Cards currently in view, before facet filtering: ranked full-corpus search results
  // (bare words match name/artist/set/series/rarity/type/stage — name hits rank first),
  // similar-mode results, or the set's cards.
  const viewCards = useMemo<CatalogCard[]>(() => {
    // A secondary game's themed query: the server's ranked ids, onto this catalog's rows, then the
    // rest of the query on the device. Ids the bundle lacks are dropped (mergeThemeHits).
    if (themeServerActive) {
      // Nothing renders from a partial result that must be whole (see themeNeedsAll).
      if (themeNeedsAll && (themePending || themeMore)) return [];
      // CP-2: the server ignores grouping for a clamped (free) call and returns the best N by rank,
      // so the N rows are grouped here, a stable sort by the registry's order. A paid page already
      // arrives grouped.
      const merged = mergeThemeHits(themeHits, (id) => catalog!.getCard(id), {
        keep: langOk,
        groupOrder: themeClamped && themeGroupOn ? themeGroups.map((g) => g.key) : undefined,
      });
      const kept = filterCards(merged, themeLocal, priceOf, ownedIds);
      return effSort.field === 'relevance' ? kept : sortCards(kept, effParsed, priceOf);
    }
    // Cold search: the accumulated server-search pages (already language-constrained server-side).
    // A themed query is served this way even when warm — see `themedQuery`.
    if ((!catalog || (themedQuery && coldSearch)) && searching) {
      // OWNERSHIP IS THE ONE FILTER THE SERVER CANNOT PRE-APPLY: it never sees the collection, so
      // unlike the language bound there is nothing to thread into the call. Cold mode therefore
      // filters the returned page, which thins a page instead of searching the whole corpus - the
      // honest trade against what this did before, which was to accept `have:` and ignore it, so
      // the Collection chip lit up and changed nothing.
      const rows =
        ownedIds && effParsed.owned != null
          ? serverCards.filter((c) => ownedIds.has(c.id) === effParsed.owned)
          : serverCards;
      // Pokemon's "Group by type" on a relevance result: a stable sort by the registry's order, so
      // rank holds inside each group. A paid page already arrives in that order (a no-op here); a
      // free (clamped) page is the best N by rank, which the server does not group (CP-2).
      if (pokeToolbarActive && themeGroupOn && effSort.field === 'relevance') {
        const keys = themeGroups.map((g) => g.key);
        const labelled = rows.map((c) => (c.themeGroup ? c : { ...c, themeGroup: localTypeGroup(c, keys) }));
        return groupByOrder(labelled, keys, (c) => c.themeGroup ?? '');
      }
      return rows;
    }
    if (catalog && searching)
      return runQuery(catalog.listAll().filter(langOk), effParsed, priceOf, Infinity, ownedIds);
    // Set cards / similar results (warm from the catalog, cold from the per-set fetch): keep
    // their natural order (collector number / best-match) until the UI sort control asks for
    // something else, then re-sort by the chosen field. The language bound applies to every local
    // list so facet options + counts stay consistent with what's shown.
    const rawBase = similarTo ? similarCards : setId ? (catalog ? catalog.listCards(setId) : coldSetCards) : [];
    const base = langSet ? rawBase.filter(langOk) : rawBase;
    if (effSort.field === 'relevance' || base.length === 0) return base;
    return sortCards(base, effParsed, priceOf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalog, searching, serverCards, coldSetCards, effParsed, effSort.field, setId, similarTo, similarCards, priceSummary, langSet, ownedIds,
    themeServerActive, themeNeedsAll, themePending, themeMore, themeHits, themeClamped, themeGroupOn, themeGroupKeys, themeLocal,
    pokeToolbarActive]);
  viewCardsRef.current = viewCards;

  // Cold search: (re)fetch page 0 when the query/sort/facet selection changes; the token guard
  // drops stale responses. A page's `total` + prices land in state for the header/tiles.
  const fetchServerPage = useCallback(
    async (offset: number, replace: boolean) => {
      const token = ++serverToken.current;
      setServerLoading(true);
      const page = await searchCards(effParsed, {
        limit: PAGE_SIZE,
        offset,
        facets: selection,
        languages: langArg,
        toolbar: pokeToolbar,
      });
      if (serverToken.current !== token) return; // a newer request superseded this one
      serverOffset.current = offset + page.cards.length;
      setServerTotal(page.total);
      if (replace) {
        setServerExpanded(page.expanded ?? []);
        if (offset === 0 && !page.failed) reportSearched('pokemon', page.expanded, page.total);
        setServerClamped(page.clamped);
        setServerDegraded(page.degraded);
        setServerFailed(page.failed);
      }
      setServerPrice((prev) => (replace ? page.priceById : { ...prev, ...page.priceById }));
      setServerCards((prev) => (replace ? page.cards : [...prev, ...page.cards]));
      setServerLoading(false);
    },
    // similarOn: the switch changes the request body (expandThemeFields reads it at call time).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [effParsed, selection, langArg, pokeToolbar, similarOn],
  );
  useEffect(() => {
    if (!coldSearch || !searching) {
      setServerCards([]);
      setServerTotal(0);
      setServerClamped(false);
      setServerDegraded(false);
      setServerFailed(false);
      setServerExpanded([]);
      setServerFacets({});
      setPokeCounts(null);
      serverOffset.current = 0;
      return;
    }
    fetchServerPage(0, true);
    // Facet options for the same query (exclude-self server-side) — drives the cold facet bar —
    // and, with Pokemon's toolbar on screen, its chip counts from the same call.
    let stale = false;
    searchFacetsWithCounts(effParsed, selection, langArg, pokeToolbar).then(({ facets, counts }) => {
      if (stale) return;
      setServerFacets(facets);
      setPokeCounts(counts);
    });
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coldSearch, searching, fetchServerPage]);

  // Ids currently in view (search results / set cards) — keeps facet options and the V-UNION
  // groups relevant to what's actually on screen.
  const inView = useMemo(() => new Set(viewCards.map((c) => c.id)), [viewCards]);
  // Offer the Size=V-UNION option only when a group's pieces are actually in view.
  const hasVUnionInView = useMemo(
    () => (catalog?.vunionGroups() ?? []).some((g) => g.pieces.some((pid) => inView.has(pid))),
    [catalog, inView],
  );

  // Facet options narrow to the searched/filtered subset: each facet's values are the ones
  // present after the OTHER facets' selections are applied (exclude self, so you can still
  // change this facet). Standard faceted search — one pass per facet, not recursive. Facets
  // with <2 options in the subset drop out. Cold (server search): the same options come from
  // the search_facets RPC (exclude-self computed server-side); V-UNION stays warm-only.
  // Whether the current view is a COMPLETE local card list (warm anything, or a cold set /
  // similar view). Then facets + filtering run client-side over it, exactly like warm; only
  // cold SEARCH (server-paginated, not fully local) uses the server-computed facet values.
  const localView = Boolean(catalog) || !searching;
  const facetOptions = useMemo(() => {
    if (!isCardLevel) return [];
    if (!localView) {
      if (!coldSearch) return [];
      return FACETS.map((f) => {
        const selected = selection[f.key] ?? [];
        const values = orderFacetValues(f.key, [...(serverFacets[f.key] ?? []), ...selected]);
        return { facet: f, values };
      }).filter((o) => o.values.length >= 2 || (selection[o.facet.key]?.length ?? 0) > 0);
    }
    return FACETS.map((f) => {
      const subset = applyFacets(viewCards, { ...selection, [f.key]: [] });
      const selected = selection[f.key] ?? [];
      // Currently-selected values ALWAYS stay visible (even if absent from the subset), so a
      // filter that now matches nothing is still deselectable — never a silent stuck 0.
      const values = [...new Set([...f.available(subset), ...selected])];
      if (f.key === 'size' && hasVUnionInView && !values.includes(VUNION_SIZE)) {
        values.push(VUNION_SIZE);
      }
      return { facet: f, values };
    }).filter((o) => o.values.length >= 2 || (selection[o.facet.key]?.length ?? 0) > 0);
  }, [isCardLevel, localView, coldSearch, serverFacets, viewCards, selection, hasVUnionInView]);

  // THE SHELF'S FILTERS (series and set levels): Year from the tiles, then every card facet over
  // the cards in scope, the catalog's when warm, `search_facets` with no words when cold. Worked
  // out only while the shelf's Sort & filter row is open.
  const shelfLevel = level === 'series' || level === 'sets';
  const shelfToolsOpen = shelfLevel && toolsOpen;
  const [shelfServerFacets, setShelfServerFacets] = useState<Record<string, string[]>>({});
  useEffect(() => {
    if (!shelfToolsOpen || catalog) return;
    let stale = false;
    searchFacetsWithCounts(parseQuery(''), seriesId ? { series: [seriesId] } : {}, langArg).then(({ facets }) => {
      if (!stale) setShelfServerFacets(facets);
    });
    return () => {
      stale = true;
    };
  }, [shelfToolsOpen, catalog, seriesId, langArg]);
  const shelfFacetOptions = useMemo(() => {
    if (!shelfToolsOpen) return [];
    const yearFacet = FACETS.find((f) => f.key === 'year')!;
    const dates = seriesId
      ? allSets.map((st) => st.releaseDate)
      : allSeries.flatMap((s) => (tax?.listSets(s.id) ?? []).map((st) => st.releaseDate));
    const years = [...new Set(dates.map((d) => d.slice(0, 4)).filter(Boolean))].sort().reverse();
    const scoped = catalog
      ? catalog.listAll().filter((c) => langOk(c) && (!seriesId || c.seriesId === seriesId))
      : null;
    const cardOptions = FACETS.filter((f) => !SHELF_KEYS.has(f.key) && f.key !== 'size').map((f) => ({
      facet: f,
      values: scoped ? f.available(scoped) : orderFacetValues(f.key, shelfServerFacets[f.key] ?? []),
    }));
    return [{ facet: yearFacet, values: years }, ...cardOptions].filter(
      (o) => o.values.length >= 2 || (selection[o.facet.key]?.length ?? 0) > 0,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shelfToolsOpen, catalog, seriesId, allSets, allSeries, tax, shelfServerFacets, langSet, selection]);

  // Local views filter client-side; cold search results arrive already facet-filtered.
  const filteredCards = useMemo(
    () => (localView ? applyFacets(viewCards, selection) : viewCards),
    [localView, viewCards, selection],
  );
  const activeFilterCount = useMemo(
    () => Object.values(selection).reduce((n, vals) => n + vals.length, 0),
    [selection],
  );

  // Dense grid geometry from the measured width. Falls back to a sane default pre-layout.
  const { numColumns, tileW: gridTileW, taxCols, taxTileW } = useMemo(() => {
    if (containerWidth <= 0) {
      return { numColumns: 4, tileW: cardTileWidth, taxCols: 2, taxTileW: TARGET_TAX_TILE_W };
    }
    // Card grid columns/width for the Size step — the shared kit norm (see cardSize.ts).
    const cCols = cardGridColumns(containerWidth, cardTileWidth, cardSize, GRID_GAP);
    const cW = cardTileWidthFor(containerWidth, cCols, GRID_GAP);
    // Series/set tiles: 2–4 wide columns (bigger cover art than the card tiles), then stepped by
    // the Size control RELATIVE to M, so M packs exactly as it always has while S/L step around
    // it. Clamped to at least one column so L can go full width on a phone.
    const tBase = Math.max(2, Math.min(4, Math.floor((containerWidth + GRID_GAP) / (TARGET_TAX_TILE_W + GRID_GAP))));
    const tCols = Math.max(1, Math.round((tBase * CARD_SIZE_FRACTION[cardSize]) / CARD_SIZE_FRACTION.M));
    const tW = Math.floor((containerWidth - GRID_GAP * (tCols - 1)) / tCols);
    return { numColumns: cCols, tileW: cW, taxCols: tCols, taxTileW: tW };
  }, [containerWidth, cardTileWidth, cardSize]);

  const cols = isCardLevel ? numColumns : taxCols;
  const cardRowHeight = Math.round(gridTileW * CARD_ASPECT + CARD_LABEL_H + ROW_GAP);
  const rowHeight = isCardLevel ? cardRowHeight : taxTileH + ROW_GAP;

  // Size=V-UNION surfaces assembled group tiles (no per-card signal exists for them). Shown
  // ahead of any plain cards the rest of the Size selection matches (Standard/Jumbo).
  const showVUnionGroups = isCardLevel && catalog && (selection.size ?? []).includes(VUNION_SIZE);
  const data = useMemo<BrowseItem[]>(() => {
    if (level === 'series') return series.map((s) => ({ kind: 'series' as const, series: s }));
    if (level === 'sets') return sets.map((s) => ({ kind: 'set' as const, set: s }));
    // A grouped theme result (in group order unless an explicit sort reordered it): the first tile
    // of each group carries its label. Full-width section headers would need the grid's
    // getItemLayout to know about them, so that is a later change.
    const grouped = (themeServerActive || pokeToolbarActive) && themeGroupOn && effSort.field === 'relevance';
    let prevGroup: string | undefined;
    const cards: BrowseItem[] = filteredCards.map((c) => {
      if (!grouped || c.themeGroup === prevGroup) return { kind: 'card' as const, card: c };
      prevGroup = c.themeGroup;
      const g = themeGroups.find((x) => x.key === c.themeGroup);
      return {
        kind: 'card' as const,
        card: c,
        groupStart: g ?? { key: c.themeGroup ?? '', label: c.themeGroup || 'Other', color: '' },
      };
    });
    if (!showVUnionGroups || !catalog) return cards;
    // Only groups relevant to the CURRENT view: a group qualifies when one of its piece cards is
    // in the searched/set cards. So "charizard" + V-UNION returns nothing (no Charizard V-UNION),
    // while "greninja" surfaces the Greninja group. Without this every group shows on every query.
    const groups = catalog
      .vunionGroups()
      .filter((g) => g.pieces.some((pid) => inView.has(pid)))
      .map((g) => ({ kind: 'vunion' as const, group: g }));
    return [...groups, ...cards];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [level, series, sets, filteredCards, inView, showVUnionGroups, catalog, themeServerActive, pokeToolbarActive, themeGroupOn, effSort.field, themeGroupKeys]);

  // Warm the first row of card images through the cache once per distinct view (set/filter/
  // search change), off the render path. Guarded so it fires at most once per view key.
  const prefetchedKey = useRef<string | null>(null);
  // A theme toolbar change is a view change too: back to the top, like a new filter.
  const viewKey =
    `${level}:${setId ?? ''}:${q}:${JSON.stringify(selection)}` +
    (themeServer || pokeTools ? `:${themeFrameEff}:${themeTypesEff.join(',')}:${themeGroupOn}` : '');
  // Infinite scroll: reveal a page of rows, grow on end-reached. Reset to the top when the
  // view (level/search/filters) or the sort changes.
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [viewKey, effSort.field, effSort.dir]);
  // Local views paginate client-side (slice a growing window). A SERVER-PAGED search (cold, or a
  // warm themed Pokemon query, which `search_cards` answers a page at a time) shows every page
  // fetched so far and asks for the next one at the end. Paging and facets are separate decisions:
  // a warm themed result keeps its facets local over the loaded rows (`localView`), but it is paged
  // on the server; slicing it locally stopped it at the first page.
  const serverPaged = searching && (!catalog || (themedQuery && coldSearch));
  const visibleData = useMemo(
    () => (localView && !serverPaged ? data.slice(0, visibleCount) : data),
    [localView, serverPaged, data, visibleCount],
  );
  /**
   * Fetch `theme_search` pages for the current request, after the hits in `base` ([] = a fresh
   * query from page 0). `drain` keeps going until every hit is here or the offset cap, and nothing
   * is published until it stops (see themeNeedsAll). A newer call (a new query, a Retry, an
   * unmount's reset) supersedes this one through the token, which also ends a drain loop.
   */
  const fetchThemes = async (base: ThemeHit[], drain: boolean) => {
    if (!themeServer) return;
    const token = ++themeToken.current;
    const key = themeReqKey;
    const fresh = base.length === 0;
    setThemeLoading(true);
    let hits = base;
    let total = fresh ? 0 : themeTotal;
    let clamped = fresh ? false : themeClamped;
    let degraded = fresh ? false : themeDegraded;
    let end = false;
    for (;;) {
      const first = hits.length === 0;
      const limit = drain ? THEME_DRAIN_PAGE : THEME_PAGE;
      const page = await searchThemes(themeServer.game, themeQuery, {
        limit,
        offset: hits.length,
        languages: langArg,
      });
      if (themeToken.current !== token) return; // a newer request superseded this one
      // A SHORT later page that leaves the result short of its total is not the end of the rows:
      // the server pinned it to the free top N, because the host's paid path broke mid-result and
      // the direct call that answered instead is metered (a metered call ignores the offset).
      // Asking again would fetch those same N rows until the offset reached the total, so it is a
      // failed page.
      const cut = !first && page.hits.length < limit && hits.length + page.hits.length < page.total;
      if (page.failed || cut) {
        if (!fresh && !drain) {
          // A lazy page: keep what is on screen. The list simply ends here.
          setThemeLoading(false);
          return;
        }
        // Page 0, or a drain that can no longer be whole: say the server did not answer.
        themeStateKey.current = key;
        setThemeHits([]);
        setThemeTotal(0);
        setThemeClamped(false);
        setThemeDegraded(false);
        setThemeFailed(true);
        setThemeEnd(true);
        setThemeLoading(false);
        return;
      }
      hits = first ? page.hits : [...hits, ...page.hits];
      if (first) {
        clamped = page.clamped;
        degraded = page.degraded;
        setThemeExpanded(page.expanded ?? []);
        if (fresh) reportSearched(themeServer.game, page.expanded, page.total);
      }
      if (first || page.hits.length > 0) total = page.total;
      end = page.hits.length < limit || hits.length >= total || hits.length >= THEME_MAX_OFFSET;
      if (!drain || clamped || end) break;
    }
    themeStateKey.current = key;
    setThemeHits(hits);
    setThemeTotal(total);
    setThemeClamped(clamped);
    setThemeDegraded(degraded);
    setThemeFailed(false);
    setThemeEnd(end);
    setThemeLoading(false);
    // A lazy page grows the window with it, so the list's content length grows and the next
    // end-reached fires (VirtualizedList fires once per content length).
    if (!fresh && !drain) setVisibleCount((n) => n + PAGE_SIZE);
  };
  // A new themed request (or a Retry): page 0, draining when the query needs every hit. Leaving
  // the themed path clears it and cancels anything in flight.
  useEffect(() => {
    if (!themeServerActive) {
      ++themeToken.current;
      themeStateKey.current = '';
      setThemeHits([]);
      setThemeTotal(0);
      setThemeClamped(false);
      setThemeDegraded(false);
      setThemeFailed(false);
      setThemeLoading(false);
      setThemeEnd(true);
      return;
    }
    void fetchThemes([], themeNeedsAll);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [themeReqKey, themeAttempt]);
  // The same request turned into one that needs every hit (a sort, a rarity: or a facet chip added
  // over a lazily paged result): drain the rest. Not while page 0 of a NEW request is on its way
  // (the state still answers the old one), which the effect above has already asked for.
  useEffect(() => {
    if (!themeServerActive || !themeNeedsAll || !themeMore || themeLoading || themeFailed) return;
    if (themeStateKey.current !== themeReqKey) return;
    void fetchThemes(themeHits, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [themeServerActive, themeNeedsAll, themeMore, themeLoading, themeFailed, themeReqKey]);
  // The toolbar's chip counts (CP-5): always `theme_facets`, once per query, never counted here.
  useEffect(() => {
    if (!themeCountKey || !themeServer) {
      setThemeCounts(null);
      return;
    }
    let stale = false;
    themeFacets(themeServer.game, themeQuery, { languages: langArg }).then((counts) => {
      if (!stale) setThemeCounts(counts);
    });
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [themeCountKey, themeAttempt]);

  // End-reached: grow the client window (local views) or fetch the next server page.
  //
  // CALLED FROM THREE PLACES (2026-10-26). The FlatList's own onEndReached fires on a scroll event
  // when the end comes within reach, once per content length. That is not enough in a host where
  // the viewport is already AT the end when the content grows (a wheel at the bottom of a sheet or
  // a dock, a short list): the content length changes, no scroll event follows, and the list stalls
  // with "217 results" over 90 tiles. So the same handler also runs from onContentSizeChange when
  // the viewport is within a page of the new end, and from a "Load more" row at the foot, for a
  // host where neither event reaches the list.
  const onEndReached = () => {
    if (serverPaged || !localView) {
      // A clamped page has nothing behind it to fetch: the meter row says what was withheld.
      if (coldSearch && !serverLoading && !serverClamped && serverCards.length < serverTotal) {
        fetchServerPage(serverOffset.current, false);
      }
      return;
    }
    // A themed result on the relevance path with no device-only term pages LAZILY: every fetched
    // row is shown, so the next theme page is asked for while the window still has a page of
    // headroom. (A result that must be whole was drained before it rendered; a clamped one has
    // nothing behind it.)
    if (
      themeServerActive &&
      !themeNeedsAll &&
      themeMore &&
      !themeLoading &&
      visibleCount + PAGE_SIZE > data.length - PAGE_SIZE
    ) {
      void fetchThemes(themeHits, false);
    }
    setVisibleCount((n) => (n < data.length ? Math.min(n + PAGE_SIZE, data.length) : n));
  };
  const onEndReachedRef = useRef(onEndReached);
  onEndReachedRef.current = onEndReached;
  /** Is there anything past what the list shows: a client window still short of the data, a
   *  lazy themed page, or a server page not yet asked for. Drives the Load more row. */
  const moreToLoad =
    serverPaged || !localView
      ? coldSearch && !serverClamped && serverCards.length < serverTotal
      : visibleCount < data.length || (themeServerActive && !themeNeedsAll && themeMore);
  const loadingMore = serverLoading || themeLoading;
  // ADD ALL (michi MIC-091). A server search with pages still to fetch counts its total; a themed
  // secondary game still paging lazily is left out (its rows are not all known).
  const addAllDrains = coldSearch && (serverPaged || !localView) && !serverClamped && serverCards.length < serverTotal;
  const addAllOwnedCut = !!ownedIds && effParsed.owned != null;
  const addAllTotal = addAllDrains && !addAllOwnedCut ? Math.max(serverTotal, filteredCards.length) : filteredCards.length;
  const addAllOn = !!onAddAllResults && isCardLevel && !(themeServerActive && themeMore) && addAllTotal >= 2;
  const addAllCap = Math.max(1, addAllMax);
  const addAllN = Math.min(addAllTotal, addAllCap);
  const [metaRowW, setMetaRowW] = useState(0);
  const fullWords = addAllLabel ? addAllLabel(addAllN, addAllTotal, false) : '';
  // The full words, unless the row is too narrow for them beside Select and Clear (about 7.2px a
  // character at 13px bold, the buttons' padding, and ~150px for Select, Clear and the gaps).
  const addAllCompact = !!addAllLabel && addAllInRow && metaRowW > 0 && fullWords.length * 7.2 + 24 + 150 > metaRowW;
  const addAllWords = addAllLabel
    ? addAllCompact ? addAllLabel(addAllN, addAllTotal, true) : fullWords
    : addAllTotal > addAllCap
      ? `Add the first ${count(addAllCap)} to a binder`
      : `Add all ${count(addAllTotal)} cards to a binder`;
  const [addAllBusy, setAddAllBusy] = useState(false);
  const runAddAll = async () => {
    if (!onAddAllResults || addAllBusy) return;
    let list: CatalogCard[] = filteredCards;
    if (addAllDrains) {
      setAddAllBusy(true);
      try {
        const rows = [...serverCards];
        let offset = serverOffset.current;
        while (rows.length < Math.min(serverTotal, addAllCap)) {
          const page = await searchCards(effParsed, { limit: PAGE_SIZE, offset, facets: selection, languages: langArg, toolbar: pokeToolbar });
          if (page.failed || !page.cards.length) break;
          rows.push(...page.cards);
          offset += page.cards.length;
        }
        list = addAllOwnedCut ? rows.filter((c) => ownedIds!.has(c.id) === effParsed.owned) : rows;
      } finally {
        setAddAllBusy(false);
      }
    }
    const seen = new Set<string>();
    const cards = list.filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true))).slice(0, addAllCap);
    onAddAllResults(cards.map((c) => c.id), cards, addAllTotal);
  };
  // The viewport, from the list's own events, so a content-size change can tell whether the end
  // is already in view. Offsets are in the list's coordinates whatever the host does around it.
  const listOffset = useRef(0);
  const listHeight = useRef(0);
  const onListScroll = (e: { nativeEvent: { contentOffset: { y: number }; layoutMeasurement: { height: number } } }) => {
    listOffset.current = e.nativeEvent.contentOffset.y;
    listHeight.current = e.nativeEvent.layoutMeasurement.height;
    if (compactHeader && !wideHeaderRef.current) {
      // Fold on crossing 120 px going down, open again at the very top. Crossings only, so a tap
      // on the handle is not undone by the next scroll event.
      const y = e.nativeEvent.contentOffset.y;
      const prev = foldY.current;
      foldY.current = y;
      if (prev <= 120 && y > 120) setHeaderFolded(true);
      else if (prev >= 8 && y < 8) setHeaderFolded(false);
    }
  };
  const onListContentSizeChange = (_w: number, h: number) => {
    const vh = listHeight.current;
    if (vh <= 0) return;
    if (h - vh - listOffset.current < 0.8 * vh) onEndReachedRef.current();
  };
  useEffect(() => {
    if (!isCardLevel) return;
    if (prefetchedKey.current === viewKey) return;
    prefetchedKey.current = viewKey;
    const uris = filteredCards
      .slice(0, PREFETCH_COUNT)
      .map((c) => cardThumbUrl(c.id, 245))
      .filter(Boolean);
    if (uris.length > 0) Image.prefetch(uris, 'memory-disk').catch(() => {});
  }, [isCardLevel, viewKey, filteredCards]);

  // Navigation handlers clear facet selection so a stale filter can't hide the next
  // level's cards (avoids a set-state-in-effect on every level change).
  const clearSimilar = () => {
    setSimilarTo(null);
    setSimilarCards([]);
    setSimilarSteps([]);
  };
  // The current search as a saveable snapshot: query text, facet chips, sort control, AND where
  // you were standing. The drill-down is what makes a facets-only save replayable at all — the
  // facet bar exists only at a card level, so restoring filters without the set they belonged to
  // set state nothing could show or clear (and re-filtered whatever other set you were in).
  const savedLabel = (): string => {
    const q = cardQuery.trim();
    if (q) return q;
    // Named by WHERE it was saved plus a taste of the filters, because every facets-only save
    // used to be labelled the same constant "Filters" and several were indistinguishable chips.
    // (currentSet/currentSeries are derived further down; resolve it here rather than reorder.)
    const where = (tax && setId ? tax.getSet(setId)?.name : undefined)
      ?? (tax && seriesId ? tax.getSeries(seriesId)?.name : undefined);
    const filters = Object.values(selection)
      .flat()
      .slice(0, 2)
      .join(' · ');
    return [where, filters].filter(Boolean).join(' · ') || 'Filters';
  };
  const currentSearch = (): SavedSearch => ({
    label: savedLabel(),
    query: cardQuery,
    selection,
    sortSel,
    seriesId,
    setId,
    // A secondary game's toolbar, only where it exists and only off its defaults, so a Pokémon
    // save (and an untouched toolbar) is exactly the entry it always was.
    ...(themeTools && themeFrameEff !== 'all' ? { themeFrame: themeFrameEff } : {}),
    ...(themeTools && themeTypesEff.length > 0 ? { themeTypes: themeTypesEff } : {}),
    ...(themeTools && themeGroupSel != null ? { themeGroup: themeGroupSel } : {}),
  });
  // Something worth saving: a query, filters, a sort — or simply a set/series you want to keep to
  // hand, which is the thing a collector most wants to favourite and previously had no star for.
  const canSaveSearch =
    cardQuery.trim().length > 0 ||
    Object.values(selection).some((v) => v.length > 0) ||
    !!sortSel ||
    !!setId ||
    !!seriesId;
  const searchSaved = canSaveSearch && isSearchSaved(currentSearch());
  const applySaved = (s: SavedSearch) => {
    clearSimilar();
    // Both, so the results are the saved ones on the very next render. Setting only the raw query
    // left the saved FACETS applied to the previous query's results for a debounce tick, which
    // read as "my saved search returns nothing". Same reason viewIllustrator/jumpToSet do it.
    setCardQuery(s.query);
    setCardQueryDebounced(s.query);
    // Restore the drill-down directly rather than through openSeries/openSet, which clear filters.
    setSeriesId(s.seriesId ?? null);
    setSetId(s.setId ?? null);
    setSelection(s.selection);
    setSortSel(s.sortSel);
    // The toolbar it was saved with (absent = the defaults). A browser with no toolbar has none.
    if (themeServer || pokeTools) {
      setThemeFrame(s.themeFrame ?? 'all');
      setThemeTypes(s.themeTypes ?? []);
      setThemeGroupSel(s.themeGroup ?? null);
    }
  };
  // The theme toolbar. A frame change hands grouping back to its default (Windowed groups).
  const pickThemeFrame = (f: ThemeFrame) => {
    if (f === themeFrameEff) return;
    setThemeFrame(f);
    setThemeGroupSel(null);
  };
  const toggleThemeType = (key: string) =>
    setThemeTypes(themeTypesEff.includes(key) ? themeTypesEff.filter((k) => k !== key) : [...themeTypesEff, key]);
  // The footer meter reads whichever search is on screen: a secondary game's theme search, or the
  // cold `search_cards` path (Pokémon), whose numbers are exactly what they always were.
  const meter = themeServerActive
    ? { clamped: themeClamped, total: themeTotal, shown: themeHits.length, degraded: themeDegraded }
    : { clamped: serverClamped, total: serverTotal, shown: serverCards.length, degraded: serverDegraded };
  // "· refined +2 −1" summary for the similar-mode header (counts of more/less steps).
  const moreCount = similarSteps.filter((st) => st.kind === 'more').length;
  const lessCount = similarSteps.filter((st) => st.kind === 'less').length;
  const refineNote =
    moreCount || lessCount
      ? ` · refined${moreCount ? ` +${moreCount}` : ''}${lessCount ? ` −${lessCount}` : ''}`
      : '';
  const openSeries = (id: string) => {
    clearFilters();
    clearSimilar();
    setSeriesId(id);
    setSetId(null);
  };
  const openSet = (id: string) => {
    clearFilters();
    clearSimilar();
    setSetId(id);
  };
  const goSeriesRoot = () => {
    clearFilters();
    clearSimilar();
    setSeriesId(null);
    setSetId(null);
  };
  const goSets = () => {
    clearFilters();
    clearSimilar();
    setSetId(null);
  };
  const onChangeQuery = (text: string) => {
    // Only reset facets when entering/leaving search (empty ↔ non-empty), not on every
    // keystroke — so you can type a query, apply facet chips, then refine the text.
    if (cardQuery.trim().length === 0 !== (text.trim().length === 0)) clearFilters();
    if (text.trim().length > 0) clearSimilar(); // typing a query leaves similar mode
    setCardQuery(text);
  };

  /** Run (or re-run) the similarity session: fetch, resolve, publish — guarded by a monotonic
   *  token so a slow/stale response can't clobber a newer search, and ALWAYS settling
   *  `similarBusy` so the UI can tell "searching" from "found nothing / failed" (and offer
   *  Retry instead of an eternal spinner). One seed step is the plain find-similar case —
   *  the weighted RPC with a single weight-1.0 group ranks identically. */
  const runSimilar = (steps: SimilarStep[]) => {
    const token = ++similarReq.current;
    setSimilarBusy(true);
    // `langArg` goes to the RPC so the language bound cuts the corpus BEFORE the top-24. Filtering
    // the returned 24 instead used to leave ~13 on screen for an EN-only browser.
    findSimilarWeighted(steps, 24, { languages: langArg })
      .then((hits) => resolveIds(hits.map((h) => h.id)))
      .catch(() => [] as CatalogCard[])
      .then((cards) => {
        if (similarReq.current !== token) return; // superseded by a newer search
        setSimilarCards(cards);
        setSimilarBusy(false);
      });
  };

  /**
   * ONE CHOKE POINT for the one-shot similarity search, so every way in is gated the same way:
   * the card sheet, "find similar to all", the `similar` / `similarMany` commands off the bus,
   * and the `initialSimilar` mount prop. Reports to the host and refuses; the host draws the
   * upsell, since the kit knows nothing about tiers.
   */
  const similarLocked = (): boolean => {
    if (!isLocked(lockedFeatures, 'findSimilar')) return false;
    // `true` from the host: a sample was spent on this tap, so this one search runs.
    return onLockedFeature?.('findSimilar') !== true;
  };

  /** "Find similar" — embedding search on the data server, results shown in the grid. */
  const openSimilar = (card: CatalogCard) => {
    if (similarLocked()) return;
    setCardQuery('');
    setCardQueryDebounced('');
    clearFilters();
    setSimilarTo({ ids: [card.id], name: card.name });
    setSimilarCards([]);
    const steps: SimilarStep[] = [{ kind: 'seed', ids: [card.id] }];
    setSimilarSteps(steps);
    runSimilar(steps);
  };

  /** "Find similar to all" — embedding search on the AVERAGE of the selected cards' vectors.
   *  Results replace the grid, like openSimilar. */
  const openSimilarMany = (ids: string[]) => {
    if (similarLocked()) return;
    setCardQuery('');
    setCardQueryDebounced('');
    clearFilters();
    setSimilarTo({ ids: [...ids], name: `${ids.length} cards` });
    setSimilarCards([]);
    const steps: SimilarStep[] = [{ kind: 'seed', ids: [...ids] }];
    setSimilarSteps(steps);
    runSimilar(steps);
  };

  /** Display an EXACT pre-ranked id list as a result set (e.g. a color search) — resolved to cards
   *  (warm/cold) and shown in the grid with facets / multi-select / actions / sort, but no embedding
   *  refine (`injected`). The order of `ids` is the ranking; keep it (relevance sort = input order). */
  const openCards = (ids: string[], label: string) => {
    setCardQuery('');
    setCardQueryDebounced('');
    clearFilters();
    setSimilarSteps([]);
    setSimilarTo({ ids: [], name: label, injected: true });
    setSimilarCards([]);
    const token = ++similarReq.current;
    setSimilarBusy(true);
    resolveIds(ids).then((cards) => {
      if (similarReq.current !== token) return;
      setSimilarCards(cards);
      setSimilarBusy(false);
    });
  };

  /** "More / less like this" — extend the ONGOING similarity session and re-rank against the
   *  weighted (Rocchio) history: seed 1.0, each more-group +0.8, each less-group −0.5, split
   *  across group members (see similar.ts refineWeights). Seed chips stay; the grid re-ranks. */
  const refineSimilar = (kind: 'more' | 'less', ids: string[]) => {
    // Single choke point for every refine entry (card sheet + multi-select), so the lock cannot
    // be reached from one of them. The one-shot Find Similar it refines has its own lock
    // (similarLocked) — a host may sell the two apart.
    if (isLocked(lockedFeatures, 'similarRefine')) {
      onLockedFeature?.('similarRefine');
      return;
    }
    const steps: SimilarStep[] = [...similarSteps, { kind, ids }];
    setSimilarSteps(steps);
    setSimilarCards([]);
    runSimilar(steps);
  };

  // Changing the language while EMBEDDING similarity results are on screen re-runs the search
  // rather than filtering what's already there — that's the whole point of a pre-filter, and it
  // refills the grid to a full 24 in the newly chosen language(s). Injected result sets (a colour
  // search) aren't a session we can re-rank, so they're left alone; the app re-runs those.
  const langAtSimilar = useRef(langArg?.join(',') ?? '');
  useEffect(() => {
    const key = langArg?.join(',') ?? '';
    if (langAtSimilar.current === key) return;
    langAtSimilar.current = key;
    if (similarSteps.length > 0) {
      setSimilarCards([]);
      runSimilar(similarSteps);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [langArg]);

  // Multi-select is only meaningful when at least one batch action can run.
  const canMultiSelect = Boolean(onPickCards) || similarAvailable();
  // Read live at press time (modifierHeld is a ref → no re-render on key state change).
  const isSelecting = () =>
    canMultiSelect && (multiSelectMode || (Platform.OS === 'web' && modifierHeld.current));

  /** Jump the drill-down to a card's set (clearing search/similar/filters first). */
  const jumpToSet = (card: CatalogCard) => {
    setCardQuery('');
    setCardQueryDebounced('');
    clearSimilar();
    clearFilters();
    setSeriesId(card.seriesId || null);
    setSetId(card.setId ?? null);
  };

  // Let another surface on the screen (e.g. the RecentProducts feed) drive this browser:
  // "find similar to X" / "view X's set" run the same handlers as the in-sheet builtins.
  useEffect(() => {
    return subscribeBrowseCommand((cmd) => {
      if (cmd.type === 'similarMany') {
        openSimilarMany(cmd.cardIds);
        return;
      }
      if (cmd.type === 'showCards') {
        openCards(cmd.ids, cmd.label);
        return;
      }
      if (cmd.type === 'search') {
        // Run a text query fresh: leave any similar / drill-down / facet state so the grammar in
        // the query is the whole search (sort:, have:, facets all parse from the text).
        clearSimilar();
        clearFilters();
        setSeriesId(null);
        setSetId(null);
        setCardQuery(cmd.query);
        setCardQueryDebounced(cmd.query);
        return;
      }
      if (cmd.type === 'viewSetById') {
        // Catalog-free set jump (cold mode fetches the set's cards server-side).
        setCardQuery('');
        setCardQueryDebounced('');
        clearSimilar();
        clearFilters();
        setSeriesId(cmd.seriesId ?? null);
        setSetId(cmd.setId);
        return;
      }
      // Resolve the target card (catalog when warm, server fetch when cold) and run —
      // so the commands work for guests too.
      resolveIds([cmd.cardId]).then(([card]) => {
        if (!card) return;
        if (cmd.type === 'similar') openSimilar(card);
        else jumpToSet(card);
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalog]);

  // One-shot "find similar to all" seed from a host (the binder picker): run the multi-card
  // search on mount, bypassing the broadcast command bus so a second mounted browser can't
  // steal it. Ref-guarded → applied once per distinct seed array (a fresh open passes a new ref).
  const appliedSimilarRef = useRef<string[] | null>(null);
  useEffect(() => {
    if (!initialSimilar || initialSimilar.length === 0) return;
    if (appliedSimilarRef.current === initialSimilar) return;
    appliedSimilarRef.current = initialSimilar;
    openSimilarMany(initialSimilar);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSimilar]);

  /** Show every card by this card's illustrator — a search on the `artist:` field
   *  (quoted, since illustrator names have spaces). Sets both the raw and debounced
   *  query so results appear immediately, like jumpToSet/openSimilar. */
  const viewIllustrator = (card: CatalogCard) => {
    const q = `artist:"${card.illustrator}"`;
    clearSimilar();
    clearFilters();
    setCardQuery(q);
    setCardQueryDebounced(q);
  };

  // Collection chip: cycle All → Owned → Missing → All by rewriting just the `have:` token, keeping
  // the rest of the query so ownership composes with search + facets ("return the ids like a query
  // so we can still filter down"). Doesn't clear filters, unlike viewIllustrator.
  //
  // OWNED FIRST, deliberately: "show me mine" is the common intent and the one a collector reaches
  // for, so it costs one tap; hunting for gaps is the second tap.
  const cycleOwnedFilter = () => {
    const cur = parseQuery(cardQuery).owned; // null | false | true
    const next = cur === null ? true : cur === true ? false : null;
    const cleaned = cardQuery.replace(/(?:have|owned|own|collection):[^\s"]+/gi, '').replace(/\s+/g, ' ').trim();
    const q2 = next === null ? cleaned : `${cleaned} have:${next ? 'yes' : 'no'}`.trim();
    setCardQuery(q2);
    setCardQueryDebounced(q2);
    // On a series shelf, Owned / Missing means this series' cards.
    if (!setId && !similarTo && seriesId) setSelection((prev) => scopeToShelf(prev, q2));
  };

  /*
    A card filter picked inside a series scopes the cards to that series: the Series facet takes the
    series, so the scope shows as a chip (and can be dropped to widen to the whole game). When the
    last card filter goes, so does that scope, and the shelf comes back with no phantom filter.
  */
  const scopeToShelf = (next: FacetSelection, query = cardQuery): FacetSelection => {
    if (setId || similarTo || !seriesId) return next;
    const cardFilter = Object.entries(next).some(([k, v]) => !SHELF_KEYS.has(k) && v.length > 0);
    if (cardFilter || query.trim()) return next.series?.length ? next : { ...next, series: [seriesId] };
    if (next.series?.length === 1 && next.series[0] === seriesId) {
      const rest = { ...next };
      delete rest.series;
      return rest;
    }
    return next;
  };
  const toggleFacetValue = (key: string, value: string) =>
    setSelection((prev) => {
      const current = prev[key] ?? [];
      const next: FacetSelection = {
        ...prev,
        [key]: current.includes(value) ? current.filter((v) => v !== value) : [...current, value],
      };
      return scopeToShelf(next);
    });

  // Sort chips: tap a field to sort by it; tap the active field again (or the ↑/↓ button) to
  // flip its direction. Relevance has no direction.
  const pickSort = (field: QuerySort) => {
    // A locked field never sets the sort — it hands off to the host's upsell instead.
    if (field === 'value' && isLocked(lockedFeatures, 'sortByValue')) {
      onLockedFeature?.('sortByValue');
      return;
    }
    if (field === effSort.field && field !== 'relevance') {
      setSortSel({ field, dir: effSort.dir === 'asc' ? 'desc' : 'asc' });
    } else {
      setSortSel({ field, dir: field === 'relevance' ? 'desc' : SORT_DEFAULT_DIR[field] });
    }
  };
  const toggleSortDir = () =>
    setSortSel({ field: effSort.field, dir: effSort.dir === 'asc' ? 'desc' : 'asc' });

  const currentSeries = tax && seriesId ? tax.getSeries(seriesId) : undefined;
  const currentSet = tax && setId ? tax.getSet(setId) : undefined;
  // The card already in the pocket that opened this picker (if any) — offered as
  // a one-tap "find similar to what's here" jump. Cold mode resolves it server-side
  // (the coldCards effect above), so guests get the shortcut too.
  const occupant = selectedCardId ? findCard(selectedCardId) : undefined;
  const openCard = onOpenCard ?? onPickCard ?? (() => {});

  /** The package-intrinsic actions for a card, bound to this browser's state. */
  const builtinsFor = (card: CatalogCard): BrowserBuiltins => ({
    findSimilar: similarAvailable()
      ? {
          key: 'find-similar',
          label: '≈ Find similar',
          onPress: (c) => {
            setActionCard(null);
            openSimilar(c);
          },
        }
      : undefined,
    // Refinements exist only while EMBEDDING similarity results are on screen — they extend the
    // session. Injected result sets (color search) aren't an embedding session, so skip them.
    moreLikeThis:
      similarAvailable() && similarTo && !similarTo.injected
        ? {
            key: 'more-like-this',
            label: '⊕ More like this',
            onPress: (c) => {
              setActionCard(null);
              refineSimilar('more', [c.id]);
            },
          }
        : undefined,
    lessLikeThis:
      similarAvailable() && similarTo && !similarTo.injected
        ? {
            key: 'less-like-this',
            label: '⊖ Less like this',
            onPress: (c) => {
              setActionCard(null);
              refineSimilar('less', [c.id]);
            },
          }
        : undefined,
    viewSet: card.setId
      ? {
          key: 'view-set',
          label: 'View set',
          onPress: (c) => {
            setActionCard(null);
            jumpToSet(c);
          },
        }
      : undefined,
    viewIllustrator: card.illustrator
      ? {
          key: 'view-illustrator',
          label: (c) => `View ${c.illustrator}`,
          onPress: (c) => {
            setActionCard(null);
            viewIllustrator(c);
          },
        }
      : undefined,
  });

  /** Resolve the sheet's actions for the tapped card: app-supplied, or the michi default. */
  const actionsFor = (card: CatalogCard): CardAction[] => {
    const builtins = builtinsFor(card);
    if (cardActions) return resolveActions(cardActions(card, builtins), card);
    // Back-compat default: poke-michi's place/replace primary + the built-ins.
    const placeDefault: CardAction[] = onPickCard
      ? [
          {
            key: 'place',
            kind: 'primary',
            label: (c) =>
              occupant && occupant.id !== c.id ? `Replace “${occupant.name}”` : 'Place in pocket',
            onPress: (c) => {
              setActionCard(null);
              onPickCard(c.id, c);
            },
          },
        ]
      : [];
    const list = [
      ...placeDefault,
      builtins.moreLikeThis,
      builtins.lessLikeThis,
      builtins.findSimilar,
      builtins.viewSet,
      builtins.viewIllustrator,
      ...(moreCardActions ? moreCardActions(card, builtins) : []),
    ].filter((a): a is CardAction => Boolean(a));
    return resolveActions(list, card);
  };

  const crumbs: Crumb[] = [{ label: 'Series', onPress: seriesId ? goSeriesRoot : undefined }];
  if (currentSeries) {
    crumbs.push({ label: currentSeries.name, onPress: setId ? goSets : undefined });
  }
  if (currentSet) crumbs.push({ label: currentSet.name });

  const keyFor = (item: BrowseItem) =>
    item.kind === 'series'
      ? `ser-${item.series.id}`
      : item.kind === 'set'
        ? `set-${item.set.id}`
        : item.kind === 'vunion'
          ? `vu-${item.group.pieces.join('-')}`
          : `card-${item.card.id}`;

  const renderItem = ({ item, index }: { item: BrowseItem; index: number }, width?: number) => {
    const tileW = width ?? gridTileW;
    if (item.kind === 'series') {
      const s = item.series;
      const meta = [seriesDateRange(s), count(s.cardCount, 'card'), count(s.setIds.length, 'set')]
        .filter(Boolean)
        .join(' · ');
      return (
        <TaxonomyTile
          styles={styles}
          title={s.name}
          meta={meta}
          coverUri={s.coverUri}
          width={taxTileW}
          onPress={() => openSeries(s.id)}
          completion={showCompletion ? { owned: ownedCounts.bySeries.get(s.id) ?? 0, total: s.cardCount } : undefined}
        />
      );
    }
    if (item.kind === 'set') {
      const s = item.set;
      const meta = [s.code, count(s.cardCount, 'card'), formatSetDate(s.releaseDate)]
        .filter(Boolean)
        .join(' · ');
      return (
        <TaxonomyTile
          styles={styles}
          title={s.name}
          meta={meta}
          coverUri={s.coverUri}
          width={taxTileW}
          onPress={() => openSet(s.id)}
          completion={showCompletion ? { owned: ownedCounts.bySet.get(s.id) ?? 0, total: s.cardCount } : undefined}
          tag={releaseTag(s.releaseDate)}
        />
      );
    }
    if (item.kind === 'vunion') {
      const g = item.group;
      return <VUnionTile styles={styles} group={g} width={tileW} onPress={() => onPickVUnion?.(g.pieces)} />;
    }
    const c = item.card;
    const value = priceOf(c.id);
    /**
     * ONE price per tile, and never at the cost of the name.
     *
     * Two duplicates lived here. Sorting by value REPLACED the name with the price while the value
     * line printed the same number again — two identical prices and no way to tell one card from
     * another, which is worst exactly when a value-sorted grid is full of alternate arts of the
     * same Pokémon. And in every other sort the price rendered as a corner tag AND under the name.
     *
     * The rule now: the name always owns the name line; the price appears once, in the value line
     * when there is one, otherwise as the corner tag. Sorting by value still surfaces the price
     * even where pricing is otherwise not shown, since it's the key being sorted on.
     */
    const showValue = value > 0 && (!!analytics || effParsed.sort === 'value');
    return (
      <CardTile
        styles={styles}
        comingSoon={theme.comingSoonImage}
        card={c}
        width={tileW}
        // Big tiles pull the 640px thumb so they don't upscale a 245px webp.
        tier={cardTierFor(tileW)}
        selected={c.id === selectedCardId}
        focused={index === focusIdx}
        // In select mode (toggle, or web Ctrl/Shift) a tap toggles selection; else it opens
        // the single-card sheet.
        onPress={() => {
          if (isSelecting()) {
            toggleSelected(c.id);
            return;
          }
          // The host may have claimed this tap (see onCardTap) — e.g. a colour pick, where the
          // card sheet opening over the grid is exactly what must not happen.
          if (onCardTap?.(c)) return;
          setActionCard(c);
        }}
        multiSelected={selectedIds.includes(c.id)}
        // The name always owns this line — it is the only thing distinguishing one tile's art
        // from the next, and it must not be spent on a number shown elsewhere.
        label={c.name}
        // The price, under the name.
        value={showValue ? value : undefined}
        // ...or as a corner tag, when it is not already under the name. Never both.
        priceTag={showValue ? undefined : value}
        // app-injected inline quick action (＋add / quick-place), if any
        quickAction={quickAction?.(c)}
        quickPixel={theme.quickScreen ? (theme.quickText ?? theme.accentText) : undefined}
        // collection-aware: a green check when the user owns this card
        owned={ownedIds?.has(c.id)}
        // a grouped theme result: the first tile of each type group names it
        groupStart={item.groupStart}
      />
    );
  };

  // Analytics is offered at the set level (over the set's cards) and the series level
  // (over every card in the series). `analyticsScope` is the target of the current toggle,
  // or null when analytics isn't applicable here.
  const analyticsScope: 'set' | 'series' | null =
    !analytics ? null : level === 'cards' && setId ? 'set' : level === 'sets' && seriesId ? 'series' : null;
  // Analytics replaces the card/set grid when the toggle is on.
  const analyticsView = analyticsScope != null && analyticsTab === 'analytics';
  // Series/set levels get Collection + Size without waiting for a drill-down or a search.
  const taxBarOn = !isCardLevel && !analyticsView && level !== 'coldidle';
  /*
    THE FOLD (owner, 2026-10-29, from a phone screenshot in which the first card sat below
    the fold under game, Color, Theme, the search box, the art row, Group, the count, the
    filter row, Select multiple and Sort). On a compact bar, once a search has results, every
    row between the search box and the cards folds into the count line: what is active is
    named there in words, a Tools link reopens the rows, and Hide tools folds them again. The
    search box itself never folds, so a new search is always one tap away. Wide screens are
    untouched: they have the room, and the chips are the fastest way to use it.
  */
  // visibleData, not filteredCards: a cold catalogue's server results and the theme meter's hits
  // never pass through filteredCards, and a phone on its first visit is exactly the cold case.
  // Any card list, not only a search: a set opened from the series drill-down stacked the same
  // rows over its first card (owner's phone screenshots, 2026-10-29).
  /*
    THE SHEET (owner, 2026-11-03, superseding the fold): on a compact bar, Sort & filter opens a
    sheet over the top of the screen (header, search box, group row) and the grid under it stays in
    sight, refiltering as each pick lands. Nothing above the grid folds or unfolds any more, so the
    group row sits in one place, warm or cold, results or none. `folded` now only means "the sheet
    is shut while cards are on screen", which names the active sort and filters on the count line.
  */
  const sheetMode = (compactBar || !!layout?.filtersSheet) && !analyticsView;
  // Where the art-type row sits once Filters is a sheet: in it (the phone's way), or still on top.
  const artTypeOnTop = sheetMode && layout?.artTypeInFilters === false;
  const sheetOpen = sheetMode && toolsOpen;
  useEffect(() => {
    if (!sheetOpen || Platform.OS !== 'web') return;
    browserRef.current?.measureInWindow((x, _y, w) => {
      if (w > 0) setBrowserBox({ x, w });
    });
  }, [sheetOpen]);
  const foldable = sheetMode && isCardLevel && visibleData.length > 0;
  const folded = foldable && !toolsOpen;
  const foldSummary = folded
    ? [
        themeFrameEff === 'full' ? 'Full art' : themeFrameEff === 'window' ? 'Windowed' : '',
        themeTypesEff.length ? `${themeTypesEff.length} type${themeTypesEff.length === 1 ? '' : 's'}` : '',
        activeFilterCount ? `${activeFilterCount} filter${activeFilterCount === 1 ? '' : 's'}` : '',
        effSort.field !== 'relevance' ? `${SORT_OPTIONS.find((o) => o.field === effSort.field)?.label ?? ''} ${effSort.dir === 'asc' ? '↑' : '↓'}` : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : '';

  // getItemLayout: for the grid, every `cols` items share a row of `rowHeight`; for the
  // single-column text levels each item is one row. Lets the list skip hundreds/thousands
  // of offscreen rows without measuring them.
  const getItemLayout = (_data: ArrayLike<BrowseItem> | null | undefined, index: number) => {
    const row = Math.floor(index / cols);
    return { length: rowHeight, offset: rowHeight * row, index };
  };

  // SELECT, ON THE RESULTS LINE (owner, 2026-10-30). It lived in the facet strip, which a phone
  // folds behind "Sort & filter", so the one batch tool was hidden exactly where placing cards one
  // tap at a time hurts most. The results line has room at its end on every width, so it rides
  // there as the only filled button in the chrome: the text links (Sort & filter, Clear) and the
  // outline chips (S/M/L) are settings; this one starts something.
  const selecting = multiSelectMode || selectedIds.length > 0;
  // "Add all": on its own row under the context line, or (addAllInRow) in that line in place of
  // the count, when the line is a results count (a search or similar cards). A set's breadcrumb
  // keeps its own line, so there it stays on its own row.
  const addAllShown = addAllOn && !analyticsView && !selecting && !headerAway;
  const addAllRowHost = (searching && !(compactHeader && headerFolded)) || (!!similarTo && similarCards.length > 0);
  const addAllButton = (inRow: boolean) => inRow && secondaryRow ? (
    <SecondaryButton theme={theme} onPress={() => void runAddAll()} disabled={addAllBusy} accessibilityLabel={addAllWords} testID="browse-add-all" shrink>
      <SecondaryButtonText theme={theme}>{addAllBusy ? `Gathering ${count(addAllN)} cards…` : addAllWords}</SecondaryButtonText>
    </SecondaryButton>
  ) : (
    <Pressable
      onPress={() => void runAddAll()}
      disabled={addAllBusy}
      style={[inRow ? styles.addAllInRow : styles.addAll, addAllBusy && { opacity: 0.6 }]}
      role="button"
      accessibilityLabel={addAllWords}
      testID="browse-add-all">
      <Text style={[styles.addAllText, inRow && styles.addAllTextInRow]} numberOfLines={inRow ? 2 : 1}>
        {addAllBusy ? `Gathering ${count(addAllN)} cards…` : addAllWords}
      </Text>
    </Pressable>
  );
  /** Clear / Cancel / Retry in a results row: a text link, or (secondaryRow) the secondary button. */
  const rowLink = (label: string, onPress: () => void) =>
    secondaryRow ? (
      <SecondaryButton theme={theme} onPress={onPress} accessibilityLabel={label}>
        <SecondaryButtonText theme={theme}>{label}</SecondaryButtonText>
      </SecondaryButton>
    ) : (
      <Pressable onPress={onPress} hitSlop={8} role="button">
        <Text style={styles.clear}>{label}</Text>
      </Pressable>
    );
  const selectControl =
    canMultiSelect && isCardLevel && !analyticsView ? (
      selecting ? (
        <>
          {/* One style for every multi-select control (MIC-039, see SelectButton.tsx). Under 2
              picks the pill is solid but inert (the hint says why), never dimmed. */}
          <MultiSelectButton
            theme={theme}
            variant={secondaryRow ? 'row' : 'pill'}
            on
            count={selectedIds.length}
            onLabel={selectedIds.length < 2 ? undefined : `Continue with ${count(selectedIds.length)}`}
            onPress={selectedIds.length < 2 ? undefined : () => setMultiOpen(true)}
          />
          {rowLink('Cancel', () => {
            setMultiSelectMode(false);
            clearSelection();
          })}
        </>
      ) : (
        <MultiSelectButton
          theme={theme}
          variant={secondaryRow ? 'row' : 'pill'}
          on={false}
          onPress={() => setMultiSelectMode(true)}
          accessibilityLabel="Select multiple cards"
        />
      )
    ) : null;

  // Sets | Analytics (or Cards | Analytics): rides the end of the breadcrumb line, unless Select
  // is on that line too and the screen is a phone's.
  const tabsOwnLine = compactBar && !!selectControl;
  const analyticsTabs = analyticsScope ? (
    <View style={styles.tabRow}>
      {(['cards', 'analytics'] as const).map((t) => {
        const on = t === analyticsTab;
        const label = t === 'analytics' ? 'Analytics' : analyticsScope === 'series' ? 'Sets' : 'Cards';
        // Locked analytics: accent-ring the tab so the gated perk draws the eye.
        const spotlight = t === 'analytics' && !!analyticsLocked && !on;
        return (
          <Pressable
            key={t}
            onPress={() => setAnalyticsTab(t)}
            role="tab"
            aria-selected={on}
            style={[styles.tab, on && styles.tabOn, spotlight && styles.tabSpotlight]}>
            <Text style={[styles.tabText, on && styles.tabTextOn, spotlight && styles.tabTextSpotlight]}>{label}</Text>
          </Pressable>
        );
      })}
    </View>
  ) : null;

  /*
    SORT & FILTER, ON THE GROUP ROW AT EVERY LEVEL (owner, 2026-11-03: "include the Sort & Filter
    text here, before search even starts"). On a phone with cards on screen it unfolds the filter
    and sort rows; on a wide screen, where those rows always show, it opens the filter panel.
    On the series and set shelves it unfolds one row: the Collection filter, and the sort the next
    cards arrive in. Collection lives under Sort & filter everywhere (owner, 2026-11-03), never loose.
  */
  // What the results line says the grid is: the parsed query, or, for a filter-only grid opened
  // from a shelf, the picked values ("Scarlet & Violet · Special Illustration Rare").
  const queryEcho =
    describeQuery(effParsed, viewCards) ||
    Object.entries(selection)
      .filter(([k, v]) => k !== 'language' && v.length > 0)
      .map(([, v]) => v.join(' / '))
      .join(' · ');

  // ONE WIDTH, ALWAYS: the count lives on Filters inside; here a filter in force only fills the
  // button, so it never grows and wraps off the group row (owner's screenshot, 2026-11-03).
  const sortFilterOpen = sheetMode || !isCardLevel ? toolsOpen : filtersOpen;
  const sortFilterLit = sortFilterOpen || activeFilterCount > 0 || parsed.owned != null;
  const sortFilterControl = analyticsView ? null : (
    <Pressable
      onPress={() => (sheetMode || !isCardLevel ? setToolsOpen((v) => !v) : setFiltersOpen((v) => !v))}
      role="button"
      aria-expanded={sortFilterOpen}
      accessibilityLabel={`Sort and filter${activeFilterCount > 0 ? `, ${activeFilterCount} filters on` : ''}`}
      style={[styles.facetToggle, styles.sortFilterBtn, compactHeader && compactSearch && !theme.controlHeight && styles.facetToggleTight, sortFilterLit && styles.facetToggleOn]}>
      <Text style={[styles.facetToggleText, sortFilterLit && styles.facetToggleTextOn]} numberOfLines={1}>
        {compactHeader ? 'Filters' : 'Sort & filter'}
        <Text style={compactHeader && compactSearch && !theme.controlHeight ? styles.caretTight : undefined}> ▾</Text>
      </Text>
    </Pressable>
  );
  // THE COMPACT HEADER, ONE ROW IN ONE ORDER (michi, 2026-11-11: "TCG SELECTOR | COLOR SEARCH |
  // THEME SEARCH | FILTERS | VIEW", on one line "when there's room"). It wraps where the width runs
  // out, the same at every width: the editor's dock and /browse read the same.
  // A TIGHT ROW IN A NARROW BROWSER (MIC-039 p36, owner: "tighten"). In the editor's picker sheet
  // at 390px, View dropped alone onto a second line. Under COMPACT_SEARCH_W the row's gap, the
  // buttons' side padding and their type step down a notch, and every button is 36px tall (Filters
  // and View were 28), so they take less width without a smaller tap target. A host touch height
  // (theme.controlHeight, michi's /browse page) keeps its own sizing.
  const tightHeader = compactSearch && !theme.controlHeight;
  const colorBtn = onColorSearch ? (
    <Pressable onPress={onColorSearch} style={[styles.triColorBtn, tightHeader && styles.triColorBtnTight]} accessibilityLabel={colorSearchLabel}>
      <Text style={[styles.triColorBtnText, tightHeader && styles.triColorBtnTextTight]}>{colorSearchLabel}</Text>
    </Pressable>
  ) : null;
  const themeBtn = onThemeSearch ? (
    <Pressable onPress={onThemeSearch} disabled={themeSearchBusy} aria-busy={themeSearchBusy} style={[styles.triColorBtn, tightHeader && styles.triColorBtnTight, themeSearchBusy && styles.busyBtn]} accessibilityLabel={themeSearchLabel} testID="header-theme">
      <Text style={[styles.triColorBtnText, tightHeader && styles.triColorBtnTextTight]}>{themeSearchLabel}</Text>
    </Pressable>
  ) : null;
  const compactRows = headerFolded ? null : (
    <>
      <View style={[styles.triColorRow, styles.wideHeaderRow, tightHeader && styles.headerRowTight]} testID="header-row">
        {featureRowLead}
        {colorBtn}
        {themeBtn}
        {sortFilterControl}
        <Pressable
          onPress={() => setViewOpen((v) => !v)}
          role="button"
          aria-expanded={viewOpen}
          accessibilityLabel="View: card size and printing language"
          testID="header-view"
          style={[styles.facetToggle, styles.sortFilterBtn, tightHeader && styles.facetToggleTight, viewOpen && styles.facetToggleOn]}>
          <Text style={[styles.facetToggleText, viewOpen && styles.facetToggleTextOn]} numberOfLines={1}>
            View<Text style={tightHeader ? styles.caretTight : undefined}> ▾</Text>
          </Text>
        </Pressable>
      </View>
      {viewOpen ? (
        <View style={styles.groupRow}>
          {languageToggleVisible ? <LanguageToggle theme={themeProp} /> : null}
          <SizeChips theme={theme} size={cardSize} onPickSize={pickCardSize} />
        </View>
      ) : null}
    </>
  );

  // The filter rows, built once and placed either inline (a wide screen) or in the sheet (a
  // compact one). `pinned` keeps the Filters panel open: in the sheet it is the whole point.
  // Sort, which a wide screen puts at the end of the filter strip and the phone's sheet puts at
  // its foot beside Done: sort is what people settle last, just before they close it.
  const shelfSort = (fill = false) => (
              <PickerMenu
                styles={styles}
                label="Sort"
                title="Sort cards by"
                summary={SORT_OPTIONS.find((o) => o.field === effSort.field)?.label ?? 'Relevance'}
                items={SORT_OPTIONS.map((o) => ({
                  key: o.field,
                  label: o.label,
                  locked: o.field === 'value' && isLocked(lockedFeatures, 'sortByValue'),
                }))}
                selected={[effSort.field]}
                onToggle={(key) => pickSort(key as QuerySort)}
                closeOnPick
                fill={fill}
              />
  );
  const cardSort = (fill = false) => (
              <SortControls
                styles={styles}
                compact={compactBar || !!layout?.sortDropdown}
                field={effSort.field}
                dir={effSort.dir}
                onPick={pickSort}
                onToggleDir={toggleSortDir}
                lockedSorts={isLocked(lockedFeatures, 'sortByValue') ? SORT_LOCKED_BY_VALUE : undefined}
                fill={fill}
              />
  );
  const shelfBar = (pinned: boolean) => (
          <FacetBar
            styles={styles}
            compact={compactBar}
            options={shelfFacetOptions}
            selection={selection}
            activeCount={activeFilterCount}
            open={pinned || filtersOpen}
            pinned={pinned}
            onToggleOpen={() => setFiltersOpen((v) => !v)}
            onToggleValue={toggleFacetValue}
            onClear={clearFilters}
            onCycleOwned={ownedIds ? cycleOwnedFilter : undefined}
            ownedState={parsed.owned}
            alwaysToggle
            trailing={pinned ? undefined : shelfSort()}
          />
  );
  const cardBar = (pinned: boolean) => (
          <FacetBar
            styles={styles}
            compact={compactBar}
            options={facetOptions}
            selection={selection}
            activeCount={activeFilterCount}
            open={pinned || filtersOpen}
            pinned={pinned}
            onToggleOpen={() => setFiltersOpen((v) => !v)}
            onToggleValue={toggleFacetValue}
            onClear={clearFilters}
            // Color rides the filter bar as a first-class chip: tap opens the picker; it lights
            // up while a color result set (similarTo.injected) is what's on screen.
            onColorSearch={onColorSearch}
            colorActive={!!similarTo?.injected}
            // Collection chip (only when the app supplied owned ids): cycles All / Missing / Owned,
            // injecting the have: token so it composes with the rest of the filters.
            onCycleOwned={ownedIds ? cycleOwnedFilter : undefined}
            ownedState={parsed.owned}
            trailing={pinned ? undefined : cardSort()}
          />
  );
  const themeBar = toolbarActive ? (
          <ThemeFilterBar
            theme={theme}
            frame={themeFrameEff}
            onPickFrame={pickThemeFrame}
            typeGroups={themeGroups}
            typeLabel={themeTypeLabel}
            types={themeTypesEff}
            onToggleType={toggleThemeType}
            onClearTypes={() => setThemeTypes([])}
            group={themeGroupOn}
            onToggleGroup={() => setThemeGroupSel(!themeGroupOn)}
            counts={themeServerActive ? themeCounts : pokeCounts}
            compact={compactBar || !!layout?.typesDropdown}
          />
  ) : null;
  const savedChips = savedList.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chipRow}
            keyboardShouldPersistTaps="handled">
            {savedList.map((s, i) => (
              <Pressable
                key={`${s.label}-${i}`}
                onPress={() => applySaved(s)}
                onLongPress={() => removeSavedSearch(s)}
                style={styles.chip}>
                <Text style={styles.chipText} numberOfLines={1}>
                  ★ {s.label}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
  ) : null;

  // The resolved multi-selection — feeds both the batch modal's thumbs and its add-all payload.
  const selectedCards = multiOpen
    ? selectedIds.map((id) => findCard(id)).filter((c): c is CatalogCard => Boolean(c))
    : [];

  // Refresh the keyboard-nav snapshot every render (the window listener reads it, never rebinds).
  keyNavRef.current = {
    count: analyticsView ? 0 : visibleData.length,
    cols,
    focus: focusIdx,
    modalOpen: !!actionCard || multiOpen,
    enter: (index: number) => {
      const it = visibleData[index];
      if (!it) return;
      if (it.kind === 'card') setActionCard(it.card);
      else if (it.kind === 'series') openSeries(it.series.id);
      else if (it.kind === 'set') openSet(it.set.id);
      else if (it.kind === 'vunion') onPickVUnion?.(it.group.pieces);
    },
    escape: () => {
      if (actionCard) setActionCard(null);
      else if (multiOpen) setMultiOpen(false);
      else setFocusIdx(-1);
    },
  };

  // RESULTS AS BINDER PAGES (resultsAsPages).
  const PER_PAGE = 9;
  const paged = resultsAsPages && isCardLevel && !analyticsView && visibleData.length > 0;
  const pageKeyNow = `${cardQuery}|${JSON.stringify(selection)}`;
  const [pageAt, setPageAt] = useState({ key: pageKeyNow, n: 0 });
  const pageN = pageAt.key === pageKeyNow ? pageAt.n : 0;
  const pageCount = Math.max(1, Math.ceil(visibleData.length / PER_PAGE));
  const turnTo = (n: number) => setPageAt({ key: pageKeyNow, n: Math.max(0, Math.min(pageCount - 1, n)) });
  // The divider tabs: each search word and each picked filter, each one tap to drop.
  const queryTerms: { key: string; label: string; drop: () => void }[] =
    paged || explainEmpty
      ? [
        ...(cardQuery.match(/(?:[^\s"]+:)?"[^"]*"|\S+/g) ?? []).map((tok, i, all) => ({
          key: `q${i}:${tok}`,
          label: tok.replace(/"/g, ''),
          drop: () => onChangeQuery(all.filter((_, j) => j !== i).join(' ')),
        })),
        ...Object.entries(selection)
          .filter(([k, v]) => k !== 'language' && v.length > 0)
          .flatMap(([k, v]) =>
            v.map((val) => ({ key: `f:${k}:${val}`, label: val, drop: () => toggleFacetValue(k, val) })),
          ),
        ]
      : [];
  const pageTabs = paged ? queryTerms : [];
  // The hints an empty search earns (explainEmpty): only the ones that fit this search.
  const emptyHints: string[] = [];
  if (explainEmpty) {
    if (languageToggleVisible && languages.length === 1) emptyHints.push(`Only ${languages[0] === 'ja' ? 'Japanese' : 'English'} cards are searched. View can add the other language.`);
    if (/\b(theme|art|scene):/i.test(cardQuery)) emptyHints.push('Theme words match what the art shows. A broader word finds more.');
    if (queryTerms.length >= 3) emptyHints.push('Every word must match. Drop one to widen the search.');
    if (!emptyHints.length) emptyHints.push('Check the spelling, or search part of a name.');
  }
  const TAB_COLORS = ['#f6d548', '#e6b800', '#cfd6e4', '#cfe0fb', '#f3c4d6', '#c9e8cf'];
  const swipeX = useRef<number | null>(null);
  const [pagedH, setPagedH] = useState(0);
  // THE VIEW PANEL DOES NOT RESCALE THE PAGES (michi, 2026-11-11: "collapsing the VIEW dropdown
  // seems to switch the SCALE ... especially at L"). The pages' layout is picked from the height
  // left to them, and the open panel took ~50px of it, so every open and close re-picked the
  // layout: S / M / L previewed at one scale and landed at another. While the panel is open the
  // height it had before stays the one the layout uses; the pages scroll under it instead.
  const viewOpenRef = useRef(false);
  viewOpenRef.current = viewOpen;
  // EDGE TO EDGE (owner, 2026-11-10: "remove the results text and move the navigation to the left
  // and right sides ... scale up the pages and images to the very top and bottom edge"). On a wide
  // screen the turn arrows are columns at the sides and the count sits beside the tabs, so the
  // pages take every pixel of height left; they come in one or two rows, whichever shows more pages
  // while a card stays at least PAGES_MIN_CARD wide. A phone keeps one page and its arrows below.
  // ONE RULE AT EVERY SIZE (owner, 2026-11-10: "the 3 page one looks good ... something that works
  // well universally"). Cards keep one readable size everywhere (PAGES_CARD, the 3-pages-at-1280
  // look); the window decides HOW MANY pages, in rows and columns, and the cards then grow evenly
  // into whatever room is left. A bigger screen shows more pages, not bigger ones.
  // THE PLAIN GRID'S DENSITY (michi, 2026-11-11: "basically touching and adjacent with very little
  // emphasis on the cost/name ... make images bigger and maybe fit more"): a page is the tiles at
  // the grid's own spacing inside a thin 4px frame, pockets 4px apart, pages 8px apart.
  const PAGE_GAP = 8;
  const PAGE_PAD = 4;
  const POCKET_GAP = 4;
  // S / M / L SET THE CARD SIZE HERE TOO (michi, 2026-11-11: "the S|M|L settings should change the
  // scale of the images shown, and thus how many pages are shown"): the size step picks the card,
  // the window then decides how many pages fit (pagedLayouts picks all three together).
  const PAGES_CARD = PAGED_TARGET[cardSize];
  const sideArrows = containerWidth >= 700;
  const ARROW_COL = sideArrows ? 36 : 0;
  const TABS_H = 32;
  const NAV_H = sideArrows ? 0 : 56;
  const pageChrome = 2 * PAGE_PAD + 2 * POCKET_GAP; // the frame + the gaps between three pockets
  // A tile is the card, its name line and the grid's row gap (cardTile's marginBottom).
  const pageHFor = (card: number) => 3 * (card * CARD_ASPECT + CARD_LABEL_H + ROW_GAP) + PAGE_PAD;
  const cardFromPageH = (h: number) => Math.floor(((h - PAGE_PAD) / 3 - CARD_LABEL_H - ROW_GAP) / CARD_ASPECT);
  const freeW = Math.max(200, containerWidth - 2 * ARROW_COL - 16);
  const freeH = pagedH > 0 ? pagedH - TABS_H - NAV_H - 12 : 0;
  const pick = (() => {
    // Before the first layout pass there is no height to fit: one page at the preferred size.
    if (!(freeH > 0)) return { rows: 1, across: 1, card: PAGES_CARD, w: PAGES_CARD * 3 + pageChrome };
    const geo = { gap: PAGE_GAP, chrome: pageChrome, pageH: pageHFor, cardFromH: cardFromPageH };
    // The editor's sizes first (pagedLayoutAt); a window too narrow for a page of them (a phone)
    // keeps the fit-everything trio below.
    const l = pagedLayoutAt(freeW, freeH, geo, cardSize) ?? pagedLayouts(freeW, freeH, geo)[cardSize];
    return { rows: l.rows, across: l.across, card: l.card, w: l.card * 3 + pageChrome };
  })();
  const pocketW = pick.card;
  const pageW = pick.w;
  const across = pick.across;
  const perSpread = pick.across * pick.rows;
  const spreadStart = Math.floor(pageN / perSpread) * perSpread;
  const spreadEnd = Math.min(pageCount, spreadStart + perSpread);
  // A spread as wide as the pages it SHOWS: three results on a layout with room for three pages
  // across were drawn in a three-page-wide box with one page at its left, off centre.
  const shownAcross = Math.max(1, Math.min(across, spreadEnd - spreadStart));
  const spreadW = shownAcross * pageW + (shownAcross - 1) * PAGE_GAP;
  // Pages taller than the window (M / L on most screens): the stage scrolls, so a vertical wheel
  // scrolls it and only a sideways one turns the pages.
  const pagedTallRef = useRef(false);
  const pagedTall = freeH > 0 && pick.rows * pageHFor(pick.card) + (pick.rows - 1) * PAGE_GAP > freeH + 1;
  pagedTallRef.current = pagedTall;
  // NO EMPTY BAND OVER A FEW RESULTS (owner, MIC-039 p25: "Just centering horizontally and
  // vertically should probably be good enough"). The layout sizes a page to fill the height, but a
  // page of three results drew one row, so the centred block was a third of the height with a tall
  // blank band above it that read as something failed to load. A page now always keeps its three
  // rows, the slots past the last result drawn as empty pockets, so the centred block fills the
  // height it was sized for and every page in a spread is the same height. Pages taller than the
  // window (which scroll) are not padded when they stand alone; they sit at the top instead.
  const padPages = !pagedTall || spreadEnd - spreadStart > 1;
  useEffect(() => {
    // Within two pages of the end: ask for the next results, as the list's end would.
    if (paged && moreToLoad && pageN + perSpread * 2 >= pageCount) onEndReachedRef.current();
  }, [paged, moreToLoad, pageN, pageCount, perSpread]);

  // WHEEL AND ARROW KEYS TURN THE PAGES (web; michi, 2026-11-11). A vertical wheel or a trackpad
  // swipe over the pages turns one spread per gesture; at the first or last spread the wheel is left
  // alone so the page around still scrolls (never a trap). A gesture is one burst of wheel events:
  // a trackpad's momentum tail never turns twice. Turning is a swap, not an animation, so reduced
  // motion has nothing to calm here.
  const pagedStageRef = useRef<View>(null);
  const pagedHover = useRef(false);
  const pagedLive = useRef({ spreadStart, spreadEnd, perSpread, pageCount, turnTo });
  pagedLive.current = { spreadStart, spreadEnd, perSpread, pageCount, turnTo };
  const pagedCanTurn = (dir: 1 | -1) => {
    const l = pagedLive.current;
    return dir > 0 ? l.spreadEnd < l.pageCount || moreToLoad : l.spreadStart > 0;
  };
  const pagedTurn = (dir: 1 | -1) => {
    const l = pagedLive.current;
    if (dir > 0 && l.spreadEnd >= l.pageCount) return; // the next results are on their way (the effect above asks)
    l.turnTo(l.spreadStart + dir * l.perSpread);
  };
  pagedNavRef.current = {
    on: paged,
    inside: () => {
      const el = pagedStageRef.current as unknown as HTMLElement | null;
      const doc = (globalThis as { document?: { activeElement?: unknown } }).document;
      return pagedHover.current || (!!el && !!doc?.activeElement && typeof el.contains === 'function' && el.contains(doc.activeElement as Node));
    },
    turn: (dir) => pagedTurn(dir),
  };
  const pagedCanTurnRef = useRef(pagedCanTurn);
  pagedCanTurnRef.current = pagedCanTurn;
  useEffect(() => {
    if (Platform.OS !== 'web' || !paged) return;
    const el = pagedStageRef.current as unknown as HTMLElement | null;
    if (!el || typeof el.addEventListener !== 'function') return;
    let lastEvent = -Infinity;
    let lastTurn = -Infinity;
    const enter = () => { pagedHover.current = true; };
    const leave = () => { pagedHover.current = false; };
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return; // pinch zoom
      const delta = Math.abs(e.deltaX) >= Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (Math.abs(delta) < 2) return;
      const dir: 1 | -1 = delta > 0 ? 1 : -1;
      if (pagedTallRef.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) return; // tall pages: scroll them
      if (!pagedCanTurnRef.current(dir)) return; // at an end: the page scrolls
      e.preventDefault();
      const gap = e.timeStamp - lastEvent;
      lastEvent = e.timeStamp;
      // A new gesture (a pause of 180ms), or a long steady scroll (a page every 650ms).
      if (gap < 180 && e.timeStamp - lastTurn < 650) return;
      lastTurn = e.timeStamp;
      pagedNavRef.current.turn(dir);
    };
    el.addEventListener('mouseenter', enter);
    el.addEventListener('mouseleave', leave);
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      pagedHover.current = false;
      el.removeEventListener('mouseenter', enter);
      el.removeEventListener('mouseleave', leave);
      el.removeEventListener('wheel', onWheel);
    };
  }, [paged]);

  // The search row: under the header, or in the thumb dock (docked).
  const searchRowEl = (
        <View style={styles.searchRow}>
          <TextInput
            value={cardQuery}
            onChangeText={onChangeQuery}
            placeholder={
              compactSearch
                ? `Search ${tax?.cardCount ? count(tax.cardCount) + ' ' : ''}cards`
                : `Search ${tax?.cardCount ? count(tax.cardCount) + ' ' : ''}cards, ${QUERY_HINT}`
            }
            placeholderTextColor={theme.searchPlaceholder ?? theme.faint}
            autoCorrect={false}
            clearButtonMode="while-editing"
            // 16px ON A PHONE (owner, 2026-10-29): mobile Safari zooms the page into any focused input
            // under 16px, and the zoom stays after the search. The compact box is the phone's.
            style={[styles.search, styles.searchFlex, compactSearch && styles.searchCompact]}
          />
          <View style={styles.searchToolsInline}>
            {canSaveSearch ? (
              <Pressable
                onPress={() => toggleSavedSearch(currentSearch())}
                style={[styles.helpBtn, searchSaved && styles.helpBtnOn]}
                hitSlop={6}
                accessibilityLabel={searchSaved ? 'Unsave this search' : 'Save this search'}>
                <Text style={[styles.helpBtnText, searchSaved && styles.helpBtnTextOn]}>
                  {searchSaved ? '★' : '☆'}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              onPress={() => setHelpOpen((v) => !v)}
              style={[styles.helpBtn, helpOpen && styles.helpBtnOn]}
              hitSlop={6}
              accessibilityLabel="Search syntax help">
              <Text style={[styles.helpBtnText, helpOpen && styles.helpBtnTextOn]}>?</Text>
            </Pressable>
          </View>
        </View>
  );

  return (
    <View ref={browserRef} collapsable={false} style={styles.browser} onLayout={onLayout}>
      <View style={styles.controls}>
        {headless || docked ? null : compactHeader ? compactRows : featureRow ? (
          <View style={styles.triColorRow}>
            {featureRowLead}
            {onColorSearch ? (
              <Glow styles={styles}>
                <Pressable onPress={onColorSearch} style={styles.triColorBtn} accessibilityLabel={colorSearchLabel}>
                  <Text style={styles.triColorBtnText}>{colorSearchLabel}</Text>
                </Pressable>
              </Glow>
            ) : null}
            {onThemeSearch ? (
              <Glow styles={styles} delay={900}>
                <Pressable onPress={onThemeSearch} disabled={themeSearchBusy} aria-busy={themeSearchBusy} style={[styles.triColorBtn, themeSearchBusy && styles.busyBtn]} accessibilityLabel={themeSearchLabel}>
                  <Text style={styles.triColorBtnText}>{themeSearchLabel}</Text>
                </Pressable>
              </Glow>
            ) : null}
            {/* With a host touch height (theme.controlHeight) the three buttons fill a phone's row,
                so the nudge, which ran off the edge there, is left out. */}
            {/* Nor in a phone-narrow browser (the editor's picker sheet, MIC-024 2026-11-09): the
                nudge ran off its right edge there too. */}
            {theme.controlHeight || compactSearch ? null : (
              <Animated.View
                style={[styles.newNudge, { transform: [{ translateX: newWiggle.interpolate({ inputRange: [0, 1], outputRange: [0, 7] }) }] }]}
                pointerEvents="none">
                <Text style={styles.newArrow}>←</Text>
                <Text style={styles.newText}>NEW!</Text>
              </Animated.View>
            )}
          </View>
        ) : featureRowLead ? (
          <View style={styles.triColorRow}>{featureRowLead}</View>
        ) : theme.hideSectionLabel ? null : (
          <Text style={styles.sectionLabel}>Cards · 1×1</Text>
        )}
        {/* SIMILAR WORDS (MIC-024): the switch, shown only when the host gave this game synonym
            groups; and, when on and a word widened, which words came along. */}
        {!headless && synonymsAvailable && !isLocked(lockedFeatures, 'themeSearch') ? (
          <View style={styles.similarRow}>
            <Pressable
              onPress={() => {
                setSimilarOn(!similarOn);
                similarEventRef.current?.({ type: 'toggled', game: similarGame, on: !similarOn });
              }}
              accessibilityRole="switch"
              accessibilityState={{ checked: similarOn }}
              accessibilityLabel="Similar words: search a theme word together with its synonyms"
              testID="similar-words-switch"
              style={[styles.similarBtn, similarOn && styles.similarBtnOn]}>
              <View style={[styles.similarKnob, similarOn && styles.similarKnobOn]} />
              <Text style={[styles.similarText, similarOn && styles.similarTextOn]}>Similar words</Text>
            </Pressable>
            {similarOn && (themeServer ? themeExpanded : serverExpanded).length ? (
              // One line on a phone-narrow browser (MIC-024): "Also: trash, junk, litter (+10)".
              <Text style={styles.similarAlso} numberOfLines={compactSearch ? 1 : 2} testID="similar-words-also">
                {compactSearch
                  ? describeExpansions(themeServer ? themeExpanded : serverExpanded, 3, 'Also:')
                  : describeExpansions(themeServer ? themeExpanded : serverExpanded)}
              </Text>
            ) : null}
          </View>
        ) : null}
        {/*
          Search row: the input with EN/JP + ★ + ? beside it, at every width. Below
          `COMPACT_SEARCH_W` the placeholder drops the grammar hint, which would otherwise be cut
          mid-word ("…try: charizard hp>2"); the ? button opens the manual that teaches it. The
          hint used to take a line of its own there, under a full-width input: on a phone that was
          one of five lines stacked over the first card (owner, 2026-10-25), and the manual is one
          tap away. `compactSearch` is derived from the MEASURED container, not the window, so a
          narrow embed (the binder card picker) gets the same treatment as a narrow phone.
        */}
        {headless || docked ? null : searchRowEl}
        {/*
          THE GROUP ROW (owner, 2026-11-03): under the search, never folded, at every level. The
          language bound and the card size are each one button group (pick one), and Sort & filter
          is here before a search even starts. The language rides near the search because it
          applies to the SEARCH, not the results: flipping it re-runs every call against the server.
        */}
        {headless || docked || (compactHeader && wideHeader) ? null : compactHeader ? (
          // The handle (compactHeader): says what it does, and carries a dot while filters are on
          // and folded away, so a folded header never hides that the results are filtered.
          // A CHEVRON ON A LINE (michi, 2026-11-11: "just a chevron between two lines that is
          // obviously for collapsing and expanding"): the whole strip is the target.
          <Pressable
            onPress={() => setHeaderFolded((f) => !f)}
            accessibilityRole="button"
            accessibilityState={{ expanded: !headerFolded }}
            accessibilityLabel={headerFolded ? 'Show filters and view' : 'Hide filters and view'}
            testID="header-fold"
            hitSlop={10}
            style={styles.foldLine}>
            <View style={styles.foldRule} />
            <View style={styles.foldChevron}>
              <Text style={styles.foldChevronText}>{headerFolded ? '▾' : '▴'}</Text>
              {headerFolded && sortFilterLit ? <View style={styles.foldDotOn} /> : null}
            </View>
            <View style={styles.foldRule} />
          </Pressable>
        ) : (
          <View style={styles.groupRow}>
            {languageToggleVisible ? <LanguageToggle theme={themeProp} /> : null}
            <SizeChips theme={theme} size={cardSize} onPickSize={pickCardSize} />
            <View style={styles.controlsSpacer} />
            {sortFilterControl}
          </View>
        )}
        {/* The shelf's Sort & filter row: the same FacetBar as the cards get, so Filters (Year,
            then the card facets) and Collection sit where they do on a set, Sort at its end. */}
        {shelfToolsOpen && !sheetMode && !headerAway ? shelfBar(false) : null}
        {/* The theme toolbar: shown while a themed query is on screen and the registry offers it
            (a secondary game's `theme_search`, or Pokemon's `search_cards` with `themeTools`).
            Its controls are server parameters. */}
        {(sheetMode && !artTypeOnTop) || headerAway ? null : themeBar}
        {/* Saved-search chips: one tap re-runs the starred search; long-press removes it. */}
        {sheetMode || headerAway ? null : savedChips}
        {/* The load readout, only while there is nothing to search with yet. Where server search
            answers in the meantime (coldSearch) the readout said "Server search, instant", a line
            about plumbing the owner asked to remove (2026-11-03): the search simply works, and the
            catalog warming behind it changes nothing anyone can see. */}
        {!warm && !coldSearch ? (
          <View>
            <View style={styles.modeBadge}>
              <View style={[styles.modeDot, styles.modeDotLoading]} />
              <Text style={styles.modeText} numberOfLines={1}>
                {loadLabel(catalogStatus, coldSearch)}
              </Text>
            </View>
            {catalogStatus.status !== 'error' ? (
              <View style={styles.progressTrack}>
                <View
                  style={[styles.progressFill, { width: `${Math.round(catalogStatus.progress * 100)}%` }]}
                />
              </View>
            ) : null}
          </View>
        ) : null}
        {helpOpen ? <SearchManual styles={styles} onClose={() => setHelpOpen(false)} /> : null}
        {occupant &&
        similarAvailable() &&
        !(similarTo?.ids.length === 1 && similarTo.ids[0] === occupant.id) ? (
          <Pressable style={styles.pocketSimilar} onPress={() => openSimilar(occupant)}>
            <Text style={styles.pocketSimilarText} numberOfLines={1}>
              ≈ Find similar to “{occupant.name}” (in this pocket)
            </Text>
          </Pressable>
        ) : null}
        {/* ONE CONTROL STRIP. Filters, Color and Collection on the left; Sort and
            S/M/L on the right (Select rides the results line above: see `selectControl`); a spacer between that wraps the right half onto its own line when
            the width runs out. This was five rows (badge, results, filters, sort, select), each
            mostly empty; a browse should start with cards, not chrome. */}
        {isCardLevel && !analyticsView && !sheetMode && !headerAway ? cardBar(false) : null}
        {/* The series count, on the top shelf. */}
        {taxBarOn && !headerAway ? (
          <TaxonomyBar
            styles={styles}
            // The series count rides this bar at the top level (one row, not two: owner, 2026-10-25).
            // No count under the compact header (michi, 2026-11-11: "remove the 17 series text. No text
            // needed in this area at all"): the shelf itself shows what is there.
            lead={!compactHeader && !seriesId && !searching && !similarTo ? `${series.length} series` : undefined}
          />
        ) : null}
        {/*
          THE CONTEXT LINE, LAST BEFORE THE GRID (owner, 2026-11-03: "in the first row just above
          the picture grid, below the chips"): the results count, or where you are (the breadcrumb)
          with Sets | Analytics at its end. It names what the grid under it is, so it sits on it.
        */}
        {searching && !(compactHeader && headerFolded) ? (
          <View style={styles.metaRow} onLayout={(e) => setMetaRowW(Math.round(e.nativeEvent.layout.width))}>
            {/* Echo the PARSED query, not the raw text, the user sees exactly how
                their input was interpreted and can tweak it precisely. With addAllInRow the
                button takes this place: its label carries the count, and the box above shows
                the query. */}
            {addAllInRow && addAllShown ? addAllButton(true) : (
            <Text style={styles.meta} numberOfLines={1}>
              {themeServerActive
                ? // The theme meter: the server's count (theme + words + frame + type), with the
                  // device-only filters' cut shown as "N of M" once every hit is here.
                  themeClamped
                  ? `Top ${count(themeHits.length)} of ${count(themeTotal, 'match')}`
                  : !themePending && !themeMore && filteredCards.length !== themeTotal
                    ? `${filteredCards.length} of ${themeTotal}`
                    : `${count(themeTotal, 'result')}${themePending ? '…' : ''}`
                : warm && !coldSearch
                ? filteredCards.length === viewCards.length
                  ? count(viewCards.length, 'result')
                  : `${filteredCards.length} of ${viewCards.length}`
                : serverClamped
                  ? `Top ${count(serverCards.length)} of ${count(serverTotal, 'match')}`
                  : `${count(serverTotal, 'result')}${serverLoading ? '…' : ''}`}
              {queryEcho ? ` · ${queryEcho}` : ''}
              {foldSummary ? ` · ${foldSummary}` : ''}
            </Text>
            )}
            <View style={[styles.metaEnd, secondaryRow && styles.metaEndRow]}>
              {selectControl}
              {/* While selecting, Clear steps aside: the count and Continue need the width. */}
              {!selecting ? (
                rowLink('Clear', () => onChangeQuery(''))
              ) : null}
            </View>
          </View>
        ) : similarTo ? (
          <View style={styles.similarBar}>
            <View style={styles.metaRow} onLayout={(e) => setMetaRowW(Math.round(e.nativeEvent.layout.width))}>
              {addAllInRow && addAllShown ? addAllButton(true) : (
              <Text style={styles.meta} numberOfLines={1}>
                {similarTo.injected
                  ? similarCards.length > 0
                    ? `${filteredCards.length} cards · ${similarTo.name}`
                    : similarBusy
                      ? 'Loading…'
                      : `No matches · ${similarTo.name}`
                  : similarCards.length > 0
                    ? `${filteredCards.length} cards similar to${similarTo.ids.length > 1 ? ' all of' : ''}${refineNote}:`
                    : similarBusy
                      ? 'Finding similar cards…'
                      : 'No similar cards found.'}
              </Text>
              )}
              <View style={styles.metaEnd}>
                {similarCards.length > 0 ? selectControl : null}
                {!similarTo.injected && !similarBusy && similarCards.length === 0 ? (
                  rowLink('Retry', () => runSimilar(similarSteps))
                ) : null}
                {!selecting ? (
                  rowLink('Clear', clearSimilar)
                ) : null}
              </View>
            </View>
            {/* The source card(s) the similarity ran on — tap one to open its sheet. */}
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.similarThumbs}
              keyboardShouldPersistTaps="handled">
              {similarTo.ids.map((sid) => {
                const src = findCard(sid);
                const uri = cardThumbUrl(sid, 245);
                return (
                  <Pressable
                    key={sid}
                    style={styles.similarThumb}
                    onPress={() => src && setActionCard(src)}>
                    {uri ? (
                      <Image
                        source={{ uri }}
                        style={styles.cardImage}
                        contentFit="contain"
                        cachePolicy="memory-disk"
                        recyclingKey={sid}
                        transition={80}
                      />
                    ) : (
                      <View style={styles.cardImageFallback}>
                        <Text style={styles.cardImageFallbackText}>{src?.name?.slice(0, 1) ?? '?'}</Text>
                      </View>
                    )}
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        ) : seriesId ? (
          selectControl || analyticsTabs ? (
            tabsOwnLine ? (
              // A set's three crumbs, Select and the tabs do not fit one phone line: the crumbs
              // keep theirs, and the tabs and Select share the next (tabs at the start, as on a
              // series, Select at the end, as on a results line).
              <>
                <Breadcrumb styles={styles} crumbs={crumbs} />
                <View style={styles.metaRow}>
                  {selecting ? <View /> : analyticsTabs}
                  <View style={styles.metaEnd}>{selectControl}</View>
                </View>
              </>
            ) : (
              <View style={styles.metaRow}>
                <Breadcrumb styles={styles} crumbs={crumbs} />
                <View style={styles.metaEnd}>
                  {selectControl}
                  {selecting ? null : analyticsTabs}
                </View>
              </View>
            )
          ) : (
            <Breadcrumb styles={styles} crumbs={crumbs} />
          )
        ) : taxBarOn || compactHeader ? null : (
          <Text style={styles.meta}>{series.length} series</Text>
        )}
        {/* A locked token was stripped from the query — say so, or the results read as if the
            search box had been ignored. Tapping it opens the host's upsell. Sits OUTSIDE the
            chain above (which is exclusive: search / similar / breadcrumb / series count). */}
        {searching && lockNotice ? (
          <Pressable
            onPress={() =>
              onLockedFeature?.(isLocked(lockedFeatures, 'sortByValue') ? 'sortByValue' : 'priceFilter')
            }
            style={styles.lockNoticeRow}>
            <Text style={styles.lockNotice} numberOfLines={2}>
              {lockNotice}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {addAllShown && !(addAllInRow && addAllRowHost) ? addAllButton(false) : null}

      {analyticsView ? (
        <ScrollView style={styles.list} contentContainerStyle={styles.analyticsContent}>
          {analyticsLocked ? (
            // Gated (e.g. guest): the app-supplied CTA replaces the analytics panels.
            analyticsLocked
          ) : catalog && analyticsScope === 'set' && setId ? (
            <SetAnalytics catalog={catalog} setId={setId} onOpenCard={openCard} theme={theme} />
          ) : catalog && analyticsScope === 'series' && seriesId ? (
            <SeriesAnalytics catalog={catalog} seriesId={seriesId} onOpenCard={openCard} theme={theme} />
          ) : null}
        </ScrollView>
      ) : paged ? (
        <ScrollView style={styles.list} contentContainerStyle={[styles.pagedContent, !padPages && styles.pagedContentTop]} testID="results-pages" onLayout={(e) => {
          const h = Math.round(e.nativeEvent.layout.height);
          if (!viewOpenRef.current || pagedH === 0) setPagedH(h);
        }}>
          <View style={styles.pagedStage} ref={pagedStageRef}>
          {sideArrows ? (
            <Pressable onPress={() => turnTo(spreadStart - perSpread)} disabled={spreadStart === 0} role="button" accessibilityLabel="Previous pages" testID="results-prev" style={[styles.pagedSide, spreadStart === 0 && styles.pagedTurnOff]}>
              <Text style={styles.pagedSideText}>‹</Text>
            </Pressable>
          ) : null}
          <View style={{ width: spreadW }}>
            <View style={styles.pageTabsRow}>
              <View style={styles.pageTabs}>
                {pageTabs.map((t, i) => (
                  <Pressable
                    key={t.key}
                    onPress={t.drop}
                    role="button"
                    accessibilityLabel={`Drop ${t.label}`}
                    testID="results-tab"
                    style={[styles.pageTab, { backgroundColor: TAB_COLORS[i % TAB_COLORS.length] }]}>
                    <Text style={styles.pageTabText} numberOfLines={1}>
                      {t.label} ✕
                    </Text>
                  </Pressable>
                ))}
              </View>
              {sideArrows ? (
                <Text style={styles.pagedCountSmall} testID="results-page-count">
                  {spreadEnd - spreadStart > 1 ? `Pages ${spreadStart + 1}-${spreadEnd}` : `Page ${spreadStart + 1}`} of {pageCount}{moreToLoad ? '+' : ''}
                </Text>
              ) : null}
            </View>
            <View style={styles.pageSpread}>
              {Array.from({ length: spreadEnd - spreadStart }, (_, k) => spreadStart + k).map((pn) => (
                <View
                  style={[styles.binderPage, { width: pageW }]}
                  key={pn}
                  testID="results-page"
                  onTouchStart={(e) => {
                    swipeX.current = e.nativeEvent.pageX;
                  }}
                  onTouchEnd={(e) => {
                    const from = swipeX.current;
                    swipeX.current = null;
                    if (from == null) return;
                    const dx = e.nativeEvent.pageX - from;
                    if (Math.abs(dx) > 48) turnTo(spreadStart + (dx < 0 ? perSpread : -perSpread));
                  }}>
                  {[0, 1, 2].map((r) => {
                    const row = visibleData.slice(pn * PER_PAGE + r * 3, pn * PER_PAGE + r * 3 + 3);
                    if (!row.length && !padPages) return null;
                    const empties = padPages ? 3 - row.length : 0;
                    return (
                      <View key={r} style={styles.pageRowOfThree}>
                        {row.map((item, i) => (
                          <View key={keyFor(item)} style={[styles.pocket, { width: pocketW }]}>
                            {renderItem({ item, index: pn * PER_PAGE + r * 3 + i }, pocketW)}
                          </View>
                        ))}
                        {Array.from({ length: empties }, (_, e) => (
                          <View key={`empty-${e}`} style={[styles.pocketEmptyCell, { width: pocketW }]} testID="results-empty-pocket">
                            <View style={[styles.pocketEmpty, { height: Math.round(pocketW * CARD_ASPECT) }]} />
                          </View>
                        ))}
                      </View>
                    );
                  })}
                </View>
                  ))}
            </View>
          </View>
          {sideArrows ? (
            <Pressable onPress={() => turnTo(spreadStart + perSpread)} disabled={spreadEnd >= pageCount} role="button" accessibilityLabel="Next pages" testID="results-next" style={[styles.pagedSide, spreadEnd >= pageCount && styles.pagedTurnOff]}>
              <Text style={styles.pagedSideText}>›</Text>
            </Pressable>
          ) : null}
          </View>
          {sideArrows ? null : (
          <View style={styles.pagedNav}>
            <Pressable onPress={() => turnTo(spreadStart - perSpread)} disabled={spreadStart === 0} role="button" accessibilityLabel="Previous page" testID="results-prev" style={[styles.pagedTurn, spreadStart === 0 && styles.pagedTurnOff]}>
              <Text style={styles.pagedTurnText}>‹</Text>
            </Pressable>
            <Text style={styles.pagedCount} testID="results-page-count">
              {spreadEnd - spreadStart > 1 ? `Pages ${spreadStart + 1}-${spreadEnd}` : `Page ${spreadStart + 1}`} of {pageCount}{moreToLoad ? '+' : ''}
            </Text>
            <Pressable onPress={() => turnTo(spreadStart + perSpread)} disabled={spreadEnd >= pageCount} role="button" accessibilityLabel="Next page" testID="results-next" style={[styles.pagedTurn, spreadEnd >= pageCount && styles.pagedTurnOff]}>
              <Text style={styles.pagedTurnText}>›</Text>
            </Pressable>
          </View>
          )}
          {footer}
        </ScrollView>
      ) : (
      <FlatList
        ref={listRef}
        // Remount when the level or column count changes so numColumns/getItemLayout stay
        // consistent (FlatList can't change numColumns in place).
        key={`lvl-${level}-c${cols}`}
        // Keyboard nav scrolls by index; a miss (virtualized far jump) is non-fatal.
        onScrollToIndexFailed={() => {}}
        style={styles.list}
        // Render a growing window of the (uncapped) results — reveal more as you scroll.
        data={visibleData}
        keyExtractor={keyFor}
        renderItem={renderItem}
        numColumns={cols}
        columnWrapperStyle={cols > 1 ? styles.column : undefined}
        contentContainerStyle={styles.listContent}
        getItemLayout={getItemLayout}
        // Hide the scrollbar indicator (scroll still works) — the grid reads cleaner without it.
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        onEndReachedThreshold={0.8}
        onEndReached={onEndReached}
        onScroll={onListScroll}
        scrollEventThrottle={64}
        onLayout={(e) => {
          listHeight.current = e.nativeEvent.layout.height;
        }}
        onContentSizeChange={onListContentSizeChange}
        initialNumToRender={cols * 6}
        maxToRenderPerBatch={cols * 4}
        windowSize={9}
        removeClippedSubviews
        ListEmptyComponent={
          (searching && coldSearch && serverFailed && !serverLoading) ||
          (themeServerActive && themeFailed && !themePending) ? (
            // THE SERVER DID NOT ANSWER. Not "No cards match": that sentence is a claim about the
            // catalog, and making it on a 500 is how a search outage passes for an empty result.
            // A theme search retries ITS request: `search_cards` knows nothing of a secondary game,
            // so there is no falling back to it.
            <View>
              <Text style={styles.empty}>Search is not responding right now.</Text>
              <Pressable
                onPress={themeServerActive ? () => setThemeAttempt((n) => n + 1) : () => fetchServerPage(0, true)}
                hitSlop={8}
                role="button"
                accessibilityLabel="Retry the search">
                <Text style={[styles.clear, { textAlign: 'center' }]}>Retry</Text>
              </Pressable>
            </View>
          ) : explainEmpty && searching && !((!warm && serverLoading) || themePending) ? (
            <View style={styles.emptyExplain} testID="empty-explained">
              <Text style={styles.empty}>No cards match “{q}”.</Text>
              {queryTerms.length > 1 ? (
                <View style={styles.emptyTerms}>
                  {queryTerms.map((t) => (
                    <Pressable key={t.key} onPress={t.drop} role="button" accessibilityLabel={`Search without ${t.label}`} testID="empty-drop" style={styles.emptyTerm}>
                      <Text style={styles.emptyTermText}>{t.label} ✕</Text>
                    </Pressable>
                  ))}
                </View>
              ) : null}
              {emptyHints.slice(0, 2).map((h) => (
                <Text key={h} style={styles.emptyHint}>
                  {h}
                </Text>
              ))}
            </View>
          ) : (
          <Text style={styles.empty}>
            {searching
              ? // A theme search is warm and server-backed at once, so `!warm` alone would say
                // "No cards match" for as long as its fetch (or drain) is in flight.
                (!warm && serverLoading) || themePending
                ? 'Searching…'
                : `No cards match “${q}”.`
              : level === 'coldidle'
                ? coldSearch
                  ? 'Type to search all cards.'
                  : 'Loading cards…'
                : level === 'similar'
                  ? similarBusy
                    ? 'Searching…'
                    : similarTo?.injected
                      ? 'No color matches.'
                      : 'No similar cards found, tap Retry above.'
                  : level === 'cards'
                    ? !catalog && coldSetLoading
                      ? 'Loading set…'
                      : 'No cards in this set.'
                    : 'Nothing here.'}
          </Text>
          )
        }
        ListFooterComponent={
          <View style={styles.footer}>
            {/* THE METER. A free themed search returns its top few rows and the TRUE total, so
                the row under them says exactly what was withheld — a real number, not a wall.
                Tapping it hands the host the same `themeSearch` signal its lock uses, so the
                host's own offer answers it. */}
            {searching && meter.clamped && meter.total > meter.shown ? (
              meter.degraded ? (
                // A paying caller whose paid path failed: say so, sell nothing.
                <View style={styles.meterRow} accessibilityRole="text">
                  <Text style={styles.meterCount}>+{meter.total - meter.shown} more matches</Text>
                  <Text style={styles.meterHint}>
                    Full artwork search is temporarily unavailable, so this shows the top {meter.shown}. Try again in a moment.
                  </Text>
                </View>
              ) : (
                <Pressable
                  style={styles.meterRow}
                  role="button"
                  accessibilityLabel={`${meter.total - meter.shown} more matches, unlock every match`}
                  onPress={() => onLockedFeature?.('themeSearch')}>
                  <Text style={styles.meterCount}>+{meter.total - meter.shown} more matches</Text>
                  {/* THE OFFER, NOT THE PRICE. The dialog this opens names the plan and sells it;
                      naming it here too made the row an argument rather than a door. */}
                  <Text style={styles.meterHint}>Showing the top {count(meter.shown)}. Unlock every match</Text>
                </Pressable>
              )
            ) : null}
            {/* LOAD MORE (2026-10-26): the way on when scrolling cannot reach the end-reached
                event (see onEndReached). Hidden while a page is in flight and when there is
                nothing more; the count says how far the list still has to go. */}
            {isCardLevel && moreToLoad && !meter.clamped ? (
              <Pressable
                onPress={() => onEndReachedRef.current()}
                disabled={loadingMore}
                style={styles.loadMore}
                role="button"
                accessibilityLabel="Show more results"
                testID="browse-load-more">
                <Text style={styles.loadMoreText}>
                  {loadingMore ? 'Loading more…' : `Show more${data.length > visibleData.length ? ` (${count(data.length - visibleData.length)})` : ''}`}
                </Text>
              </Pressable>
            ) : null}
            {footer}
          </View>
        }
      />
      )}

      {docked ? (
        <View style={styles.dock} testID="browse-dock">
          {viewOpen ? (
            <View style={styles.groupRow}>
              {languageToggleVisible ? <LanguageToggle theme={themeProp} /> : null}
              <SizeChips theme={theme} size={cardSize} onPickSize={pickCardSize} />
            </View>
          ) : null}
          {searchRowEl}
          <View style={styles.dockRow}>
            {analyticsView ? null : (
              <Pressable
                onPress={() => (sheetMode || !isCardLevel ? setToolsOpen((v) => !v) : setFiltersOpen((v) => !v))}
                role="button"
                aria-expanded={sortFilterOpen}
                accessibilityLabel={`Filters and sort${activeFilterCount > 0 ? `, ${activeFilterCount} on` : ''}`}
                testID="dock-filters"
                style={[styles.facetToggle, styles.dockBtn, sortFilterLit && styles.facetToggleOn]}>
                <Text style={[styles.facetToggleText, sortFilterLit && styles.facetToggleTextOn]} numberOfLines={1}>
                  {activeFilterCount > 0 ? `Filters (${activeFilterCount})` : 'Filters'}
                </Text>
              </Pressable>
            )}
            <Pressable
              onPress={() => setViewOpen((v) => !v)}
              role="button"
              aria-expanded={viewOpen}
              accessibilityLabel="View: card size and printing language"
              testID="dock-view"
              style={[styles.facetToggle, styles.dockBtn, viewOpen && styles.facetToggleOn]}>
              <Text style={[styles.facetToggleText, viewOpen && styles.facetToggleTextOn]} numberOfLines={1}>
                View
              </Text>
            </Pressable>
            {onColorSearch ? (
              <Pressable onPress={onColorSearch} style={[styles.triColorBtn, styles.dockBtn]} accessibilityLabel={colorSearchLabel} testID="dock-color">
                <Text style={styles.triColorBtnText} numberOfLines={1}>{colorSearchLabel}</Text>
              </Pressable>
            ) : null}
            {onThemeSearch ? (
              <Pressable onPress={onThemeSearch} disabled={themeSearchBusy} aria-busy={themeSearchBusy} style={[styles.triColorBtn, styles.dockBtn, themeSearchBusy && styles.busyBtn]} accessibilityLabel={themeSearchLabel} testID="dock-theme">
                <Text style={styles.triColorBtnText} numberOfLines={1}>{themeSearchLabel}</Text>
              </Pressable>
            ) : null}
            {dockExtra}
          </View>
        </View>
      ) : null}

      {sheetOpen ? (
        <FilterSheet
          styles={styles}
          frame={browserBox}
          topInset={overlayTopInset}
          onClose={() => setToolsOpen(false)}
          renderDone={renderSheetDone}
          sort={isCardLevel ? cardSort(true) : shelfLevel ? shelfSort(true) : null}>
          {isCardLevel ? (
            <>
              {artTypeOnTop ? null : themeBar}
              {cardBar(true)}
            </>
          ) : shelfLevel ? (
            shelfBar(true)
          ) : null}
          {savedChips}
        </FilterSheet>
      ) : null}

      {actionCard ? (
        <CardActionModal
          card={actionCard}
          actions={actionsFor(actionCard)}
          value={priceOf(actionCard.id)}
          onClose={() => setActionCard(null)}
          theme={theme}
        />
      ) : null}

      {multiOpen ? (
        <MultiCardActionModal
          cards={selectedCards}
          onAddAll={onPickCards ? () => onPickCards(selectedIds, selectedCards) : undefined}
          addAllLabel={pickCardsLabel}
          addActions={onPickCards && pickCardsActions?.length ? pickCardsActions.map((label, i) => ({ label, onPress: () => onPickCards(selectedIds, selectedCards, i) })) : undefined}
          big={bigSelection}
          onFindSimilarAll={similarAvailable() ? () => openSimilarMany(selectedIds) : undefined}
          onMoreLikeAll={
            similarAvailable() && similarTo && !similarTo.injected ? () => refineSimilar('more', selectedIds) : undefined
          }
          onLessLikeAll={
            similarAvailable() && similarTo && !similarTo.injected ? () => refineSimilar('less', selectedIds) : undefined
          }
          onClose={() => {
            setMultiOpen(false);
            setMultiSelectMode(false);
            clearSelection();
          }}
          theme={theme}
        />
      ) : null}
    </View>
  );
}

// ---- compact taxonomy rows + card tile + breadcrumb ----------------------------

/**
 * A series/set tile for the multi-column taxonomy grid: a logo (or the initial when michi
 * has no cover, which is most), the name, and a meta line. Fixed height so getItemLayout can
 * skip offscreen rows.
 */
function TaxonomyTile({
  styles,
  title,
  meta,
  coverUri,
  width,
  onPress,
  completion,
  tag,
}: {
  styles: Styles;
  title: string;
  meta: string;
  coverUri?: string;
  width: number;
  onPress: () => void;
  /** Collection completion for this set/series — renders "X/Y" + a % badge + progress bar. */
  completion?: { owned: number; total: number };
  /** Where the set sits on the release timeline (see releaseTag). Absent for anything older. */
  tag?: ReleaseTag | null;
}) {
  const pct =
    completion && completion.total > 0
      ? Math.round((completion.owned / completion.total) * 100)
      : null;
  return (
    <Pressable style={[styles.taxTile, { width }]} onPress={onPress}>
      <View style={styles.taxLogoWrap}>
        {coverUri ? (
          <Image source={{ uri: coverUri }} style={styles.taxLogo} contentFit="contain" transition={100} />
        ) : (
          <Text style={styles.taxInitial}>{title.trim().charAt(0).toUpperCase()}</Text>
        )}
        {pct != null ? (
          <View style={styles.taxPctBadge}>
            <Text style={styles.taxPctBadgeText}>{pct}%</Text>
          </View>
        ) : null}
        {/* Release timeline, opposite corner to the completion badge so they never overlap. */}
        {tag ? (
          <View
            style={[styles.taxTagBadge, tag.kind === 'countdown' && styles.taxTagBadgeCountdown]}
            pointerEvents="none">
            <Text style={styles.taxTagBadgeText} numberOfLines={1}>
              {tag.label}
            </Text>
          </View>
        ) : null}
      </View>
      <Text style={styles.taxTitle} numberOfLines={2}>
        {title}
      </Text>
      {meta ? (
        <Text style={styles.taxMeta} numberOfLines={2}>
          {meta}
        </Text>
      ) : null}
      {completion && completion.total > 0 ? (
        <>
          <Text style={styles.taxCompletion} numberOfLines={1}>
            {count(completion.owned)} / {count(completion.total)} owned
          </Text>
          <View style={styles.taxProgressTrack}>
            <View style={[styles.taxProgressFill, { width: `${pct ?? 0}%` as `${number}%` }]} />
          </View>
        </>
      ) : null}
    </Pressable>
  );
}

/**
 * A single dense catalog-card tile. Width is driven by the measured grid so tiles stay
 * small. Cards with no local image show a neutral fallback, never a crash. Images use the
 * same memory-disk cache + recyclingKey pattern as BinderGrid.
 */
function CardTile({
  styles,
  comingSoon,
  card,
  width,
  tier = 245,
  selected,
  multiSelected,
  focused,
  onPress,
  label,
  value,
  priceTag,
  quickAction,
  quickPixel,
  owned,
  groupStart,
}: {
  styles: Styles;
  /** theme.comingSoonImage, passed down rather than the whole theme: this is the only token the
   *  tile needs and CardTile has never taken a theme. Absent -> the old "no image" text. */
  comingSoon?: number | { uri: string };
  card: CatalogCard;
  width: number;
  /** Image tier for the thumb — 640 for large tiles, else the dense 245px webp. */
  tier?: 245 | 640;
  selected: boolean;
  /** Checked in multi-select mode (Ctrl/Shift-click / select mode). */
  multiSelected?: boolean;
  /** Keyboard-focus ring (web arrow-key navigation). */
  focused?: boolean;
  onPress: () => void;
  /** Text under the thumb; defaults to the card name (value when sorting by value). */
  label?: string;
  /** Headline value shown under the name (when pricing is surfaced); hidden if 0/absent. */
  value?: number;
  /** Latest market value shown as a corner tag on the thumb (an overlay — the row geometry the
   *  grid's getItemLayout assumes never changes); hidden if 0/absent. */
  priceTag?: number;
  /** Inline quick action pill (app-injected); its onPress fires without opening the sheet. */
  quickAction?: CardAction;
  /** The quick pill as a little screen, its glyphs in pixels of this colour (theme.quickScreen). */
  quickPixel?: string;
  /** In the user's collection (own ≥ 1) — shows a corner check (an overlay; row geometry fixed). */
  owned?: boolean;
  /** The first tile of a type group in a grouped theme result: a band across the top of the thumb
   *  names the group (an overlay, drawn under the corner badges; row geometry fixed). */
  groupStart?: ThemeTypeGroup;
}) {
  // Grid tier: the 245px webp (~20KB) by default; large tiles request 640px so they stay sharp.
  const uri = cardThumbUrl(card.id, tier);
  // THE PILL ANSWERS ITS OWN TAP (owner, 2026-10-30). On a phone the quick action lands somewhere
  // the sheet is covering, so nothing on screen changed and people tapped again. The pill flips to
  // a green check for a beat, on the tile that was tapped, which is where the eye already is.
  // Keyed by card id: a recycled tile showing another card never inherits the check.
  const [doneId, setDoneId] = useState<string | null>(null);
  useEffect(() => {
    if (!doneId) return;
    const h = setTimeout(() => setDoneId(null), 1400);
    return () => clearTimeout(h);
  }, [doneId]);
  const quickDone = doneId === card.id;
  return (
    <Pressable
      style={[
        styles.cardTile,
        { width },
        selected && styles.cardTileSelected,
        multiSelected && styles.cardTileMulti,
        focused && styles.cardTileFocused,
      ]}
      onPress={onPress}>
      <View style={styles.cardImageWrap}>
        {uri ? (
          <Image
            source={{ uri }}
            style={styles.cardImage}
            contentFit="contain"
            cachePolicy="memory-disk"
            recyclingKey={card.id}
            transition={100}
          />
        ) : comingSoon ? (
          // `cover`: the host's tile is already drawn at the card aspect, so it fills the slot
          // exactly instead of letterboxing inside it.
          <Image
            source={comingSoon}
            style={styles.cardImage}
            contentFit="cover"
            transition={100}
            accessibilityLabel="Image coming soon"
          />
        ) : (
          <View style={styles.cardImageFallback}>
            <Text style={styles.cardImageFallbackText}>no image</Text>
          </View>
        )}
        {groupStart ? (
          // A dark band with the group's colour as a dot: a pale ink never has to carry text.
          <View style={styles.cardGroupBand} pointerEvents="none">
            {groupStart.color ? <View style={[styles.cardGroupDot, { backgroundColor: groupStart.color }]} /> : null}
            <Text style={styles.cardGroupText} numberOfLines={1}>
              {groupStart.label}
            </Text>
          </View>
        ) : null}
        {multiSelected ? (
          <View style={styles.cardCheck}>
            <Text style={styles.cardCheckText}>✓</Text>
          </View>
        ) : owned ? (
          // Owned marker (top-left) — yields the corner to the multi-select check when selecting.
          <View style={styles.cardOwnedBadge}>
            <Text style={styles.cardOwnedBadgeText}>✓</Text>
          </View>
        ) : null}
        {card.language === 'ja' ? (
          <View style={styles.cardLangBadge}>
            <Text style={styles.cardLangBadgeText}>JP</Text>
          </View>
        ) : null}
        {priceTag != null && priceTag > 0 ? (
          <View style={styles.cardPriceTag}>
            <Text style={styles.cardPriceTagText}>{formatUsd(priceTag)}</Text>
          </View>
        ) : null}
        {quickAction ? (
          // Nested Pressable captures its own tap, so the tile's sheet doesn't open.
          <Pressable
            style={[styles.cardQuick, quickPillSize(width), quickDone && styles.cardQuickDone]}
            hitSlop={6}
            onPress={() => {
              // The check means "done": only when the app did not say nothing happened (MIC-104).
              if (quickAction.onPress(card) !== false) setDoneId(card.id);
            }}
            accessibilityLabel={typeof quickAction.label === 'string' ? quickAction.label : 'Quick action'}>
            {quickPixel && !quickDone ? <QuickScreen color={quickPixel} /> : null}
            {quickPixel && (quickDone || isPlusLabel(quickAction.label)) ? (
              <PixelGlyph
                kind={quickDone ? 'check' : 'plus'}
                color={quickDone ? '#ffffff' : quickPixel}
                d={quickPillSize(width).height}
              />
            ) : (
              <Text style={[styles.cardQuickText, quickTextSize(width)]} numberOfLines={1}>
                {quickDone ? '✓' : typeof quickAction.label === 'function' ? quickAction.label(card) : quickAction.label}
              </Text>
            )}
          </Pressable>
        ) : null}
      </View>
      <Text style={styles.cardName} numberOfLines={1}>
        {label ?? card.name}
      </Text>
      {value != null && value > 0 ? (
        <Text style={styles.cardValue} numberOfLines={1}>
          {formatUsd(value)}
        </Text>
      ) : null}
    </Pressable>
  );
}

/**
 * A V-UNION group tile (Size=V-UNION): the assembled art (its top-left piece thumb) with a
 * V-UNION badge and label. Tapping places the whole 2×2 (onPress → onPickVUnion(pieces)).
 */
function VUnionTile({
  styles,
  group,
  width,
  onPress,
}: {
  styles: Styles;
  group: VUnionGroup;
  width: number;
  onPress: () => void;
}) {
  const uri = cardThumbUrl(group.pieces[0], 245);
  return (
    <Pressable style={[styles.cardTile, { width }]} onPress={onPress}>
      <View style={styles.cardImageWrap}>
        {uri ? (
          <Image
            source={{ uri }}
            style={styles.cardImage}
            contentFit="contain"
            cachePolicy="memory-disk"
            recyclingKey={group.pieces[0]}
            transition={100}
          />
        ) : (
          <View style={styles.cardImageFallback}>
            <Text style={styles.cardImageFallbackText}>V-UNION</Text>
          </View>
        )}
        <View style={styles.vunionTag}>
          <Text style={styles.vunionTagText}>V-UNION</Text>
        </View>
      </View>
      <Text style={styles.cardName} numberOfLines={1}>
        {group.label}
      </Text>
    </Pressable>
  );
}

/** The "?" panel's last tab, kept for the page's life so reopening it lands where you were. */
let manualTabPref: ManualTab = 'basics';

/** The "?" panel: the search grammar manual (content lives in browse/query.ts,
 *  shared with the sibling app; this just renders it compactly, one tab at a time). */
function SearchManual({ styles, onClose }: { styles: Styles; onClose: () => void }) {
  // TABS, not one scroll: the manual grew to fifty-odd rows, and a reader who opened it for the
  // artwork search should not read the sort grammar to reach it. The tab is remembered while the
  // browser is mounted, so closing and reopening lands where you were.
  const [tab, setTab] = useState<ManualTab>(manualTabPref);
  const { height: windowHeight } = useWindowDimensions();
  const maxHeight = Math.round(windowHeight * 0.5);
  // How tall the open topic's rows are: only a topic taller than the box scrolls inside it.
  const [contentHeight, setContentHeight] = useState(0);
  const scrolls = contentHeight > maxHeight;
  const pick = (t: ManualTab) => {
    manualTabPref = t;
    setTab(t);
  };
  return (
    <View style={styles.manual}>
      {/* THE TOPIC IS A DROPDOWN between the title and Close (owner, 2026-11-03), not a row of five
          chips: one line, and the panel's room goes to the rows. */}
      <View style={styles.manualHeader}>
        <Text style={styles.manualTitle}>Search syntax</Text>
        <PickerMenu
          styles={styles}
          label="Topic"
          title="Search syntax topic"
          summary={MANUAL_TABS.find((t) => t.id === tab)?.label ?? ''}
          items={MANUAL_TABS.map((t) => ({ key: t.id, label: t.label }))}
          selected={[tab]}
          onToggle={(key) => pick(key as ManualTab)}
          closeOnPick
        />
        <Pressable onPress={onClose} hitSlop={8}>
          <Text style={styles.clear}>Close</Text>
        </Pressable>
      </View>
      {/* SCROLLS IN PLACE: the manual sits above the results, outside the list's scroll, so a
          long topic used to run off the screen with no way to reach its end. Half the window at
          most, then it scrolls on its own. A topic that FITS does not scroll here at all, so a drag
          on it moves the page instead: an inner scroller with nothing to scroll still caught the
          drag, and only Basics, the one long topic, could be scrolled (owner, 2026-11-03). */}
      <ScrollView
        // overscrollBehavior: the web's own bounce and scroll chaining stop here too, while it scrolls.
        style={[{ maxHeight }, scrolls ? ({ overscrollBehavior: 'contain' } as object) : null]}
        contentContainerStyle={{ gap: 8 }}
        onContentSizeChange={(_, h) => setContentHeight(h)}
        scrollEnabled={scrolls}
        nestedScrollEnabled={scrolls}
        // A plain stop at either end: no rubber band, no glow, no snap back (owner's ask).
        bounces={false}
        alwaysBounceVertical={false}
        overScrollMode="never">
        {QUERY_MANUAL.filter((section) => section.tab === tab).map((section) => (
          <View key={section.title} style={styles.manualSection}>
            <Text style={styles.manualSectionTitle}>{section.title}</Text>
            {/* With the host's synonym groups always on (MIC-024), the artwork section says how the
                unquoted and quoted forms differ, right after its first row. */}
            {(section.tab === 'artwork' && similarWordsAlways() && hasThemeSynonyms('pokemon')
              ? [section.rows[0], ...SYNONYM_MANUAL_ROWS, ...section.rows.slice(1)]
              : section.rows
            ).map(([code, description]) => (
              <View key={code} style={styles.manualRow}>
                <Text style={styles.manualCode}>{code}</Text>
                <Text style={styles.manualDesc}>{description}</Text>
              </View>
            ))}
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

interface Crumb {
  label: string;
  onPress?: () => void; // omitted for the current (last) crumb
}

/** Series › Set path; tap an ancestor to drill up. */
function Breadcrumb({ styles, crumbs }: { styles: Styles; crumbs: Crumb[] }) {
  return (
    <View style={styles.bcBar}>
      {crumbs.map((c, i) => (
        <View key={`${c.label}-${i}`} style={styles.bcItem}>
          {i > 0 ? <Text style={styles.bcSep}>›</Text> : null}
          <Text
            onPress={c.onPress}
            style={[styles.bcCrumb, c.onPress ? styles.bcLink : styles.bcCurrent]}
            numberOfLines={1}>
            {c.label}
          </Text>
        </View>
      ))}
    </View>
  );
}

/**
 * Sort + S/M/L, the right half of the control strip. Wide: the sort fields as chips (one tap,
 * every option visible) with the ↑/↓ toggle. Compact: one dropdown chip naming the current sort,
 * because six chips plus a toggle plus three size chips is wider than a phone, and a chip row that
 * scrolls sideways inside a page that scrolls down is the interaction people complained about.
 */
function SortControls({
  styles,
  compact,
  field,
  dir,
  onPick,
  onToggleDir,
  lockedSorts,
  fill,
}: {
  styles: Styles;
  compact: boolean;
  /** Fill its cell, as wide as a filter dropdown (the foot of the phone's sheet). */
  fill?: boolean;
  field: QuerySort;
  dir: SortDir;
  /** Sort fields the host has locked — rendered visibly locked, routed to the upsell on tap. */
  lockedSorts?: QuerySort[];
  onPick: (field: QuerySort) => void;
  onToggleDir: () => void;
}) {
  const current = SORT_OPTIONS.find((o) => o.field === field)?.label ?? 'Relevance';
  return (
    <View style={[styles.controlsEnd, fill && styles.sortFill]}>
      {compact ? (
        // A column wrapper, so a filled pill stretches across its cell beside the direction arrow.
        <View style={fill ? styles.sortFillCell : undefined}>
          <PickerMenu
            styles={styles}
            label="Sort"
            title="Sort by"
            summary={current}
            fill={fill}
            items={SORT_OPTIONS.map((o) => ({
              key: o.field,
              label: o.label,
              locked: lockedSorts?.includes(o.field),
            }))}
            selected={[field]}
            onToggle={(key) => onPick(key as QuerySort)}
            closeOnPick
          />
        </View>
      ) : (
        <View style={styles.chipRowInline}>
          {SORT_OPTIONS.map((o) => {
            const on = o.field === field;
            // Locked fields stay VISIBLE (hiding them makes the plan difference invisible, and the
            // chip is the natural place to discover it) but read as locked and route to the upsell.
            const lock = lockedSorts?.includes(o.field);
            return (
              <Pressable
                key={o.field}
                onPress={() => onPick(o.field)}
                style={[styles.chip, on && styles.chipOn, lock && styles.chipLocked]}
                aria-disabled={lock}
                accessibilityLabel={lock ? `${o.label} (not included on your plan)` : o.label}>
                <Text style={[styles.chipText, on && styles.chipTextOn, lock && styles.chipTextLocked]} numberOfLines={1}>
                  {lock ? `${o.label} ⋯` : o.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      )}
      {field !== 'relevance' ? (
        <Pressable onPress={onToggleDir} style={styles.sortDir} accessibilityLabel="Toggle sort direction">
          <Text style={styles.sortDirText}>{dir === 'asc' ? '↑' : '↓'}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/**
 * A DROPDOWN CHIP. Reads "Label · Summary ▾" and opens a sheet listing the values, each a row
 * with a check; multi-select toggles rows and stays open, single-select (closeOnPick) picks and
 * closes. Used for every facet on a compact screen, for long facets (Set) on any screen, and for
 * Sort when compact. A Modal rather than a popover because RN has no popover and the sheet is the
 * same on all three platforms; it is dismissed by the backdrop, Done, or the hardware back.
 */
function PickerMenu({
  styles,
  label,
  title,
  summary,
  items,
  selected,
  onToggle,
  closeOnPick,
  onClear,
  fill,
}: {
  styles: Styles;
  label: string;
  title?: string;
  /** What the chip shows after the label; the count when several are picked. */
  summary?: string;
  items: { key: string; label: string; locked?: boolean }[];
  selected: string[];
  onToggle: (key: string) => void;
  closeOnPick?: boolean;
  onClear?: () => void;
  /** Fill its grid cell, the value cut to fit and the ▾ always showing (the phone's filter grid). */
  fill?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const n = selected.length;
  const active = closeOnPick ? false : n > 0;
  const text = summary ?? (n === 0 ? '' : n === 1 ? items.find((i) => i.key === selected[0])?.label ?? selected[0] : `${n}`);
  return (
    <>
      <Pressable
        onPress={() => setOpen(true)}
        style={[styles.facetToggle, fill && styles.facetFill, active && styles.facetToggleOn]}
        role="button"
        accessibilityLabel={`${label}${text ? `: ${text}` : ''}`}>
        {fill ? (
          <>
            <Text
              style={[styles.facetToggleText, styles.facetFillText, active && styles.facetToggleTextOn]}
              numberOfLines={1}>
              {label}
              {text ? ` · ${text}` : ''}
            </Text>
            <Text style={[styles.facetToggleText, active && styles.facetToggleTextOn]}>▾</Text>
          </>
        ) : (
          <Text style={[styles.facetToggleText, active && styles.facetToggleTextOn]} numberOfLines={1}>
            {label}
            {text ? ` · ${text}` : ''}
            {' ▾'}
          </Text>
        )}
      </Pressable>
      {open ? (
        <Modal visible transparent animationType="fade" onRequestClose={() => setOpen(false)}>
          <Pressable style={styles.menuBackdrop} onPress={() => setOpen(false)}>
            <Pressable style={styles.menuSheet} onPress={() => {}}>
              <View style={styles.menuHead}>
                <Text style={styles.menuTitle}>{title ?? label}</Text>
                {onClear && n > 0 ? (
                  <Pressable onPress={onClear} hitSlop={8}>
                    <Text style={styles.clear}>Clear</Text>
                  </Pressable>
                ) : null}
              </View>
              <ScrollView style={styles.menuList} keyboardShouldPersistTaps="handled">
                {items.map((it) => {
                  const on = selected.includes(it.key);
                  return (
                    <Pressable
                      key={it.key}
                      onPress={() => {
                        onToggle(it.key);
                        if (closeOnPick) setOpen(false);
                      }}
                      style={[styles.menuItem, on && styles.menuItemOn]}
                      role={closeOnPick ? 'radio' : 'checkbox'}
                      aria-checked={on} aria-disabled={it.locked}>
                      <Text style={[styles.menuItemText, on && styles.menuItemTextOn, it.locked && styles.chipTextLocked]} numberOfLines={1}>
                        {it.locked ? `${it.label} ⋯` : it.label}
                      </Text>
                      <Text style={[styles.menuCheck, on && styles.menuItemTextOn]}>{on ? '✓' : ''}</Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
              {!closeOnPick ? (
                <Pressable onPress={() => setOpen(false)} style={styles.menuDone}>
                  <Text style={styles.menuDoneText}>Done</Text>
                </Pressable>
              ) : null}
            </Pressable>
          </Pressable>
        </Modal>
      ) : null}
    </>
  );
}

/**
 * The S / M / L control. Extracted because it now rides TWO rows: the sort bar at card level, and
 * the slim taxonomy bar at series/set level — one component so the two can never drift apart.
 * Session-sticky; L pulls the 640px thumb.
 */
function SizeChips({
  theme,
  size,
  onPickSize,
}: {
  theme: BrowseTheme;
  size: CardSize;
  onPickSize: (size: CardSize) => void;
}) {
  return (
    <Segmented<CardSize>
      theme={theme}
      label="Card size"
      value={size}
      onChange={onPickSize}
      options={SIZE_OPTIONS.map((o) => ({ value: o.size, label: o.label, a11y: o.a11y }))}
    />
  );
}

/**
 * The Collection chip — one tap cycles All → Owned → Missing → All. Shared by the card-level
 * filter bar and the taxonomy bar, so the label and the cycle can never disagree between them.
 */
function CollectionChip({
  styles,
  onCycle,
  state,
  fill,
}: {
  styles: Styles;
  onCycle: () => void;
  /** true = owned only, false = missing only, null = everything. */
  state: boolean | null;
  /** Fill its grid cell (the phone's filter grid). */
  fill?: boolean;
}) {
  return (
    <Pressable
      onPress={onCycle}
      style={[styles.facetToggle, fill && styles.facetFill, state != null && styles.facetToggleOn]}
      accessibilityLabel={
        state === true ? 'Showing cards you own' : state === false ? 'Showing cards you are missing' : 'Collection filter'
      }>
      <Text style={[styles.facetToggleText, state != null && styles.facetToggleTextOn]} numberOfLines={1}>
        {state === true ? '✓ Owned' : state === false ? '◇ Missing' : 'Collection'}
      </Text>
    </Pressable>
  );
}

/**
 * The top shelf's one line of context ("33 series"). It used to be a bar holding Collection and
 * Size too; Size moved to the group row and Collection under Sort & filter (owner, 2026-11-03).
 *
 * Tapping Collection from a shelf injects `have:` into the query, which turns the view into a card
 * search across the whole catalogue. That IS the intent: "show me my cards", answered immediately
 * rather than after picking a series and a set.
 */
function TaxonomyBar({ styles, lead }: { styles: Styles; lead?: string }) {
  if (!lead) return null;
  return (
    <Text style={styles.meta} numberOfLines={1}>
      {lead}
    </Text>
  );
}

interface FacetOption {
  facet: Facet;
  values: string[];
}

/**
 * The control strip and the filter panel under it.
 *
 * Collapsed it is one wrapping row: the Filters toggle (with the active count), Color,
 * Collection, whatever the host puts in `children` (Select multiple), a spacer, and `trailing`
 * (Sort + size). Open, the facets flow in a wrapping row of GROUPS rather than one horizontally
 * scrolling row per facet: a facet with up to INLINE_FACET_MAX values shows its chips inline
 * after its label, a longer one (Set, on a big series) is a dropdown chip, and on a compact screen
 * every facet is a dropdown so the panel is two rows at most. Nothing scrolls sideways any more.
 */
function FacetBar({
  styles,
  compact,
  options,
  selection,
  activeCount,
  open,
  onToggleOpen,
  onToggleValue,
  onClear,
  onColorSearch,
  colorActive,
  onCycleOwned,
  ownedState,
  alwaysToggle,
  pinned,
  trailing,
  children,
}: {
  styles: Styles;
  compact: boolean;
  options: FacetOption[];
  selection: FacetSelection;
  activeCount: number;
  open: boolean;
  onToggleOpen: () => void;
  onToggleValue: (key: string, value: string) => void;
  onClear: () => void;
  /** When set, a "Color" chip joins the filter row (opens the tri-color picker). */
  onColorSearch?: () => void;
  /** True while an injected color result set is what's on screen (chip lights up). */
  colorActive?: boolean;
  /** When set, a Collection chip joins the row and cycles All / Missing / Owned on tap. */
  onCycleOwned?: () => void;
  /** Current collection filter: true=owned, false=missing, null=all (drives the chip label). */
  ownedState?: boolean | null;
  /** Show the Filters toggle even before any options are known (a shelf works its options out
   *  only once it opens). */
  alwaysToggle?: boolean;
  /** Always open, the Filters toggle shown as a plain heading (the phone's Sort & filter sheet). */
  pinned?: boolean;
  /** The right end of the strip (Sort + size). */
  trailing?: ReactNode;
  /** Extra left-side controls. */
  children?: ReactNode;
}) {
  // Collection is a filter like the rest, so it lives inside the Filters panel, never loose on the
  // row (owner, 2026-11-03), and its state counts toward the Filters badge.
  const ownedOn = onCycleOwned && ownedState != null ? 1 : 0;
  const hasFacets = options.length > 0 || !!onCycleOwned || !!alwaysToggle;
  const badge = activeCount + ownedOn;
  return (
    <View style={styles.facetBar}>
      <View style={styles.controlsRow}>
        {hasFacets && pinned ? (
          <Text style={styles.sheetHeading}>
            Filters
            {badge > 0 ? ` · ${badge}` : ''}
          </Text>
        ) : hasFacets ? (
          <Pressable onPress={onToggleOpen} style={[styles.facetToggle, badge > 0 && styles.facetToggleOn]}>
            <Text style={[styles.facetToggleText, badge > 0 && styles.facetToggleTextOn]}>
              {open ? '▾ Filters' : '▸ Filters'}
              {badge > 0 ? ` · ${badge}` : ''}
            </Text>
          </Pressable>
        ) : null}
        {activeCount > 0 ? (
          <Pressable onPress={onClear} hitSlop={8}>
            <Text style={styles.clear}>Clear</Text>
          </Pressable>
        ) : null}
        {onColorSearch ? (
          <Pressable onPress={onColorSearch} style={[styles.facetToggle, colorActive && styles.facetToggleOn]}>
            <Text style={[styles.facetToggleText, colorActive && styles.facetToggleTextOn]}>Color</Text>
          </Pressable>
        ) : null}
        {children}
        <View style={styles.controlsSpacer} />
        {trailing}
      </View>
      {open && hasFacets ? (
        // ON A PHONE, AN EVEN GRID: two dropdowns a row, each the same width, a picked value cut to
        // fit with an ellipsis. Picking one never reflows the rest (owner's screenshot, 2026-11-03:
        // "Type · Pokemon" grew and pushed Evolution onto a line of its own).
        <View style={compact ? styles.facetGrid : styles.facetFlow}>
          {onCycleOwned ? (
            <View style={compact ? styles.facetCell : undefined}>
              <CollectionChip styles={styles} onCycle={onCycleOwned} state={ownedState ?? null} fill={compact} />
            </View>
          ) : null}
          {options.map(({ facet, values }) => {
            const picked = selection[facet.key] ?? [];
            if (compact || values.length > INLINE_FACET_MAX) {
              const menu = (
                <PickerMenu
                  key={facet.key}
                  styles={styles}
                  label={facet.label}
                  items={values.map((v) => ({ key: v, label: v }))}
                  selected={picked}
                  onToggle={(v) => onToggleValue(facet.key, v)}
                  onClear={() => picked.forEach((v) => onToggleValue(facet.key, v))}
                  fill={compact}
                />
              );
              return compact ? (
                <View key={facet.key} style={styles.facetCell}>
                  {menu}
                </View>
              ) : (
                menu
              );
            }
            return (
              <View key={facet.key} style={styles.facetInline}>
                <Text style={styles.facetLabel}>{facet.label}</Text>
                {values.map((v) => {
                  const on = picked.includes(v);
                  return (
                    <Pressable
                      key={v}
                      onPress={() => onToggleValue(facet.key, v)}
                      style={[styles.chip, on && styles.chipOn]}>
                      <Text style={[styles.chipText, on && styles.chipTextOn]} numberOfLines={1}>
                        {v}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

/**
 * THE PHONE'S SORT & FILTER SHEET (owner, 2026-11-03: "display in a pop up modal instead of
 * expanding below... cover the top space and can still see the card grid as they are filtered").
 * It drops from the top edge over the header and search box, as tall as its rows and never more
 * than two thirds of the screen, and leaves the grid under it in sight and undimmed: each pick
 * refilters the grid behind it. A tap below the sheet, Done, or the hardware back shuts it. It
 * slides in under the state step; Reduce Motion shows it in place.
 */
/**
 * BINDER-PAGE RESULTS: THE THREE SIZES, CHOSEN TOGETHER (michi, 2026-11-11: "find an appropriate
 * dynamic scaling and grid layout that minimizes [empty space], for each S|M|L setting").
 *
 * For the free area (W x H) every layout of A pages across and R rows is sized to the largest card
 * that fits, and scored by how much of the area its pages fill. S, M and L are then picked as ONE
 * trio: the cards strictly growing S < M < L (each at least 12% bigger, so the three settings look
 * different), maximising the three fills while staying near each size's preferred card (S 50,
 * M 80, L 125 px). Swept over 3,219 window sizes (360-2560 wide, 600-1440 tall): average empty
 * space S 12% / M 12% / L 11% (it was 86% with S overflowing, 28%, 32%), the three sizes distinct
 * in 91% of windows. When no trio exists (a tiny window) each size takes its own best layout.
 */
const PAGED_PREF = { S: 50, M: 80, L: 125 } as const;

/**
 * THE EDITOR'S CARD SIZES ON THE RESULT PAGES (michi, 2026-11-11: "the browse kit SML sizes are too
 * small on the /browse screen ... the same size they are displayed in a /binder editor browse kit").
 * The editor's card dock shows S 142, M 218, L ~300 px cards, and the pages aim for exactly those.
 * The owner's rule for fitting them to a window:
 *   - a card may shrink by up to 20% when that keeps the pages inside the window, or fits another
 *     row or column of pages, choosing whatever leaves the least empty space;
 *   - when even that does not fit, one row of pages at the full size, and the pages scroll.
 * Returns null when one page cannot fit across at 80% of the S size (a phone): the caller keeps
 * the fit-everything trio (pagedLayouts) there.
 */
const PAGED_TARGET = { S: 142, M: 218, L: 300 } as const;
const PAGED_SHRINK = 0.8;
function pagedLayoutAt(
  W: number,
  H: number,
  geo: { gap: number; chrome: number; pageH: (c: number) => number; cardFromH: (h: number) => number },
  z: 'S' | 'M' | 'L',
): PagedLayout | null {
  const T = PAGED_TARGET[z];
  const fitW = (across: number) => Math.floor(((W - (across - 1) * geo.gap) / across - geo.chrome) / 3);
  if (fitW(1) < Math.ceil(PAGED_TARGET.S * PAGED_SHRINK)) return null;
  const min = Math.ceil(T * PAGED_SHRINK);
  let best: (PagedLayout & { sc: number }) | null = null;
  for (let across = 1; across <= 12; across += 1) {
    for (let rows = 1; rows <= 4; rows += 1) {
      const card = Math.min(T, fitW(across), geo.cardFromH((H - (rows - 1) * geo.gap) / rows));
      if (card < min) continue;
      const sw = across * (3 * card + geo.chrome) + (across - 1) * geo.gap;
      const sh = rows * geo.pageH(card) + (rows - 1) * geo.gap;
      const fill = (sw * sh) / (W * H);
      // Empty space counts most; each step of shrinking costs a little, so a full-size card wins a tie.
      const sc = fill - 0.8 * (1 - card / T);
      if (!best || sc > best.sc) best = { across, rows, card, fill, sc };
    }
  }
  if (best) return { across: best.across, rows: best.rows, card: best.card, fill: best.fill };
  // Nothing fits the window: one row, as many full-size pages across as fit, and the pages scroll.
  let across = 1;
  while (fitW(across + 1) >= T) across += 1;
  const card = Math.min(T, fitW(across)); // never wider than the window
  return { across, rows: 1, card, fill: 1 };
}
type PagedLayout = { across: number; rows: number; card: number; fill: number };
const pagedCache = new Map<string, Record<'S' | 'M' | 'L', PagedLayout>>();
function pagedLayouts(
  W: number,
  H: number,
  geo: { gap: number; chrome: number; pageH: (c: number) => number; cardFromH: (h: number) => number },
): Record<'S' | 'M' | 'L', PagedLayout> {
  const key = `${Math.round(W)}x${Math.round(H)}`;
  const hit = pagedCache.get(key);
  if (hit) return hit;
  const all: PagedLayout[] = [];
  for (let across = 1; across <= 16; across += 1) {
    for (let rows = 1; rows <= 5; rows += 1) {
      const card = Math.floor(Math.min(((W - (across - 1) * geo.gap) / across - geo.chrome) / 3, geo.cardFromH((H - (rows - 1) * geo.gap) / rows)));
      if (card < 34) continue;
      const sw = across * (3 * card + geo.chrome) + (across - 1) * geo.gap;
      const sh = rows * geo.pageH(card) + (rows - 1) * geo.gap;
      if (sw > W + 1 || sh > H + 1) continue;
      all.push({ across, rows, card, fill: (sw * sh) / (W * H) });
    }
  }
  // Only layouts no other beats on both card size and fill are worth offering.
  const opts = all.filter((o) => !all.some((p) => p !== o && p.card >= o.card && p.fill >= o.fill && (p.card > o.card || p.fill > o.fill)));
  const near = (o: PagedLayout, z: 'S' | 'M' | 'L') => Math.abs(Math.log(o.card / PAGED_PREF[z]));
  let best: { sc: number; S: PagedLayout; M: PagedLayout; L: PagedLayout } | null = null;
  for (const a of opts)
    for (const b of opts) {
      if (b.card < a.card * 1.12) continue;
      for (const c of opts) {
        if (c.card < b.card * 1.12) continue;
        const sc = a.fill + b.fill + c.fill - 0.15 * (near(a, 'S') + near(b, 'M') + near(c, 'L'));
        if (!best || sc > best.sc) best = { sc, S: a, M: b, L: c };
      }
    }
  const solo = (z: 'S' | 'M' | 'L') =>
    opts.reduce<PagedLayout | null>((t, o) => (!t || o.fill - 0.4 * near(o, z) > t.fill - 0.4 * near(t, z) ? o : t), null) ?? { across: 1, rows: 1, card: 56, fill: 0 };
  const out = best ? { S: best.S, M: best.M, L: best.L } : { S: solo('S'), M: solo('M'), L: solo('L') };
  if (pagedCache.size > 400) pagedCache.clear();
  pagedCache.set(key, out);
  return out;
}

/** The widest the Filters sheet gets inside a wide browser; centred in it. */
const SHEET_MAX_W = 720;
function FilterSheet({
  styles,
  frame,
  topInset,
  onClose,
  renderDone,
  sort,
  children,
}: {
  styles: Styles;
  /** The browser's box in the window: the sheet stays inside it, centred. Null = the whole window. */
  frame?: { x: number; w: number } | null;
  topInset: number;
  onClose: () => void;
  renderDone?: (close: () => void) => ReactNode;
  /** The sort control, at the foot beside Done (owner, 2026-11-03: sort is the last thing set). */
  sort?: ReactNode;
  children: ReactNode;
}) {
  const { height } = useWindowDimensions();
  const drop = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    let live = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .catch(() => false)
      .then((reduce) => {
        if (!live) return;
        if (reduce) drop.setValue(1);
        else Animated.timing(drop, { toValue: 1, duration: 260, useNativeDriver: Platform.OS !== 'web' }).start();
      });
    return () => {
      live = false;
    };
  }, [drop]);
  return (
    <Modal visible transparent animationType="none" statusBarTranslucent onRequestClose={onClose}>
      <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel="Close sort and filter" />
      <Animated.View
        style={[
          styles.sheet,
          frame ? { left: frame.x + Math.max(0, (frame.w - Math.min(frame.w, SHEET_MAX_W)) / 2), right: undefined, width: Math.min(frame.w, SHEET_MAX_W) } : null,
          {
            maxHeight: Math.round(height * 0.66),
            paddingTop: topInset + 12,
            opacity: drop,
            transform: [{ translateY: drop.interpolate({ inputRange: [0, 1], outputRange: [-40, 0] }) }],
          },
        ]}>
        {/* No title: the Filters heading inside names the sheet, and the button that opened it
            already said Sort & filter. */}
        <ScrollView style={styles.sheetBody} contentContainerStyle={styles.sheetContent} keyboardShouldPersistTaps="handled">
          {children}
        </ScrollView>
        {/* Two cells, the filter grid's columns: Sort exactly as wide as a dropdown above it. */}
        <View style={styles.facetGrid}>
          <View style={[styles.facetCell, styles.sheetFootCell]}>{sort}</View>
          <View style={[styles.facetCell, styles.sheetFootCell, styles.sheetFootEnd]}>
            {renderDone ? (
              renderDone(onClose)
            ) : (
              <Pressable onPress={onClose} hitSlop={8} role="button" style={[styles.selectBtn, styles.sheetDone]}>
                <Text style={styles.selectBtnText}>Done</Text>
              </Pressable>
            )}
          </View>
        </View>
      </Animated.View>
    </Modal>
  );
}

/**
 * A HALO THAT SWELLS EVERY NOW AND THEN. Opacity and transform only, so it runs on the native
 * driver and never touches layout; three pulses on arrival, then one every half minute or so,
 * which is often enough to catch the eye and rare enough not to nag. Off under reduced motion.
 */
function Glow({ children, styles, delay = 0 }: { children: ReactNode; styles: ReturnType<typeof makeStyles>; delay?: number }) {
  const pulse = useRef(new Animated.Value(0)).current;
  const [reduceMotion, setReduceMotion] = useState(false);
  useEffect(() => {
    let active = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((on) => active && setReduceMotion(on))
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    if (reduceMotion) return;
    const one = () =>
      Animated.sequence([
        Animated.timing(pulse, { isInteraction: false, toValue: 1, duration: 1500, useNativeDriver: true }),
        Animated.timing(pulse, { isInteraction: false, toValue: 0, duration: 0, useNativeDriver: true }),
      ]);
    const anim = Animated.sequence([
      loopPause(delay),
      Animated.loop(Animated.sequence([one(), loopPause(2200)]), { iterations: 3 }),
      Animated.loop(Animated.sequence([loopPause(28000), one()])),
    ]);
    anim.start();
    return () => {
      anim.stop();
      pulse.setValue(0);
    };
  }, [pulse, reduceMotion, delay]);
  return (
    <View style={styles.glowWrap}>
      <Animated.View
        pointerEvents="none"
        style={[
          styles.glowHalo,
          {
            opacity: pulse.interpolate({ inputRange: [0, 0.25, 1], outputRange: [0, 0.45, 0] }),
            transform: [{ scale: pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 1.18] }) }],
          },
        ]}
      />
      {children}
    </View>
  );
}

/** A host's lip under a chip or toggle (theme `lip`), or nothing. */
const lipEdge = (t: BrowseTheme, on = false) =>
  t.lip ? { borderBottomWidth: 3, borderBottomColor: (on && t.lipOn) || t.lip } : null;

function makeStyles(t: BrowseTheme, taxTileHeight: number) {
  const tileShadow = t.flatTiles ? {} : baseTileShadow;
  return StyleSheet.create({
    browser: { flex: 1 },
    // The list must claim the remaining sheet height (sibling of the fixed-height controls)
    // so it gets a bounded, scrollable viewport instead of growing to full content height.
    list: { flex: 1 },
    analyticsContent: { padding: 12 },
    tabRow: { flexDirection: 'row', gap: 6 },
    tab: { paddingHorizontal: 14, paddingVertical: 6, borderRadius: 8 },
    tabOn: { backgroundColor: t.selected },
    tabText: { fontSize: 13, fontWeight: '700', color: t.subtext },
    tabTextOn: { color: t.text },
    // analyticsLocked spotlight: accent ring + accent label on the inactive Analytics tab.
    tabSpotlight: { borderWidth: 1, borderColor: t.link },
    tabTextSpotlight: { color: t.link },
    controls: { gap: 6, paddingBottom: 8 },
    sectionLabel: {
      fontSize: 12,
      fontWeight: '700',
      color: t.subtext,
      textTransform: 'uppercase',
      letterSpacing: 0.5,
      marginTop: 4,
    },
    search: {
      borderWidth: t.searchFill ? 0 : 1,
      borderColor: t.border,
      borderRadius: 8,
      paddingHorizontal: 10,
      paddingVertical: 7,
      fontSize: 14,
      color: t.searchText ?? t.text,
      ...(t.searchFill ? { backgroundColor: t.searchFill } : null),
      ...(t.searchFont ? { fontFamily: t.searchFont } : null),
    },
    searchCompact: { fontSize: 16 },
    searchRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    // The thumb dock (dock): a bar at the browser's foot, over the results' end.
    dock: { gap: 6, paddingTop: 8, paddingBottom: 8, paddingHorizontal: 8, borderTopWidth: 1, borderTopColor: t.border, backgroundColor: t.background },
    dockRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    // A button whose action is still running (themeSearchBusy): dimmed and not pressable.
    busyBtn: { opacity: 0.6 },
    // No results that explain (explainEmpty).
    emptyExplain: { alignItems: 'center', gap: 10, paddingHorizontal: 16 },
    emptyTerms: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 6 },
    emptyTerm: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999, borderWidth: 1, borderColor: t.border, backgroundColor: t.panel },
    emptyTermText: { fontSize: 13, color: t.text, fontWeight: '600' },
    emptyHint: { fontSize: 13, color: t.faint, textAlign: 'center', maxWidth: 420 },
    // Results as binder pages (resultsAsPages).
    pagedContent: { alignItems: 'center', justifyContent: 'center', flexGrow: 1, gap: 6, paddingVertical: 6 },
    pagedContentTop: { justifyContent: 'flex-start' },
    // An empty pocket on a page with fewer than nine results: a faint dashed sleeve, as tall as a
    // card, with the name line's room under it, so the row is as tall as one with cards.
    pocketEmptyCell: { marginBottom: CARD_LABEL_H + ROW_GAP },
    pocketEmpty: { borderRadius: 6, borderWidth: 1, borderStyle: 'dashed', borderColor: t.border },

    pagedRow: { flexDirection: 'row', alignItems: 'flex-start' },
    pageRowOfThree: { flexDirection: 'row', gap: 4 },
    pageSpread: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'flex-start' },
    pagedStage: { flexDirection: 'row', alignItems: 'stretch', justifyContent: 'center' },
    pagedSide: { width: 36, alignItems: 'center', justifyContent: 'center' },
    pagedSideText: { fontSize: 40, color: t.text, lineHeight: 44 },
    pageTabsRow: { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', gap: 8, minHeight: 28 },
    pagedCountSmall: { fontSize: 12, color: t.faint, paddingBottom: 6 },
    pocket: { overflow: 'hidden' },
    binderPage: { gap: 0, padding: 4, paddingBottom: 0, borderRadius: 8, borderWidth: 1, borderColor: t.border, backgroundColor: t.panel, shadowColor: '#000', shadowOpacity: 0.08, shadowRadius: 10, shadowOffset: { width: 0, height: 2 } },
    // Divider tabs on the page's top edge, like a binder's index tabs.
    pageTabs: { flexDirection: 'row', flexWrap: 'wrap', gap: 4, paddingHorizontal: 10, marginBottom: -1 },
    pageTab: { maxWidth: 170, paddingHorizontal: 10, paddingVertical: 5, borderTopLeftRadius: 8, borderTopRightRadius: 8 },
    pageTabText: { fontSize: 12, fontWeight: '700', color: '#222' },
    pagedNav: { flexDirection: 'row', alignItems: 'center', gap: 14 },
    pagedTurn: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: t.border, backgroundColor: t.panel },
    pagedTurnOff: { opacity: 0.35 },
    pagedTurnText: { fontSize: 22, color: t.text, marginTop: -2 },
    pagedCount: { fontSize: 13, color: t.text, fontWeight: '600' },
    dockBtn: { flexGrow: 1, flexBasis: 'auto', minWidth: 0, paddingHorizontal: 8, alignItems: 'center', justifyContent: 'center' },
    // Language, size, then Sort & filter at the far end; wraps rather than scrolls on a narrow embed.
    // ONE LINE, ALWAYS (owner, 2026-11-03): language, size and Sort & filter never wrap; at a
    // squeeze Sort & filter gives up width and cuts its label, so the row keeps its height.
    // With a host touch height (theme.controlHeight) the taller groups no longer share a phone's line
    // with Sort & filter, which was squeezed to a sliver: the row wraps instead, and Sort & filter keeps
    // its whole label on the next line (michi MIC-017, 2026-11-08).
    groupRow: { flexDirection: 'row', alignItems: 'center', gap: 6, ...(t.controlHeight ? { flexWrap: 'wrap' as const, rowGap: 8 } : null) },
    sortFilterBtn: t.controlHeight
      ? { minHeight: t.controlHeight, justifyContent: 'center' as const, flexShrink: 0 }
      : { flexShrink: 1, minWidth: 0 },
    // The phone's Sort & filter sheet (see FilterSheet).
    sheet: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      backgroundColor: t.background,
      borderBottomLeftRadius: 18,
      borderBottomRightRadius: 18,
      borderBottomWidth: 1,
      borderColor: t.border,
      paddingHorizontal: 16,
      paddingBottom: 12,
      gap: 8,
      ...baseTileShadow,
    },
    sheetFootCell: { flexDirection: 'row', alignItems: 'center' },
    sheetFootEnd: { justifyContent: 'flex-end' },
    // Done stands as tall as the Sort pill beside it, so the foot reads as one row of buttons.
    sheetDone: { paddingVertical: 6, paddingHorizontal: 18 },
    sheetBody: { flexGrow: 0, flexShrink: 1 },
    sheetContent: { gap: 8 },
    sheetHeading: { fontSize: 12, fontWeight: '700', color: t.subtext, textTransform: 'uppercase', letterSpacing: 0.5 },
    // minWidth 0: a TextInput's placeholder sets its minimum width on the web, so a wide hint (a
    // host's pixel face) would push the EN/JP and help buttons off the row.
    searchFlex: { flex: 1, minWidth: 0 },
    // Compact (phone-width) search: input on its own line, controls beneath it.
    searchCol: { gap: 6 },
    searchFull: { width: '100%' },
    // Controls line. The hint takes the slack so EN/JP + ★ + ? sit flush right, which keeps the
    // tap targets where the thumb already is rather than centred under the input.
    searchTools: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    searchToolsInline: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    searchHint: { flex: 1, fontSize: 11, color: t.faint, flexShrink: 1 },
    // search-source badge (on-device / loading / — later — server)
    modeBadge: { flexDirection: 'row', alignItems: 'center', gap: 5 },
    modeDot: { width: 7, height: 7, borderRadius: 4 },
    modeDotLoading: { backgroundColor: t.faint },
    modeText: { fontSize: 11, color: t.faint, flexShrink: 1 },
    // tqdm-style catalog-load bar under the badge
    progressTrack: {
      height: 3,
      marginTop: 3,
      borderRadius: 2,
      backgroundColor: t.imagePlaceholder,
      overflow: 'hidden',
    },
    progressFill: { height: '100%', borderRadius: 2, backgroundColor: t.accent },
    pocketSimilar: {
      borderWidth: 1,
      borderColor: t.link,
      backgroundColor: t.selected,
      borderRadius: 8,
      paddingHorizontal: 10,
      paddingVertical: 6,
    },
    pocketSimilarText: { fontSize: 12, fontWeight: '600', color: t.link },
    similarRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 8 },
    similarBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      minHeight: t.controlHeight ?? 32,
      paddingHorizontal: 12,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: t.border,
    },
    similarBtnOn: { borderColor: t.accent, backgroundColor: t.accent },
    similarKnob: { width: 14, height: 14, borderRadius: 7, borderWidth: 2, borderColor: t.subtext },
    similarKnobOn: { borderColor: t.accentText, backgroundColor: t.accentText },
    similarText: { fontSize: t.controlHeight ? 15 : 13, fontWeight: '700', color: t.subtext },
    similarTextOn: { color: t.accentText },
    similarAlso: { flex: 1, minWidth: 160, fontSize: 13, color: t.subtext },
    // With a host touch height (theme.controlHeight) the save and help buttons are that tall too.
    helpBtn: {
      width: t.controlHeight ?? 30,
      height: t.controlHeight ?? 30,
      borderRadius: (t.controlHeight ?? 30) / 2,
      borderWidth: 1,
      borderColor: t.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    helpBtnOn: { backgroundColor: t.accent, borderColor: t.accent },
    helpBtnText: { fontSize: 14, fontWeight: '700', color: t.subtext },
    helpBtnTextOn: { color: t.accentText },
    // Tri-Color Search — prominent, above the search box, with an oscillating "NEW!" nudge.
    triColorRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 2 },
    wideHeaderRow: { flexWrap: 'wrap', rowGap: 8 },
    foldHandle: {
      alignSelf: 'center',
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      minHeight: t.controlHeight ?? 36,
      paddingHorizontal: 16,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: t.border,
    },
    foldHandleText: { fontSize: t.controlHeight ? 15 : 14, fontWeight: '700', color: t.accent },
    foldDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: t.accent },
    // As thin as a control can be and still be tapped: the strip is 18 tall, the hit area grows by hitSlop.
    foldLine: { flexDirection: 'row', alignItems: 'center', gap: 8, height: 18 },
    foldRule: { flex: 1, height: 1, backgroundColor: t.border },
    foldChevron: { width: 26, height: 16, borderRadius: 8, borderWidth: 1, borderColor: t.border, alignItems: 'center', justifyContent: 'center', backgroundColor: t.panel },
    foldChevronText: { fontSize: 12, lineHeight: 14, color: t.subtext },
    // While folded with filters on: a dot on the chevron, so a folded header never hides them.
    foldDotOn: { position: 'absolute', top: -3, right: -3, width: 8, height: 8, borderRadius: 4, backgroundColor: t.accent },
    triColorBtn: {
      backgroundColor: t.accent,
      borderRadius: 9,
      paddingHorizontal: 14,
      paddingVertical: 8,
      ...tileShadow,
      ...(t.controlHeight ? { minHeight: t.controlHeight, justifyContent: 'center' as const, paddingVertical: 0 } : null),
    },
    triColorBtnText: { fontSize: t.controlHeight ? 15 : 14, fontWeight: '800', letterSpacing: 0.3, color: t.accentText },
    // The tight header (narrow browser, no host touch height): see `tightHeader`.
    headerRowTight: { gap: 6 },
    triColorBtnTight: { paddingHorizontal: 10, paddingVertical: 0, minHeight: 36, justifyContent: 'center' },
    triColorBtnTextTight: { fontSize: 13, letterSpacing: 0 },
    facetToggleTight: { paddingHorizontal: 9, paddingVertical: 0, minHeight: 36, justifyContent: 'center', flexShrink: 0 },
    caretTight: { fontSize: 9 },
    newNudge: { flexDirection: 'row', alignItems: 'center', gap: 3 },
    // The glow: a ring the button's own colour, sitting outside it, that swells and fades every
    // so often — light coming off the button rather than the button changing size.
    glowWrap: { position: 'relative' },
    glowHalo: { position: 'absolute', top: -4, right: -4, bottom: -4, left: -4, borderRadius: 13, backgroundColor: t.accent },
    newArrow: { fontSize: 18, fontWeight: '900', color: t.link, lineHeight: 20 },
    newText: { fontSize: 13, fontWeight: '900', letterSpacing: 0.5, color: t.link },
    // search manual panel
    manual: {
      borderWidth: 1,
      borderColor: t.border,
      borderRadius: 10,
      padding: 10,
      gap: 8,
      backgroundColor: t.panel,
    },
    manualHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    manualTitle: { fontSize: 13, fontWeight: '700', color: t.text },
    manualSection: { gap: 3 },
    manualSectionTitle: {
      fontSize: 11,
      fontWeight: '700',
      color: t.subtext,
      textTransform: 'uppercase',
      letterSpacing: 0.4,
    },
    manualRow: { flexDirection: 'row', gap: 8, alignItems: 'flex-start' },
    manualCode: {
      fontFamily: 'monospace',
      fontSize: 12,
      color: t.link,
      minWidth: 118,
    },
    manualDesc: { flex: 1, fontSize: 12, color: t.subtext, lineHeight: 16 },
    metaRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    meta: { fontSize: 12, color: t.subtext, flexShrink: 1 },
    clear: { fontSize: 13, fontWeight: '600', color: t.link },
    // "Similar to" source-card strip (the cards the similarity ran on, clickable)
    similarBar: { gap: 6 },
    similarThumbs: { gap: 6, paddingVertical: 2 },
    similarThumb: { width: 34, aspectRatio: 63 / 88, borderRadius: 4, overflow: 'hidden', backgroundColor: t.imagePlaceholder },
    // facet bar
    facetBar: { gap: 6 },
    facetHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    // Keeps Size pinned right on the taxonomy bar even when the Collection chip is absent
    // (a guest, or a host that supplied no owned ids), where space-between alone would left-align it.
    facetToggle: {
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: t.border,
      ...lipEdge(t),
    },
    facetToggleOn: { borderColor: t.link },
    facetToggleText: { fontSize: 12, fontWeight: '600', color: t.subtext },
    facetToggleTextOn: { color: t.link },
    // The control strip: wraps, with a spacer that pushes Sort + size to the right edge on a wide
    // screen and onto their own line on a narrow one.
    controlsRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
    controlsSpacer: { flexGrow: 1, flexBasis: 0, minWidth: 6 },
    controlsEnd: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    chipRowInline: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
    // The open filter panel: facet groups flow and wrap; each inline group is its label + chips.
    // The phone's filter grid: two equal cells a row (see FacetBar).
    facetGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    facetCell: { flexBasis: '45%', flexGrow: 1, minWidth: 0 },
    facetFill: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 4 },
    facetFillText: { flexShrink: 1 },
    sortFill: { flex: 1, minWidth: 0 },
    sortFillCell: { flex: 1, minWidth: 0 },
    facetFlow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, rowGap: 6 },
    facetInline: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, paddingRight: 8 },
    facetRows: { gap: 4 },
    facetGroup: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    facetLabel: { fontSize: 11, fontWeight: '600', color: t.subtext },
    // The dropdown sheet a PickerMenu opens.
    menuBackdrop: { flex: 1, backgroundColor: t.overlay, alignItems: 'center', justifyContent: 'center', padding: 20 },
    menuSheet: { width: '100%', maxWidth: 360, maxHeight: '80%', borderRadius: 14, backgroundColor: t.background, padding: 10, gap: 6 },
    menuHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 6, paddingTop: 2 },
    menuTitle: { fontSize: 14, fontWeight: '700', color: t.text },
    menuList: { flexGrow: 0 },
    menuItem: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 9, paddingHorizontal: 10, borderRadius: 9 },
    menuItemOn: { backgroundColor: t.imagePlaceholder },
    menuItemText: { fontSize: 13, color: t.text, flexShrink: 1 },
    menuItemTextOn: { color: t.link, fontWeight: '700' },
    menuCheck: { fontSize: 13, fontWeight: '800', color: t.link, width: 18, textAlign: 'right' },
    menuDone: { alignItems: 'center', paddingVertical: 8, borderRadius: 9, backgroundColor: t.accent },
    menuDoneText: { fontSize: 13, fontWeight: '700', color: t.accentText },
    metaEnd: { flexDirection: 'row', alignItems: 'center', gap: 10 },
    metaEndRow: { gap: 6, flexShrink: 0 },
    chipRow: { gap: 6, paddingRight: 8 },
    chip: {
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: t.border,
      maxWidth: 180,
      ...lipEdge(t),
    },
    chipOn: { backgroundColor: t.accent, borderColor: t.accent, ...lipEdge(t, true) },
    chipText: { fontSize: 12, fontWeight: '600', color: t.subtext },
    chipTextOn: { color: t.accentText },
    // A host-locked chip: still readable (the plan difference should be discoverable, not
    // hidden), but visibly not-yours — dashed edge + faded text.
    chipLocked: { borderStyle: 'dashed', borderColor: t.faint, backgroundColor: 'transparent' },
    chipTextLocked: { color: t.faint },
    lockNoticeRow: { paddingHorizontal: 2, paddingBottom: 4 },
    lockNotice: { fontSize: 11, color: t.faint, fontStyle: 'italic' },
    // sort control (field chips + a ↑/↓ direction toggle)
    sortDir: {
      width: 30,
      alignItems: 'center',
      paddingVertical: 4,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: t.link,
      ...lipEdge(t),
    },
    sortDirText: { fontSize: 14, fontWeight: '800', color: t.link },
    // list
    column: { gap: GRID_GAP, justifyContent: 'flex-start' },
    listContent: { paddingBottom: 16 },
    empty: { textAlign: 'center', color: t.subtext, marginTop: 24, fontSize: 13 },
    meterRow: {
      marginHorizontal: 12,
      marginTop: 8,
      marginBottom: 16,
      padding: 14,
      borderRadius: 12,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: t.border,
      backgroundColor: t.panel,
      gap: 4,
    },
    meterCount: { fontSize: 15, fontWeight: '700', color: t.text },
    meterHint: { fontSize: 12, color: t.subtext },
    footer: { paddingTop: 4 },
    addAll: { alignSelf: 'flex-start', minHeight: 44, justifyContent: 'center', paddingHorizontal: 16, marginBottom: 6, borderRadius: 999, borderWidth: 1, borderColor: t.border },
    // In the results row: shrinks before Select and Clear do, so they keep their places.
    addAllInRow: { flexShrink: 1, minHeight: 44, justifyContent: 'center', paddingHorizontal: 10, borderRadius: 999, borderWidth: 1, borderColor: t.border },
    // Two lines at most rather than an ellipsis: on a 320 px phone the count must still show.
    addAllTextInRow: { fontSize: 13, lineHeight: 16, textAlign: 'center' },
    addAllText: { fontSize: 14, fontWeight: '600', color: t.link },
    loadMore: { alignSelf: 'center', marginTop: 8, marginBottom: 4, paddingVertical: 9, paddingHorizontal: 18, borderRadius: 999, borderWidth: 1, borderColor: t.border },
    loadMoreText: { fontSize: 13, fontWeight: '600', color: t.link },
    // series/set grid tiles
    taxTile: {
      height: taxTileHeight,
      marginBottom: ROW_GAP,
      borderWidth: 1,
      borderColor: t.border,
      borderRadius: 10,
      padding: 8,
      gap: 4,
      backgroundColor: t.panel,
      ...tileShadow,
    },
    taxLogoWrap: {
      // Fill the tile's free height so cover art is large (grows if taxTileHeight grows); the name
      // + meta below stay at their intrinsic height.
      flex: 1,
      minHeight: 84,
      borderRadius: 6,
      backgroundColor: t.imagePlaceholder,
      alignItems: 'center',
      justifyContent: 'center',
      overflow: 'hidden',
    },
    taxLogo: { width: '100%', height: '100%' },
    taxInitial: { fontSize: 29, fontWeight: '800', color: t.faint },
    // Series/set tile text — ~33% larger than the dense card labels.
    taxTitle: { fontSize: 16, fontWeight: '700', color: t.text, lineHeight: 20 },
    taxMeta: { fontSize: 13, color: t.subtext, lineHeight: 17 },
    // collection completion overlay on a set/series tile: a % badge on the cover + count + bar
    taxPctBadge: {
      position: 'absolute',
      top: 4,
      right: 4,
      backgroundColor: 'rgba(0,0,0,0.66)',
      borderRadius: 5,
      paddingHorizontal: 5,
      paddingVertical: 1,
    },
    // Release badge, bottom-left of the logo (the completion % sits top-right).
    taxTagBadge: {
      position: 'absolute',
      left: 4,
      bottom: 4,
      maxWidth: '90%',
      borderRadius: 5,
      paddingHorizontal: 5,
      paddingVertical: 2,
      backgroundColor: t.accent,
    },
    taxTagBadgeCountdown: { backgroundColor: t.danger },
    taxTagBadgeText: {
      color: t.accentText,
      fontSize: RELEASE_TAG_FONT_SIZE,
      lineHeight: RELEASE_TAG_LINE_HEIGHT,
      fontWeight: '800',
      letterSpacing: 0.3,
    },
    taxPctBadgeText: { color: '#fff', fontSize: 11, fontWeight: '800', lineHeight: 14 },
    taxCompletion: { fontSize: 12, color: t.subtext, lineHeight: 15, marginTop: 1 },
    taxProgressTrack: {
      height: 4,
      borderRadius: 2,
      backgroundColor: t.imagePlaceholder,
      marginTop: 3,
      overflow: 'hidden',
    },
    taxProgressFill: { height: 4, borderRadius: 2, backgroundColor: '#2e9e5b' },
    // dense card tiles
    cardTile: { marginBottom: ROW_GAP },
    cardTileSelected: { backgroundColor: t.selected, borderRadius: 6 },
    // Keyboard-focus ring (web arrow keys) — outline, not layout: row geometry stays fixed.
    // The arrow-key cursor: the same 3px deep-cyan outline, 2px off the tile, as Tab focus
    // (tcgscan-app's focus pick), so the two never look different. Outline needs no border box.
    cardTileFocused: { borderRadius: 6, outlineWidth: 3, outlineStyle: 'solid', outlineColor: t.link, outlineOffset: 2 } as object,
    cardImageWrap: {
      width: '100%',
      aspectRatio: 63 / 88,
      borderRadius: 5,
      overflow: 'hidden',
      backgroundColor: t.imagePlaceholder,
    },
    cardImage: { width: '100%', height: '100%' },
    cardImageFallback: { flex: 1, alignItems: 'center', justifyContent: 'center' },
    cardImageFallbackText: { color: t.faint, fontSize: 8 },
    // inline quick-action pill: top-right of the thumb (its size is quickPillSize's)
    cardQuick: {
      position: 'absolute',
      top: 3,
      right: 3,
      paddingHorizontal: 4,
      backgroundColor: t.quickFill ?? t.accent,
      alignItems: 'center',
      justifyContent: 'center',
      // A screen's pixels stay inside its round edge, and a cyan rim keeps it off dark card art.
      ...(t.quickScreen ? { overflow: 'hidden' as const, borderWidth: 1, borderColor: t.quickText ?? t.accentText } : null),
    },
    // The same green as the owned badge: "done" reads one way across the tile.
    cardQuickDone: { backgroundColor: '#2e9e5b' },
    cardQuickText: { color: t.quickText ?? t.accentText, fontWeight: '800' },
    cardName: { fontSize: 9, lineHeight: 12, marginTop: 2, color: t.subtext, textAlign: 'center' },
    cardValue: { fontSize: 9, lineHeight: 12, fontWeight: '700', color: t.link, textAlign: 'center' },
    // multi-select: highlighted tile + a check badge, top-left of the thumb
    cardTileMulti: { backgroundColor: t.selected, borderRadius: 6, borderWidth: 2, borderColor: t.link },
    cardCheck: {
      position: 'absolute',
      top: 3,
      left: 3,
      width: 18,
      height: 18,
      borderRadius: 9,
      backgroundColor: t.accent,
      alignItems: 'center',
      justifyContent: 'center',
    },
    cardCheckText: { color: t.accentText, fontSize: 11, fontWeight: '800', lineHeight: 14 },
    // Owned marker (top-left) — a green check so "in my collection" reads at a glance, distinct
    // from the accent-colored multi-select check that shares this corner.
    cardOwnedBadge: {
      position: 'absolute',
      top: 3,
      left: 3,
      width: 16,
      height: 16,
      borderRadius: 8,
      backgroundColor: '#2e9e5b',
      alignItems: 'center',
      justifyContent: 'center',
    },
    cardOwnedBadgeText: { color: '#fff', fontSize: 10, fontWeight: '800', lineHeight: 12 },
    // Japanese-printing badge (bottom-right of the thumb; EN cards show nothing)
    cardLangBadge: {
      position: 'absolute',
      bottom: 3,
      right: 3,
      paddingHorizontal: 4,
      paddingVertical: 1,
      borderRadius: 4,
      backgroundColor: t.accent,
    },
    cardLangBadgeText: { color: t.accentText, fontSize: 9, fontWeight: '800', lineHeight: 12 },
    // Latest-value corner tag on the thumb (bottom-left; JP badge keeps bottom-right).
    cardPriceTag: {
      position: 'absolute',
      bottom: 3,
      left: 3,
      backgroundColor: 'rgba(0,0,0,0.62)',
      borderRadius: 4,
      paddingHorizontal: 3,
      paddingVertical: 1,
    },
    cardPriceTagText: { color: '#fff', fontSize: 9, fontWeight: '800', lineHeight: 12 },
    // V-UNION group tile badge (bottom-left of the thumb)
    vunionTag: {
      position: 'absolute',
      bottom: 3,
      left: 3,
      paddingHorizontal: 4,
      paddingVertical: 1,
      borderRadius: 4,
      backgroundColor: 'rgba(0,0,0,0.6)',
    },
    vunionTagText: { color: '#fff', fontSize: 8, fontWeight: '800', letterSpacing: 0.4 },
    // Theme-group label on a grouped result's first tile (a band across the top of the thumb)
    cardGroupBand: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 3,
      paddingHorizontal: 4,
      paddingVertical: 1,
      backgroundColor: 'rgba(0,0,0,0.62)',
    },
    cardGroupDot: { width: 6, height: 6, borderRadius: 3 },
    cardGroupText: { color: '#fff', fontSize: 8, fontWeight: '800', lineHeight: 11, flexShrink: 1 },
    // multi-select control row (mode toggle + Continue)
    selectRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6 },
    // The results line's one filled button. Slim enough (1px) to sit in that line without
    // growing it: the browse should start with cards, not chrome.
    selectBtn: { paddingVertical: 1, paddingHorizontal: 10, borderRadius: 999, backgroundColor: t.accent },
    selectBtnText: { color: t.accentText, fontSize: 12, fontWeight: '700', lineHeight: 16 },
    selectToggle: { paddingVertical: 5, paddingHorizontal: 12, borderRadius: 8, borderWidth: 1, borderColor: t.border },
    selectToggleText: { fontSize: 12, fontWeight: '600', color: t.link },
    // breadcrumb
    // Shrinks and wraps inside its line, so the controls at the line's end are never pushed off.
    bcBar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', flexShrink: 1 },
    bcItem: { flexDirection: 'row', alignItems: 'center' },
    bcSep: { fontSize: 13, color: t.faint, marginHorizontal: 6 },
    bcCrumb: { fontSize: 13 },
    bcLink: { color: t.link, fontWeight: '600' },
    bcCurrent: { color: t.subtext },
  });
}
