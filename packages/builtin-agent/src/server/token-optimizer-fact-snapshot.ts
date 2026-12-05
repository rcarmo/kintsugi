/** Read the fact bullets actually recorded for this request, not the current knowledge base.
 * `injectedIds` can describe a larger candidate set before the request's policy filters it. */
export function appliedFactSnapshot(section: string) {
  const claims = section.split("\n").flatMap(line => line.startsWith("- ") && line.slice(2).trim() ? [line.slice(2).trim()] : []);
  const count = claims.length;
  const summary = count ? `Token optimizer · Applied ${count} learned ${count === 1 ? "fact" : "facts"}` : "Token optimizer · Applied learned facts";
  return { claims, summary };
}
