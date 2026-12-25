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
import { type SimilarExpansion } from './synonyms';
import { type ReactNode } from 'react';
import { type CardSize } from './state';
import { type CardAction, type CardActionsFactory } from './actions';
import { type Catalog, type CardLanguage, type CatalogCard } from './catalog';
import { type BrowseFeature } from './features';
import { type BrowseTheme } from './theme';
import { type ThemeTypeGroup } from './ThemeFilterBar';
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
    layout?: {
        filtersSheet?: boolean;
        typesDropdown?: boolean;
        sortDropdown?: boolean;
        artTypeInFilters?: boolean;
    };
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
export type SimilarWordsEvent = {
    type: 'toggled';
    game: string;
    on: boolean;
} | {
    type: 'searched';
    game: string;
    expanded: SimilarExpansion[];
    hits: number;
};
/** "Also searching: trash, junk, litter (+12)" — one clause per widened word. */
export declare function describeExpansions(list: readonly SimilarExpansion[], shown?: number, prefix?: string): string;
export declare function CatalogBrowser({ catalog, selectedCardId, onPickCard, onPickVUnion, onPickCards, pickCardsLabel, onAddAllResults, addAllMax, addAllLabel, addAllInRow, secondaryRow, pickCardsActions, bigSelection, cardActions, quickAction, onCardTap, onOpenCard, footer, analytics, analyticsLocked, theme: themeProp, cardTileWidth, taxTileHeight, initialSimilar, languages: languagesProp, showLanguageToggle, lockedFeatures, onLockedFeature, cardSize: cardSizeProp, onCardSizeChange, overlayTopInset, renderSheetDone, featureRowLead, compactHeader, headless, dock, dockExtra, resultsAsPages, explainEmpty, moreCardActions, layout, onColorSearch, onThemeSearch, onSimilarWordsEvent, colorSearchLabel, themeSearchLabel, themeSearchBusy, themeServer, themeTools: themeToolsProp, ownedIds, }: CatalogBrowserProps): import("react").JSX.Element;
export {};
