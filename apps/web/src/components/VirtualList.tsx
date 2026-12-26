import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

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
  const rootRef = useRef<HTMLDivElement | null>(null);
  const heightsRef = useRef<Map<string, number>>(new Map());
  const [measureVer, setMeasureVer] = useState(0);
  const rafMeasureRef = useRef(0);

  // 计算每一项的累积位置（heights 更新或 items 变化时重算）
  const { offsets, totalHeight } = useMemo(() => {
    const n = items.length;
    const out = new Array<number>(n + 1);
    out[0] = 0;
    const map = heightsRef.current;
    for (let i = 0; i < n; i++) {
      const h = map.get(getKey(items[i], i)) ?? estimateHeight;
      out[i + 1] = out[i] + h;
    }
    return { offsets: out, totalHeight: out[n] };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, getKey, estimateHeight, measureVer]);

  const computeRange = useCallback((): [number, number] => {
    if (!active || items.length === 0) return [0, items.length];
    const root = rootRef.current;
    const containerTop = root ? root.getBoundingClientRect().top + window.scrollY : 0;
    const viewTop = Math.max(0, window.scrollY - containerTop);
    const viewBottom = viewTop + (window.innerHeight || 800);
    const rawStart = findStartIndex(offsets, viewTop);
    const rawEnd = findEndIndex(offsets, viewBottom);
    return [
      Math.max(0, rawStart - overscan),
      Math.min(items.length, Math.max(rawEnd + overscan, rawStart + 12))
    ];
  }, [active, items.length, offsets, overscan]);

  const [range, setRange] = useState<[number, number]>(() => [0, Math.min(items.length, 30)]);

  useEffect(() => {
    if (!active) return;
    let rafId = 0;
    const update = () => {
      rafId = 0;
      const next = computeRange();
      setRange(prev => (prev[0] === next[0] && prev[1] === next[1] ? prev : next));
    };
    const schedule = () => {
      if (!rafId) rafId = window.requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [active, computeRange]);

  useEffect(() => {
    return () => {
      if (rafMeasureRef.current) window.cancelAnimationFrame(rafMeasureRef.current);
    };
  }, []);

  const measureNode = useCallback((key: string, el: HTMLElement | null) => {
    if (!el) return;
    const h = el.offsetHeight;
    if (h <= 0) return;
    const map = heightsRef.current;
    const prev = map.get(key);
    if (prev !== undefined && Math.abs(prev - h) < 2) return;
    if (map.size > 4000) map.clear();
    map.set(key, h);
    if (!rafMeasureRef.current) {
      rafMeasureRef.current = window.requestAnimationFrame(() => {
        rafMeasureRef.current = 0;
        setMeasureVer(v => v + 1);
      });
    }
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

  const start = Math.min(range[0], items.length);
  const end = Math.min(Math.max(range[1], start), items.length);
  const topPad = offsets[start] || 0;
  const bottomPad = Math.max(0, totalHeight - (offsets[end] || totalHeight));
  const slice = items.slice(start, end);

  if (as === "ul") {
    return (
      <div ref={rootRef} className="virtual-list-root">
        <ul className={className} style={{ paddingTop: topPad, paddingBottom: bottomPad }}>
          {slice.map((item, localIdx) => {
            const idx = start + localIdx;
            const key = getKey(item, idx);
            return (
              <li
                key={key}
                ref={el => measureNode(key, el)}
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
      <div className={className} style={{ paddingTop: topPad, paddingBottom: bottomPad }}>
        {slice.map((item, localIdx) => {
          const idx = start + localIdx;
          const key = getKey(item, idx);
          return (
            <div key={key} ref={el => measureNode(key, el)} className="virtual-list-item">
              {renderItem(item, idx)}
            </div>
          );
        })}
      </div>
      {endSentinelRef && <div ref={endSentinelRef} style={{ height: 1 }} aria-hidden="true" />}
    </div>
  );
}
