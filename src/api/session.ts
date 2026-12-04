/** An authenticated importer session (base URL + bearer token). */
export interface Session {
  baseUrl: string;
  token: string;
  /** The persisted pairing id, when the session came from stored credentials. */
  connectionId?: string;
}
