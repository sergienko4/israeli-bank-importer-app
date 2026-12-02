/**
 * Selects the manifest sections the config editor can actually edit. Only
 * `object` sections have inline field forms; `bankMap` sections are handled by
 * the dedicated Banks tab and structured `list` sections are edited in the web
 * portal, so both are hidden here instead of opening an empty editor.
 */
import type { Manifest, SectionDef } from '../api/manifest';

/**
 * Returns the sections the config editor should list — the `object` sections.
 * @param manifest - The loaded manifest, or null before it loads.
 * @returns The editable object sections (empty when there is no manifest).
 */
export function editableSections(manifest: Manifest | null): SectionDef[] {
  return (manifest?.sections ?? []).filter((section) => section.kind === 'object');
}

/**
 * Returns the config path a section's fields live under.
 *
 * The importer's General section uses an empty key and keeps its fields at the
 * top level of the config document, so its path is the root rather than a
 * single empty segment.
 * @param key - The manifest section key.
 * @returns The base path for the section's fields.
 */
export function sectionBasePath(key: string): string[] {
  return key === '' ? [] : [key];
}
