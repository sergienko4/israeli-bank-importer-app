/**
 * Turns a bank id from the importer into a name a person can read.
 *
 * The app has no manifest on the OTP path, so the id is all it can use:
 * `hapoalim` becomes Hapoalim, `otsarHahayal` becomes Otsar Hahayal, and
 * `visaCal` becomes Visa Cal. An id the app cannot split still reads better
 * titled than raw.
 */

/**
 * Formats a bank id as a display name.
 * @param id - The bank id the importer recorded.
 * @returns A capitalised name, or "this bank" when the id is empty.
 */
export function bankDisplayName(id: string): string {
  const trimmed = id.trim();
  if (trimmed === '') {
    return 'this bank';
  }
  return trimmed
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/[_-]+/gu, ' ')
    .split(' ')
    .filter((word) => word.length > 0)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
