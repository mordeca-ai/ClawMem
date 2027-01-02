/**
 * What a hook may put into a prompt (master-harness-cemwq.13).
 *
 * The default index also holds private collections, and a hook's output goes straight into a
 * cloud model's context. resolveVault() is the one rule for what is private: the hard-coded
 * collections and path prefixes, plus every collection declared `vault: nsfw`. A document that
 * it routes to the nsfw vault, or that it refuses to judge, is dropped. So is every document while
 * the config cannot be read, because then nobody knows which collections are declared private.
 *
 * The same holds for what is made from documents and read by everybody: the stored profile, a
 * CLAUDE.md, and the text sent to the contradiction judge.
 */

import { isAbsolute, relative } from "path";
import { getCollection, listCollections } from "../collections.ts";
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
    // resolveVault() takes an unreadable config for "not declared"; this throws instead. It
    // also sees a collection that was declared private after resolveVault() first looked.
    const declared = getCollection(collection)?.vault;
    if (declared !== undefined && declared !== "sfw") return true;
    return resolveVault(collection, path) !== "sfw";
  } catch {
    return true; // a private root, or a collection whose declared vault is not valid
  }
}

/** The same for a stored path: `col/path`, `clawmem://col/path`, or a file below a collection. */
export function isPrivatePath(filepath: string): boolean {
  if (!isAbsolute(filepath)) {
    return isPrivateDocument({ displayPath: filepath.replace(/^clawmem:\/\//, "") });
  }
  try {
    const homes = listCollections()
      .map((col) => ({ collection: col.name, path: relative(col.path, filepath) }))
      .filter(({ path }) => path !== "" && path !== ".." && !path.startsWith("../") && !isAbsolute(path));
    return homes.length === 0 || homes.some(isPrivateDocument); // in no collection: nothing to judge by
  } catch {
    return true;
  }
}

/** `docs` without the private ones, order kept. Apply at the read, before ranking or an LLM call. */
export function dropPrivate<T extends Located>(docs: T[]): T[] {
  return docs.filter((doc) => !isPrivateDocument(doc));
}
