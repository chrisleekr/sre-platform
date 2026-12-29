/**
 * An error for a request refused as written. The investigator is shown `rejection` so it can correct
 * the call instead of repeating it, so pass only text that describes the request itself, never a
 * response that could hold a credential.
 *
 * @param message - Internal error message, kept out of the investigation.
 * @param rejection - Why the request was refused, in words the investigator can act on.
 * @param status - HTTP status of the refusal, 400 when the connector refused before sending.
 */
export function requestRejected(message: string, rejection: string, status = 400): Error {
  return Object.assign(new Error(message), { status, rejection });
}
