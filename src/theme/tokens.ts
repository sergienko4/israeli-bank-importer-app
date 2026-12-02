/**
 * Design tokens for the app: a single source of truth for color, spacing,
 * radius, and typography. Emerald / fintech-green brand. Screens and UI
 * primitives read these through {@link useTheme} so light/dark and future
 * palette tweaks change in one place.
 */
import type { TextStyle } from 'react-native';

/** The semantic color roles every screen and primitive consumes. */
export interface ThemeColors {
  /** App background (behind cards). */
  bg: string;
  /** Card / elevated surface. */
  surface: string;
  /** Subtle secondary surface (inputs, selected chips background). */
  surfaceAlt: string;
  /** Hairline borders. */
  border: string;
  /** Stronger border (focused inputs, dividers that need weight). */
  borderStrong: string;
  /** Primary body text. */
  text: string;
  /** Secondary text (labels, help). */
  textMuted: string;
  /** Tertiary text (placeholders, captions). */
  textSubtle: string;
  /** Brand color (primary buttons, active states, accents). */
  primary: string;
  /** Brand color when pressed. */
  primaryPressed: string;
  /** Tinted brand background (badges, selected chips, icon bubbles). */
  primarySoft: string;
  /** Text/icon on a primary-filled surface. */
  onPrimary: string;
  /** Positive / success. */
  success: string;
  /** Tinted success background. */
  successSoft: string;
  /** Destructive / error. */
  danger: string;
  /** Tinted danger background. */
  dangerSoft: string;
  /** Text/icon on a danger-filled surface. */
  onDanger: string;
  /** Caution / warning. */
  warning: string;
  /** Tinted warning background. */
  warningSoft: string;
  /** Scrim behind modals / sticky bars. */
  overlay: string;
  /** Ink used for elevation shadows (light mode only). */
  shadowInk: string;
}

/** Light theme palette. */
export const lightColors: ThemeColors = {
  bg: '#F3F6F5',
  surface: '#FFFFFF',
  surfaceAlt: '#EDF2F0',
  border: '#E2E8E5',
  borderStrong: '#788C82',
  text: '#0F1F18',
  textMuted: '#566B62',
  textSubtle: '#5C6F66',
  primary: '#0B7C57',
  primaryPressed: '#096B4A',
  primarySoft: '#E3F5EC',
  onPrimary: '#FFFFFF',
  success: '#0B7C57',
  successSoft: '#E3F5EC',
  danger: '#B91C1C',
  dangerSoft: '#FCEBEB',
  onDanger: '#FFFFFF',
  warning: '#92400E',
  warningSoft: '#FEF3C7',
  overlay: 'rgba(15, 31, 24, 0.45)',
  shadowInk: '#0F1F18',
};

/** Dark theme palette. */
export const darkColors: ThemeColors = {
  bg: '#0A130F',
  surface: '#13201A',
  surfaceAlt: '#1A2A22',
  border: '#25352C',
  borderStrong: '#60776A',
  text: '#ECF3EF',
  textMuted: '#9FB2A8',
  textSubtle: '#8FA69C',
  primary: '#2BC48A',
  primaryPressed: '#23A876',
  primarySoft: '#123528',
  onPrimary: '#04130C',
  success: '#2BC48A',
  successSoft: '#123528',
  danger: '#F87171',
  dangerSoft: '#3A1D1D',
  onDanger: '#1A0B0B',
  warning: '#FBBF24',
  warningSoft: '#3A2A0A',
  overlay: 'rgba(0, 0, 0, 0.6)',
  shadowInk: '#000000',
};

/** 4px-based spacing scale. Use these, never raw pixel values. */
export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
  xxxl: 48,
} as const;

/** Corner radii. One radius per nesting level: card, then control, then chip. */
export const radius = {
  sm: 6,
  md: 10,
  lg: 14,
  xl: 20,
  pill: 999,
} as const;

/**
 * Typographic scale (size + weight + line height per role).
 *
 * App-screen ratios stay between 1.14 and 1.2 so the steps read as one ladder,
 * and only three weights carry the whole app. `figure` is the one role that
 * sets tabular numerals, so counts line up in a column.
 */
export const typography = {
  display: { fontSize: 28, fontWeight: '600', lineHeight: 34 },
  h1: { fontSize: 24, fontWeight: '600', lineHeight: 30 },
  h2: { fontSize: 20, fontWeight: '600', lineHeight: 26 },
  h3: { fontSize: 17, fontWeight: '600', lineHeight: 24 },
  body: { fontSize: 16, fontWeight: '400', lineHeight: 24 },
  bodyMedium: { fontSize: 16, fontWeight: '500', lineHeight: 24 },
  small: { fontSize: 14, fontWeight: '400', lineHeight: 20 },
  label: { fontSize: 12, fontWeight: '500', lineHeight: 16 },
  figure: {
    fontSize: 34,
    fontWeight: '600',
    lineHeight: 38,
    fontVariant: ['tabular-nums'] as TextStyle['fontVariant'],
  },
} as const satisfies Record<string, TextStyle>;

/** Spacing scale type. */
export type Spacing = typeof spacing;
/** Radius scale type. */
export type Radius = typeof radius;
/** Typography scale type. */
export type Typography = typeof typography;
