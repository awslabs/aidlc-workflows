import { unitStartListings } from "./aidlc-brought-files.ts";
import { sourceListingEntriesEqual, type WorkspaceSourceListing } from "./aidlc-lib.ts";

const isLink = (listing: ReadonlyMap<string, string>, key: string): boolean =>
  listing.get(key)?.startsWith("120000 ") === true;

function linkPlace(listing: ReadonlyMap<string, string>, key: string): string | null {
  for (let at = key.indexOf("@target"); at !== -1; at = key.indexOf("@target", at + 1)) {
    const end = at + "@target".length;
    if ((end === key.length || key[end] === "/") && isLink(listing, key.slice(0, at))) return key.slice(0, at);
  }
  return isLink(listing, key) ? key : null;
}

const placeEntries = (listing: ReadonlyMap<string, string>, place: string): WorkspaceSourceListing =>
  new Map([...listing].filter(([key]) => linkPlace(listing, key) === place));

export function withPlacesLinkedLate(
  projectDir: string,
  start: ReadonlyMap<string, string>,
  current: ReadonlyMap<string, string>,
  units: readonly string[],
): ReadonlyMap<string, string> {
  const late = [...current.keys()].filter((key) => linkPlace(current, key) === key && !start.has(key));
  if (late.length === 0) return start;
  const unitStarts = unitStartListings(projectDir, units);
  if (unitStarts.length === 0 || unitStarts.length !== units.length) return start;
  const joined = new Map(start);
  for (const place of late) {
    if (!unitStarts.every((listing) => linkPlace(listing, place) === place)) continue;
    const found = unitStarts.map((listing) => placeEntries(listing, place));
    for (const [key, entry] of found[0]) {
      if (found.every((entries) => sourceListingEntriesEqual(entries.get(key), entry))) joined.set(key, entry);
    }
  }
  return joined;
}
