/**
 * Which login heartbeat may pair the profile the wizard is waiting for.
 *
 * Every open Chrome profile posts its own DeepSeek login every few seconds, so "the next login that
 * arrives" is not an answer to "who is signed in to the profile I just opened". The wizard puts a
 * one-shot nonce in that profile's URL; only a heartbeat echoing it can pair. A bridge too old to
 * echo one gets the benefit of the doubt ONLY before a nonce is issued, never after.
 */
export function acceptsLink(currentNonce: string, incomingNonce: string): boolean {
  const want = String(currentNonce || "");
  if (!want) return true;
  return String(incomingNonce || "") === want;
}
