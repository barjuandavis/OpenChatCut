import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectDoc } from '../editor/types';
import { ensureMediaSrcs, isMediaSrcReachable } from '../persist/mediaBlobStore';

export function useOfflineMedia(doc: Pick<ProjectDoc, 'assets' | 'timelines'>) {
  const [offlineSrcs, setOfflineSrcs] = useState<Set<string>>(() => new Set());
  const offlineSrcsRef = useRef<ReadonlySet<string>>(offlineSrcs);
  offlineSrcsRef.current = offlineSrcs;
  const sourcesKey = useMemo(() => JSON.stringify([...new Set([
    ...doc.assets.filter((asset) => asset.kind !== 'motion-graphic' && asset.src).map((asset) => asset.src),
    ...doc.timelines.flatMap((timeline) => timeline.items.flatMap((item) => (
      [item.src, item.denoisedSrc, item.normalizedAudioSrc, item.processedAudioSrc].filter(Boolean) as string[]
    ))),
  ])].sort()), [doc.assets, doc.timelines]);

  useEffect(() => {
    let alive = true;
    const sources = JSON.parse(sourcesKey) as string[];
    const uploadSrcs = sources.filter((src) => src.startsWith('/media/uploads/'));
    const otherSrcs = sources.filter((src) => !src.startsWith('/media/uploads/'));
    void (async () => {
      const ensured = await ensureMediaSrcs(uploadSrcs).catch(() => null);
      if (!alive) return;
      const missing = new Set<string>(ensured ? ensured.missing : []);
      if (!ensured && uploadSrcs.length) {
        const fallback = await Promise.all(uploadSrcs.map(async (src) => [src, await isMediaSrcReachable(src)] as const));
        for (const [src, ok] of fallback) if (!ok) missing.add(src);
      }
      if (otherSrcs.length) {
        const otherResults = await Promise.all(otherSrcs.map(async (src) => [src, await isMediaSrcReachable(src)] as const));
        for (const [src, ok] of otherResults) if (!ok) missing.add(src);
      }
      if (alive) setOfflineSrcs(missing);
    })();
    return () => { alive = false; };
  }, [sourcesKey]);

  const offlineAssetIds = useMemo(() => new Set(
    doc.assets.filter((asset) => offlineSrcs.has(asset.src)).map((asset) => asset.id),
  ), [doc.assets, offlineSrcs]);
  const markOffline = useCallback((src: string) => {
    setOfflineSrcs((current) => new Set(current).add(src));
  }, []);
  return { offlineSrcs, offlineSrcsRef, offlineAssetIds, markOffline };
}
