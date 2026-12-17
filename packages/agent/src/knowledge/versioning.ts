/** Metadata keys shared by ingest (writer) and the stale-version sweep (reader). */
export const SOURCE_URI_METADATA_KEY = 'sourceUri' as const;
/** Epoch ms stamped on every document written by one `ingestKnowledge` pass over a source. */
export const INGESTED_AT_METADATA_KEY = 'ingestedAt' as const;
export const SUPERSEDED_BY_METADATA_KEY = 'supersededBy' as const;

/** Legacy docs have no batch stamp; stamps closer than this are treated as one ingest. */
export const DEFAULT_LEGACY_VERSION_GAP_MS = 60_000;

export interface VersionCandidate {
  id: string;
  /** One logical document: same owner + same source uri. */
  groupKey: string;
  /** Ingest time in epoch ms; undefined when it cannot be determined. */
  stamp?: number;
  /** True when `stamp` is an exact `ingestedAt` batch stamp rather than a fallback. */
  exact: boolean;
  /** Already carries a `supersededBy` mark. */
  superseded: boolean;
}

export interface VersionPlan {
  /** Older versions to hide, each pointing at a document of the newest version. */
  supersede: Array<{ id: string; by: string }>;
  /** Members of the newest version that were wrongly marked superseded (e.g. file reverted). */
  revive: string[];
  /** Candidates with no usable timestamp; left untouched because their order is unknown. */
  undated: string[];
}

interface Version {
  stamp: number;
  ids: string[];
}

/**
 * Decide which documents of the same source are stale. Pure: no IO, no clock.
 *
 * A source may legitimately yield several documents per ingest (a PDF becomes
 * one memory per page), so versions are batches, not single documents. Docs
 * stamped by `ingestKnowledge` share an exact `ingestedAt`. Legacy docs have no
 * stamp, so their fallback timestamps are clustered by `legacyGapMs` — two
 * re-ingests closer than that merge into one version, which errs toward
 * keeping a stale doc over hiding a live one.
 */
export function planVersionSupersession(
  candidates: VersionCandidate[],
  opts: { legacyGapMs?: number } = {},
): VersionPlan {
  const gap = opts.legacyGapMs ?? DEFAULT_LEGACY_VERSION_GAP_MS;
  const plan: VersionPlan = { supersede: [], revive: [], undated: [] };

  const groups = new Map<string, VersionCandidate[]>();
  for (const c of candidates) {
    if (c.stamp === undefined) {
      plan.undated.push(c.id);
      continue;
    }
    const list = groups.get(c.groupKey);
    if (list) list.push(c);
    else groups.set(c.groupKey, [c]);
  }

  for (const members of groups.values()) {
    const versions = buildVersions(members, gap);
    if (versions.length === 0) continue;
    const current = versions[versions.length - 1] as Version;
    const keeper = [...current.ids].sort()[0] as string;
    const supersededNow = new Set(members.filter((m) => m.superseded).map((m) => m.id));

    for (const id of current.ids) if (supersededNow.has(id)) plan.revive.push(id);
    for (const v of versions.slice(0, -1)) {
      for (const id of v.ids) if (!supersededNow.has(id)) plan.supersede.push({ id, by: keeper });
    }
  }
  return plan;
}

function buildVersions(members: VersionCandidate[], gap: number): Version[] {
  const exact = new Map<number, string[]>();
  const legacy: Array<{ id: string; stamp: number }> = [];
  for (const m of members) {
    const stamp = m.stamp as number;
    if (m.exact) {
      const ids = exact.get(stamp);
      if (ids) ids.push(m.id);
      else exact.set(stamp, [m.id]);
    } else {
      legacy.push({ id: m.id, stamp });
    }
  }

  const versions: Version[] = [...exact].map(([stamp, ids]) => ({ stamp, ids }));
  legacy.sort((a, b) => a.stamp - b.stamp);
  let cluster: Version | undefined;
  let last = 0;
  for (const l of legacy) {
    if (cluster && l.stamp - last <= gap) {
      cluster.ids.push(l.id);
      cluster.stamp = l.stamp;
    } else {
      cluster = { stamp: l.stamp, ids: [l.id] };
      versions.push(cluster);
    }
    last = l.stamp;
  }
  return versions.sort((a, b) => a.stamp - b.stamp);
}
