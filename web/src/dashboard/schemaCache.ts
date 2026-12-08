import { api } from '../api';
import type { PropDef } from '../types';

// One request per collection for the life of the tab. The promise itself is
// cached, so two widgets asking at once share one fetch; a failed load is
// dropped from the cache so the next call tries again.
const cache = new Map<string, Promise<PropDef[]>>();

export function loadSchema(collectionId: string): Promise<PropDef[]> {
  const hit = cache.get(collectionId);
  if (hit) return hit;
  const p = api.getCollection(collectionId).then((c) => c.schema);
  cache.set(collectionId, p);
  p.catch(() => {
    if (cache.get(collectionId) === p) cache.delete(collectionId);
  });
  return p;
}

export function invalidateSchema(collectionId: string): void {
  cache.delete(collectionId);
}
