/**
 * tcgscan-browse — the shared Pokemon TCG card-browse kit for the TCGScan apps.
 *
 * One import surface for: the tcgscan-data server clients (catalog, prices,
 * similarity), the search query grammar (+ its "?" manual content), and the
 * CatalogBrowser React Native component. Consumers call `configureBrowse(...)`
 * once at startup (from app code, where EXPO_PUBLIC_* env inlining works) and
 * inject app-specific actions (place/portfolio-add/find-similar) via props.
 */
export { browseGeneration, useBrowseGeneration } from './generation';

export {
  configureBrowse,
  resetBrowseData,
  getApiKey,
  getApiUrl,
  getBrowseUrl,
  getImgBase,
  resolveImageUrl,
  cardThumbUrl,
  cdnImageUrl,
  productUrl,
  setShopUrl,
  setColorUrl,
  affiliateUrl,
  affiliateConfigured,
  reportOutboundClick,
  ebaySearchUrl,
  ebayCardSearchUrl,
  type BrowseConfig,
  type CatalogSource,
  type LanguageStore,
  type OutboundClick,
  type OutboundItem,
  type OutboundNetwork,
  type ProductLine,
  type SavedSearchStore,
  type ThemedSearchProxy,
} from './config';

export {
  effectiveLanguages,
  getBrowseLanguages,
  hydrateBrowseLanguages,
  languageLabel,
  languageShortLabel,
  LANGUAGE_ORDER,
  normalizeLanguages,
  setBrowseLanguages,
  subscribeBrowseLanguages,
  useBrowseLanguages,
} from './language';

export { LanguageToggle } from './LanguageToggle';
export { Segmented, type SegmentOption } from './Segmented';
export {
  contrastRatio,
  MULTI_SELECT_PILL,
  MultiSelectButton,
  SecondaryButton,
  SecondaryButtonText,
  SECONDARY_ROW_BUTTON,
  multiSelectOnLabel,
  SelectGlyph,
  selectFill,
  type MultiSelectButtonProps,
  type SecondaryButtonProps,
} from './SelectButton';

export {
  applyFeatureLocks,
  FEATURE_LABELS,
  isLocked,
  lockedQueryNotice,
  type BrowseFeature,
} from './features';

export {
  hydrateImageManifest,
  imageManifestReady,
  imageManifestRevision,
  loadImageManifest,
  registerImageManifest,
  secondaryManifestReady,
  subscribeImageManifest,
  useImageManifest,
  type ManifestCache,
  type SecondaryManifest,
} from './images';

export {
  buildCatalog,
  evolutionNeighbors,
  formatSetDate,
  getCatalog,
  getCatalogStatus,
  getLoadedCatalog,
  loadCatalog,
  prefetchCatalog,
  seriesDateRange,
  subscribeCatalog,
  subscribeCatalogStatus,
  useCatalogStatus,
  type Catalog,
  type CatalogStatus,
  type CatalogLoadStatus,
  type CatalogCard,
  type CatalogSeries,
  type CatalogSet,
  type CardKind,
  type CardLanguage,
  type RawCard,
  type RawCatalog,
  type RawSeries,
  type RawSet,
  type RawVUnionGroup,
  type VUnionGroup,
} from './catalog';

export {
  formatUsd,
  moneyFigure,
  setCompactMoney,
  getCardPrices,
  getPriceSummary,
  getValueSeries,
  lastMarket,
  orderedVariants,
  pctChange,
  priceSnapshot,
  rangeCutoff,
  registerPriceSummary,
  TIME_RANGES,
  usePriceSummary,
  windowByRange,
  type CardPrices,
  type PricePoint,
  type PriceSummary,
  type PriceSummaryEntry,
  type SecondaryPriceSummary,
  type TimeRange,
  type ValueSeriesKind,
  type ValueSeriesPoint,
} from './prices';

export {
  PriceChart,
  SeriesAnalytics,
  SetAnalytics,
  ValueOverTimeChart,
  type ValuePoint,
} from './analytics';

export {
  resolveActions,
  resolveLabel,
  type BrowserBuiltins,
  type CardAction,
  type CardActionsFactory,
} from './actions';

export { lightTheme, resolveTheme, tileShadow, RARITY_PALETTE, type BrowseTheme } from './theme';

export {
  findSimilar,
  findSimilarToMany,
  findSimilarWeighted,
  getSimilarityModel,
  listSimilarityModels,
  refineWeights,
  setSimilarityModel,
  similarAvailable,
  type SimilarHit,
  type SimilarityModelInfo,
  type SimilarStep,
} from './similar';

export {
  ColorIndex,
  colorSearchAvailable,
  colorServerAvailable,
  findSimilarByColor,
  getColorIndex,
  labToSrgb,
  loadColorIndex,
  searchByColor,
  searchByColorServer,
  searchByColors,
  searchByColorsServer,
  srgbToLab,
  useColorIndex,
  type ColorHit,
  type ColorRegion,
  type Lab,
} from './color';

export {
  fetchCardDetail,
  fetchCardsByIds,
  fetchSetCards,
  freeThemeDepth,
  groupByOrder,
  localTypeGroup,
  mergeThemeHits,
  searchCards,
  searchFacets,
  searchFacetsWithCounts,
  searchThemes,
  serverSearchAvailable,
  themeFacets,
  themeToolbarFields,
  type CardDetail,
  type SearchApi,
  type SearchPage,
  type ServerFacetSelection,
  type ThemeFacetCounts,
  type ThemeFrame,
  type ThemeHit,
  type ThemePage,
  type ThemeQuery,
  type ThemeToolbar,
} from './search';

export { loadTaxonomy, useTaxonomy, type TaxonomySource } from './taxonomy';

export {
  loadSealed,
  loadSealedPrices,
  sealedLanguageOf,
  useSealed,
  type SealedCatalog,
  type SealedProduct,
  type SealedSet,
} from './sealed';

export { SEALED_GROUPS, sealedGroupOf, type SealedGroup } from './sealed-groups';

export {
  describeQuery,
  filterCards,
  matchCard,
  parseQuery,
  MANUAL_TABS,
  QUERY_HINT,
  QUERY_MANUAL,
  SYNONYM_MANUAL_ROWS,
  runQuery,
  scoreCard,
  sortCards,
  withoutTheme,
  type CompareField,
  type CompareOp,
  type Comparison,
  type FieldKey,
  type ManualSection,
  type ManualTab,
  type ParsedQuery,
  type QueryableCard,
  type QuerySort,
  type SortDir,
} from './query';

export {
  daysUntilRelease,
  isUpcoming,
  releaseTag,
  todayISO,
  JUST_RELEASED_DAYS,
  RECENT_DAYS,
  RELEASE_SOON_DAYS,
  RELEASE_TAG_FONT_SIZE,
  RELEASE_TAG_LINE_HEIGHT,
  VERY_RECENT_DAYS,
  type ReleaseTag,
  type ReleaseTagKind,
} from './releaseTag';

export {
  hydrateSavedSearches,
  isSearchSaved,
  listSavedSearches,
  removeSavedSearch,
  subscribeSavedSearches,
  toggleSavedSearch,
  type SavedSearch,
} from './savedSearches';

export {
  browseState,
  sendBrowseCommand,
  subscribeBrowseCommand,
  type BrowseCommand,
  type BrowseState,
  type CardSize,
} from './state';

export {
  CARD_SIZES,
  CARD_SIZE_FRACTION,
  CARD_SIZE_SCALE,
  CARD_GRID_GAP,
  CARD_HIRES_TILE_W,
  cardGridColumns,
  cardTileWidthFor,
  cardTierFor,
  quickPillSize,
  quickTextSize,
} from './cardSize';

export { CatalogBrowser } from './CatalogBrowser';
export type { SimilarWordsEvent } from './CatalogBrowser';
export type { ThemeTypeGroup } from './ThemeFilterBar';
export { CardActionModal } from './CardActionModal';
export { RecentProducts, type FeedSet } from './RecentProducts';
// Mounted by tcgscan-app only. michi-maker deliberately does not import it — it curates sealed
// through its own HomeSealed carousel — which is how the kit hides a surface from one app: the
// host decides by importing, not by a flag (RecentProducts is the same story in reverse).
export { SealedBrowser } from './SealedBrowser';
export { count, plural } from './counts';
export {
  configureThemeSynonyms,
  expandThemeFields,
  getSimilarWords,
  hasThemeSynonyms,
  setSimilarWords,
  similarWordsAlways,
  subscribeSimilarWords,
  synonymGroupFor,
  useSimilarWords,
  wordForms,
} from './synonyms';
export type {
  SimilarExpansion,
  SimilarRank,
  SimilarWordsStore,
  ThemeSynonymConfig,
  ThemeSynonymGroup,
  WireField,
} from './synonyms';
