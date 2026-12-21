import type React from 'react';
import type { BrowseTheme } from './theme';
/** WCAG contrast ratio between two #hex colours; null when either is not a #hex colour. */
export declare function contrastRatio(a: string, b: string): number | null;
/**
 * The fill of an ON select pill: the theme's `accent` when `accentText` already reads at 4.5:1 on
 * it (a host whose accent passes keeps it exactly), else a deeper shade of the accent (or a lighter
 * one, when `accentText` is dark) stepped until it does. The default blue maps to #1d4ed8 (6.70:1
 * with white). Colours that are not #hex fall back to the accent unchanged.
 */
export declare function selectFill(t: Pick<BrowseTheme, 'accent' | 'accentText'>): string;
/** ⧉ drawn as two overlapping outlined squares, in `color`. */
export declare function SelectGlyph({ color, size }: {
    color: string;
    size?: number;
}): React.JSX.Element;
export interface MultiSelectButtonProps {
    theme: BrowseTheme;
    /** Select mode is on (the solid pill). */
    on: boolean;
    /** How many cards are selected (shown while `on`). */
    count?: number;
    /** Replaces the ON label (the kit passes "Continue with N cards" once 2+ are picked). */
    onLabel?: string;
    /** Replaces the idle label "Select". */
    label?: string;
    disabled?: boolean;
    onPress?: () => void;
    accessibilityLabel?: string;
    /**
     * 'row' (0.9.105): the secondary-button look shared with "Add all" and Clear in a results row
     * (SECONDARY_ROW_BUTTON) while idle; ON keeps the solid `selectFill` with `accentText` ink, as
     * the pill does (owner: "can turn dark blue when highlighted on"). Default 'pill', the look above.
     */
    variant?: 'pill' | 'row';
}
/** Labels used by the kit's own select control. */
export declare function multiSelectOnLabel(count: number): string;
export declare function MultiSelectButton({ theme: t, on, count, onLabel, label, disabled, onPress, accessibilityLabel, variant, }: MultiSelectButtonProps): React.JSX.Element;
/**
 * THE SECONDARY ROW BUTTON (owner, 2026-12-21, michi MIC-091: Add all, Select and Clear in the
 * results row "uniform ... like a secondary button row", no accent fill). 36px drawn, `hitSlop` 4
 * makes the touch area 44px. Idle: 1px `border` outline, `text` ink, no fill. Pressed: `selected`
 * tint. ON with `fill` (Select in select mode): that solid fill. ON without: `selected` tint and a
 * 2px `link` outline. Disabled: 0.45.
 */
export declare const SECONDARY_ROW_BUTTON: {
    height: number;
    hitSlop: number;
    paddingHorizontal: number;
    borderWidth: number;
    onBorderWidth: number;
    borderRadius: number;
    gap: number;
    fontSize: number;
    fontWeight: "700";
    lineHeight: number;
    disabledOpacity: number;
};
export interface SecondaryButtonProps {
    theme: BrowseTheme;
    on?: boolean;
    /** The ON look as a solid fill (Select uses selectFill) instead of the tint and outline. */
    fill?: string;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    'aria-pressed'?: boolean;
    testID?: string;
    /** Lets the button give up width before its neighbours do. */
    shrink?: boolean;
    children: React.ReactNode;
}
/** One button of a secondary row (see SECONDARY_ROW_BUTTON). Children: an optional glyph and a Text. */
export declare function SecondaryButton({ theme: t, on, fill, onPress, disabled, accessibilityLabel, testID, shrink, children, ...aria }: SecondaryButtonProps): React.JSX.Element;
/** Text inside a SecondaryButton, in its idle ink. */
export declare function SecondaryButtonText({ theme: t, children, on }: {
    theme: BrowseTheme;
    children: React.ReactNode;
    on?: boolean;
}): React.JSX.Element;
/**
 * The pill's metrics. Slim (2px + 1px border around a 16px line, 22px tall) so it sits in the
 * results line without growing it; `hitSlop` 8 keeps the touch area at 38px.
 */
export declare const MULTI_SELECT_PILL: {
    paddingVertical: number;
    paddingHorizontal: number;
    borderWidth: number;
    borderRadius: number;
    gap: number;
    fontSize: number;
    fontWeight: "700";
    lineHeight: number;
    glyphSize: number;
    pressedOpacity: number;
    disabledOpacity: number;
};
