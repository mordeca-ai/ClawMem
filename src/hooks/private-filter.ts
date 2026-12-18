/**
 * What a hook may put into a prompt (master-harness-cemwq.13).
 *
 * The default index also holds private collections, and a hook's output goes straight into a
 * cloud model's context. resolveVault() is the one rule for what is private: the hard-coded
 * collections and path prefixes, plus every collection declared `vault: nsfw`. A document that
 * it routes to the nsfw vault, or that it refuses to judge, is dropped.
 */

import { resolveVault } from "../pg/vaults.ts";

type Located = { collection?: string; path?: string; displayPath?: string };

/** `displayPath` is "<collection>/<path>"; rows read straight from `documents` carry both parts. */
export function isPrivateDocument(doc: Located): boolean {
  let { collection, path } = doc;
  if (!collection || !path) {
    const slash = doc.displayPath?.indexOf("/") ?? -1;
    if (slash < 1) return true; // no collection to judge by
    collection = doc.displayPath!.slice(0, slash);
    path = doc.displayPath!.slice(slash + 1);
  }
  try {
    return resolveVault(collection, path) !== "sfw";
  } catch {
    return true; // a private root, or a collection whose declared vault is not valid
  }
}

/** `docs` without the private ones, order kept. Apply at the read, before ranking or an LLM call. */
export function dropPrivate<T extends Located>(docs: T[]): T[] {
  return docs.filter((doc) => !isPrivateDocument(doc));
}
