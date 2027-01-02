import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

type VirtualListProps<T> = {
  items: T[];
  getKey: (item: T, index: number) => string;
  renderItem: (item: T, index: number) => ReactNode;
  estimateHeight?: number;
  overscan?: number;
  /** 条目数未超过阈值时直接渲染（配合 CSS content-visibility），零额外重排开销 */
  threshold?: number;
  className?: string;
  as?: "div" | "ul";
  /** 可选底部哨兵 ref（供现有 IntersectionObserver 无限滚动挂载） */
  endSentinelRef?: (node: HTMLDivElement | null) => void;
};

function findStartIndex(offsets: number[], target: number): number {
  let lo = 0;
  let hi = offsets.length - 2;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1] <= target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function findEndIndex(offsets: number[], target: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid] < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

export default function VirtualList<T>({
  items,
  getKey,
  renderItem,
  estimateHeight = 156,
  overscan = 6,
  threshold = 40,
  className,
  as = "div",
  endSentinelRef
}: VirtualListProps<T>) {
  const active = items.length > threshold;
  const activeRef = useRef(active);
  activeRef.current = active;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLElement | null>(null);
  const heightsRef = useRef<Map<string, number>>(new Map());
  const lastWidthRef = useRef<number>(0);
  const [measureVer, setMeasureVer] = useState(0);
  const rafMeasureRef = useRef(0);
  const pendingScrollDeltaRef = useRef(0);
  const pendingHeightCommitRef = useRef(false);
  const listEpochRef = useRef(0);
  const prevKeysRef = useRef<string[]>([]);
  const getKeyRef = useRef(getKey);
  getKeyRef.current = getKey;
  const overscanRef = useRef(overscan);
  overscanRef.current = overscan;
  const estimateHeightRef = useRef(estimateHeight);
  estimateHeightRef.current = estimateHeight;
  const indexByKeyRef = useRef<Map<string, number>>(new Map());
  const offsetsRef = useRef<number[]>([0]);

  const scheduleMeasureCommit = useCallback(() => {
    if (!rafMeasureRef.current) {
      const scheduledEpoch = listEpochRef.current;
      rafMeasureRef.current = window.requestAnimationFrame(() => {
        rafMeasureRef.current = 0;
        const shouldCommitHeights = pendingHeightCommitRef.current;
        pendingHeightCommitRef.current = false;
        const deltaY = pendingScrollDeltaRef.current;
        pendingScrollDeltaRef.current = 0;
        if (!activeRef.current) return;
        // 即使列表已被替换/重排，仍提交已记录的新高度；仅丢弃旧列表的滚动补偿
        if (scheduledEpoch === listEpochRef.current && deltaY !== 0 && typeof window.scrollBy === "function" && window.scrollY > 0) {
          const root = rootRef.current;
          const containerTop = root ? root.getBoundingClientRect().top + window.scrollY : 0;
          if (window.scrollY > Math.max(0, containerTop)) {
            window.scrollBy(0, deltaY);
          }
        }
        if (shouldCommitHeights || scheduledEpoch === listEpochRef.current) {
          setMeasureVer(v => v + 1);
        }
      });
    }
  }, []);

  const recordHeight = useCallback((key: string, h: number) => {
    if (!key || h <= 0) return;
    const map = heightsRef.current;
    const prev = map.get(key);
    if (prev !== undefined && Math.abs(prev - h) < 2) return;
    const oldHeight = prev ?? estimateHeightRef.current;
    const delta = h - oldHeight;
    if (delta !== 0) {
      const idx = indexByKeyRef.current.get(key);
      const root = rootRef.current;
      if (idx !== undefined && root) {
        const containerTop = root.getBoundingClientRect().top + window.scrollY;
        const viewTop = Math.max(0, window.scrollY - containerTop);
        const itemTop = offsetsRef.current[idx] ?? 0;
        // 仅对底部完全位于视口顶边之上的过扫描项补偿滚动偏移，避免跨视口顶边半露卡片高度变化推走当前视野
        if (window.scrollY > containerTop && itemTop + oldHeight <= viewTop) {
          pendingScrollDeltaRef.current += delta;
        }
      }
    }
    if (map.size >= 4000 && !map.has(key)) {
      let evicted = 0;
      for (const oldKey of map.keys()) {
        map.delete(oldKey);
        if (++evicted >= 500) break;
      }
    }
    map.set(key, h);
    pendingHeightCommitRef.current = true;
    scheduleMeasureCommit();
  }, [scheduleMeasureCommit]);

  // 计算每一项的累积位置（heights 更新或 items 变化时重算；getKey 通过 ref 读取避免内联回调抖动）
  const { offsets, totalHeight, currentKeys } = useMemo(() => {
    const n = items.length;
    const out = new Array<number>(n + 1);
    const keys = new Array<string>(n);
    const idxMap = new Map<string, number>();
    out[0] = 0;
    const map = heightsRef.current;
    const keyFn = getKeyRef.current;
    for (let i = 0; i < n; i++) {
      const k = keyFn(items[i], i);
      keys[i] = k;
      idxMap.set(k, i);
      const h = map.get(k) ?? estimateHeight;
      out[i + 1] = out[i] + h;
    }
    indexByKeyRef.current = idxMap;
    return { offsets: out, totalHeight: out[n], currentKeys: keys };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, estimateHeight, measureVer]);

  // 同步检测完整前缀变化：替换/重排/失活时立即推进 listEpochRef，防止被动 effect 延后期间旧 rAF 误推新列表；
  // 不可用 useMemo 缓存依赖可变 prevKeysRef.current 的结果，否则同一 currentKeys 重渲染会重复推进 epoch。
  const prevKeys = prevKeysRef.current;
  let isSameOrAppend = true;
  if (prevKeys.length > 0) {
    if (currentKeys.length < prevKeys.length) {
      isSameOrAppend = false;
    } else {
      for (let i = 0; i < prevKeys.length; i++) {
        if (currentKeys[i] !== prevKeys[i]) {
          isSameOrAppend = false;
          break;
        }
      }
    }
  }
  const prevWasActiveRef = useRef(active);
  if ((!active && prevWasActiveRef.current) || !isSameOrAppend) {
    listEpochRef.current += 1;
    pendingScrollDeltaRef.current = 0;
  }
  prevWasActiveRef.current = active;
  prevKeysRef.current = currentKeys;

  offsetsRef.current = offsets;
  const itemsLenRef = useRef<number>(items.length);
  itemsLenRef.current = items.length;

  const computeRange = useCallback((): [number, number] => {
    const len = itemsLenRef.current;
    if (!active || len === 0) return [0, len];
    const root = rootRef.current;
    const curOffsets = offsetsRef.current;
    const os = overscanRef.current;
    const containerTop = root ? root.getBoundingClientRect().top + window.scrollY : 0;
    const viewTop = Math.max(0, window.scrollY - containerTop);
    const viewBottom = viewTop + (window.innerHeight || 800);
    const rawStart = findStartIndex(curOffsets, viewTop);
    const rawEnd = findEndIndex(curOffsets, viewBottom);
    return [
      Math.max(0, rawStart - os),
      Math.min(len, Math.max(rawEnd + os, rawStart + 12))
    ];
  }, [active]);

  const [range, setRange] = useState<[number, number]>(() => [0, Math.min(items.length, 30)]);
  const scheduleRangeUpdateRef = useRef<() => void>(() => {});

  // 稳定绑定 scroll / resize 监听器（不随 offsets/measureVer 反复卸载重绑）；
  // 使用 useLayoutEffect 在首帧绘制前同步计算真实窗口，避免 !active -> active 切换时闪白。
  useIsomorphicLayoutEffect(() => {
    if (!active) {
      setRange(prev => (prev[0] === 0 && prev[1] === 0 ? prev : [0, 0]));
      return;
    }
    let rafId = 0;
    const update = () => {
      rafId = 0;
      const next = computeRange();
      setRange(prev => (prev[0] === next[0] && prev[1] === next[1] ? prev : next));
    };
    const schedule = () => {
      if (!rafId) rafId = window.requestAnimationFrame(update);
    };
    scheduleRangeUpdateRef.current = schedule;
    update();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    return () => {
      scheduleRangeUpdateRef.current = () => {};
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [active, computeRange]);

  // 列表变更或失活时取消旧滚动补偿帧；若仍有待提交的新测量高度则保留一次高度提交，避免被清理逻辑吞掉
  const handledEpochRef = useRef(listEpochRef.current);
  useEffect(() => {
    if (!active || handledEpochRef.current !== listEpochRef.current) {
      handledEpochRef.current = listEpochRef.current;
      pendingScrollDeltaRef.current = 0;
      if (rafMeasureRef.current) {
        window.cancelAnimationFrame(rafMeasureRef.current);
        rafMeasureRef.current = 0;
      }
      if (active && pendingHeightCommitRef.current) {
        pendingHeightCommitRef.current = false;
        setMeasureVer(v => v + 1);
      } else if (!active) {
        pendingHeightCommitRef.current = false;
      }
    }
    if (active) scheduleRangeUpdateRef.current();
  }, [active, items, measureVer]);

  // 监听容器宽度变化（切横竖屏/缩放窗口时清旧高度并重测当前可见项）与当前可见项动态高度变化（如展开 AI 评估/相似面板）
  // 筛选缩容时若旧 range[0] 已越过新列表长度，首帧直接兜底渲染前 30 项，避免 slice=[] 整屏闪白
  const outOfRange = active && items.length > 0 && range[0] >= items.length;
  const start = active ? (outOfRange ? 0 : Math.min(range[0], items.length)) : 0;
  const rawEnd = active && items.length > 0 && (outOfRange || (range[0] === 0 && range[1] === 0))
    ? Math.min(items.length, 30)
    : range[1];
  const end = active ? Math.min(Math.max(rawEnd, start), items.length) : items.length;

  useEffect(() => {
    if (!active || typeof ResizeObserver === "undefined") return;
    const root = rootRef.current;
    if (!root) return;
    lastWidthRef.current = root.clientWidth;
    const ro = new ResizeObserver(entries => {
      for (const entry of entries) {
        const w = Math.round(entry.contentRect.width);
        if (w > 0 && lastWidthRef.current > 0 && Math.abs(w - lastWidthRef.current) >= 4) {
          lastWidthRef.current = w;
          heightsRef.current.clear();
          pendingScrollDeltaRef.current = 0;
          const listEl = listRef.current;
          if (listEl) {
            for (const el of Array.from(listEl.children) as HTMLElement[]) {
              const key = el.dataset.vkey;
              if (key && el.offsetHeight > 0) {
                heightsRef.current.set(key, el.offsetHeight);
              }
            }
          }
          scheduleMeasureCommit();
        } else if (w > 0 && lastWidthRef.current === 0) {
          lastWidthRef.current = w;
        }
      }
    });
    ro.observe(root);
    return () => ro.disconnect();
  }, [active, scheduleMeasureCommit]);

  useEffect(() => {
    if (!active) return;
    const listEl = listRef.current;
    if (!listEl) return;
    const children = Array.from(listEl.children) as HTMLElement[];
    if (typeof ResizeObserver === "undefined") {
      for (const el of children) {
        const key = el.dataset.vkey;
        if (key) recordHeight(key, el.offsetHeight);
      }
      return;
    }
    const ro = new ResizeObserver(entries => {
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const key = el.dataset.vkey;
        if (!key) continue;
        const h = entry.borderBoxSize?.[0]?.blockSize ?? el.offsetHeight;
        recordHeight(key, Math.round(h));
      }
    });
    for (const el of children) {
      if (el.dataset.vkey) ro.observe(el);
    }
    return () => ro.disconnect();
  }, [active, start, end, items, recordHeight]);

  useEffect(() => {
    return () => {
      pendingScrollDeltaRef.current = 0;
      if (rafMeasureRef.current) {
        window.cancelAnimationFrame(rafMeasureRef.current);
        rafMeasureRef.current = 0;
      }
    };
  }, []);

  if (!active) {
    if (as === "ul") {
      return (
        <>
          <ul className={className}>
            {items.map((item, idx) => (
              <li key={getKey(item, idx)} style={{ display: "flow-root", listStyle: "none" }}>
                {renderItem(item, idx)}
              </li>
            ))}
          </ul>
          {endSentinelRef && <div ref={endSentinelRef} style={{ height: 1 }} aria-hidden="true" />}
        </>
      );
    }
    return (
      <div className={className}>
        {items.map((item, idx) => (
          <div key={getKey(item, idx)} className="virtual-list-item">
            {renderItem(item, idx)}
          </div>
        ))}
        {endSentinelRef && <div ref={endSentinelRef} style={{ height: 1 }} aria-hidden="true" />}
      </div>
    );
  }

  const topPad = offsets[start] ?? 0;
  const bottomPad = Math.max(0, totalHeight - (offsets[end] ?? totalHeight));
  const slice = items.slice(start, end);

  if (as === "ul") {
    return (
      <div ref={rootRef} className="virtual-list-root">
        <ul
          ref={el => { listRef.current = el; }}
          className={className}
          style={{ paddingTop: topPad, paddingBottom: bottomPad }}
        >
          {slice.map((item, localIdx) => {
            const idx = start + localIdx;
            const key = getKey(item, idx);
            return (
              <li
                key={key}
                data-vkey={key}
                style={{ display: "flow-root", listStyle: "none" }}
              >
                {renderItem(item, idx)}
              </li>
            );
          })}
        </ul>
        {endSentinelRef && <div ref={endSentinelRef} style={{ height: 1 }} aria-hidden="true" />}
      </div>
    );
  }

  return (
    <div ref={rootRef} className="virtual-list-root">
      <div
        ref={el => { listRef.current = el; }}
        className={className}
        style={{ paddingTop: topPad, paddingBottom: bottomPad }}
      >
        {slice.map((item, localIdx) => {
          const idx = start + localIdx;
          const key = getKey(item, idx);
          return (
            <div key={key} data-vkey={key} className="virtual-list-item">
              {renderItem(item, idx)}
            </div>
          );
        })}
      </div>
      {endSentinelRef && <div ref={endSentinelRef} style={{ height: 1 }} aria-hidden="true" />}
    </div>
  );
}
