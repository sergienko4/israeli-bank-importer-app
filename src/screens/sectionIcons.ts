/**
 * Icons for the config sections this app knows.
 *
 * The importer's manifest supplies an emoji per section, which put seven hues
 * on a single-accent screen. The app owns its icon language instead; General
 * carries the empty key because its fields live at the config root.
 */
import type { Ionicons } from '@expo/vector-icons';

/** Section key to icon, keyed by the importer's real manifest keys. */
const SECTION_ICONS = new Map<string, keyof typeof Ionicons.glyphMap>([
  ['', 'options-outline'],
  ['actual', 'cash-outline'],
  ['notifications', 'notifications-outline'],
  ['categorization', 'pricetags-outline'],
  ['logConfig', 'document-text-outline'],
  ['proxy', 'globe-outline'],
  ['portal', 'desktop-outline'],
]);

/** Shown for a section this map does not know. */
const FALLBACK_ICON: keyof typeof Ionicons.glyphMap = 'cube-outline';

/**
 * Picks the icon for a section key.
 * @param key - The manifest section key.
 * @returns The icon, or the fallback for an unknown key.
 */
export function sectionIcon(key: string): keyof typeof Ionicons.glyphMap {
  return SECTION_ICONS.get(key) ?? FALLBACK_ICON;
}
