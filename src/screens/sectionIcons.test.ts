/**
 * Tests the section icon map against the importer's real manifest keys, which
 * are not the labels: General is the empty key, logging is `logConfig`, and
 * categories is `categorization`.
 */
import { sectionIcon } from './sectionIcons';

describe('sectionIcon', () => {
  it.each([
    ['', 'options-outline'],
    ['actual', 'cash-outline'],
    ['notifications', 'notifications-outline'],
    ['categorization', 'pricetags-outline'],
    ['logConfig', 'document-text-outline'],
    ['proxy', 'globe-outline'],
    ['portal', 'desktop-outline'],
  ] as const)('maps the %s section to %s', (key, icon) => {
    expect(sectionIcon(key)).toBe(icon);
  });

  it('falls back for a section it does not know', () => {
    expect(sectionIcon('something-new')).toBe('cube-outline');
  });

  it('does not treat a prototype member as a known key', () => {
    expect(sectionIcon('constructor')).toBe('cube-outline');
    expect(sectionIcon('toString')).toBe('cube-outline');
  });
});
