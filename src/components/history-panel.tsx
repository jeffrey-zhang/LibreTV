'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Drawer } from './drawer';
import { ConfirmDialog } from './confirm-dialog';
import { EmptyState, LoadingState } from './states';
import { Icon } from './icon';
import { SmartImage } from './smart-image';
import {
  db,
  clearAllHistory,
  removeHistory,
  upsertHistory,
  MAX_HISTORY,
  type HistoryEntry,
} from '@/lib/db';
import { buildWatchUrl, cn, formatRelativeTime, formatTime } from '@/lib/utils';
import { useToast } from './toast';
import { resolveSource, useAppStore } from '@/lib/store';

/**
 * 观看历史面板（IndexedDB 实时查询）。
 * 与旧版的区别：播放前按需重新拉取剧集详情，不再依赖历史记录里冗余存储的全集 URL。
 * 破坏性操作分级：清空全部走确认弹窗，删除单条支持撤销。
 */

/** 未搜索时列表默认展示的条数（DB 实存 MAX_HISTORY 条，其余靠搜索查阅） */
const VISIBLE_LIMIT = 50;

// 注入脚本（public/ltv-extra.js）核对最新集数时写的三个 localStorage 映射，键都是历史记录 id（sourceKey_vodId）
const LS_CHECKED = 'ltvx-history-checked'; // {记录id: 最后一次核对成功的时间}
const LS_FAILED = 'ltvx-history-failed'; // {记录id: 最后一次核对失败的时间}
const LS_BASELINE = 'ltvx-history-baseline'; // {记录id: 发现更新时这条记录的总集数}

/** 读取一个 localStorage 里的「记录 id → 数字」映射；读不到 / 结构不对一律返回空对象 */
function readIdMap(key: string): Record<string, number> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, number>;
  } catch {
    return {};
  }
}

/** 一条记录「最后一次检查」时间戳：成功核对与失败重试取较大值，都没有则为 0（尚未核对） */
function lastCheckAt(id: string): number {
  const checked = readIdMap(LS_CHECKED)[id];
  const failed = readIdMap(LS_FAILED)[id];
  const okTs = typeof checked === 'number' && Number.isFinite(checked) ? checked : 0;
  const failTs = typeof failed === 'number' && Number.isFinite(failed) ? failed : 0;
  return Math.max(okTs, failTs);
}

/** 发现新集数时的基线（这条记录更新前的总集数）；没有基线返回 null */
function baselineOf(id: string): number | null {
  const base = readIdMap(LS_BASELINE)[id];
  return typeof base === 'number' && Number.isFinite(base) ? base : null;
}

export function HistoryPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  // 列表不用 useLiveQuery：注入脚本（public/ltv-extra.js）核对最新集数后是用原生 IndexedDB 写
  // history.totalEpisodes 的，Dexie 收不到通知；而「把 revision 塞进 useLiveQuery 的 deps 去重建
  // liveQuery」在本项目实测不生效（Dexie 会新建事务但发不出 IDB 读请求、不 emit，面板仍是旧集数）。
  // 所以改成显式读库：打开面板、收到 ltvx-history-updated 事件、面板内写操作之后都重新 toArray() 一次。
  const [history, setHistory] = useState<HistoryEntry[] | undefined>(undefined);
  const [historyRevision, setHistoryRevision] = useState(0);

  const loadHistory = useCallback(() => {
    // alive 标记防止卸载后 setState（useEffect 清理时调用返回的 cancel 函数）
    let alive = true;
    db.history
      .orderBy('timestamp')
      .reverse()
      .limit(MAX_HISTORY)
      .toArray()
      .then((rows) => {
        if (alive) setHistory(rows);
      })
      .catch(() => {
        // 读失败时至少结束 loading 态，不留白屏
        if (alive) setHistory((prev) => prev ?? []);
      });
    return () => {
      alive = false;
    };
  }, []);

  // 打开面板 / 收到 ltv-extra 的更新事件（revision 自增）时重新读一次
  useEffect(() => {
    if (!open) return;
    return loadHistory();
  }, [open, historyRevision, loadHistory]);

  // ltv-extra 用原生 IndexedDB 写完 totalEpisodes 后派发这个事件，收到就重新读库
  useEffect(() => {
    const onUpdated = () => setHistoryRevision((n) => n + 1);
    window.addEventListener('ltvx-history-updated', onUpdated);
    return () => window.removeEventListener('ltvx-history-updated', onUpdated);
  }, []);

  const { toast } = useToast();
  const [confirmClear, setConfirmClear] = useState(false);
  const [query, setQuery] = useState('');

  // 关闭后重置搜索词：下次打开回到完整列表，不残留上次的过滤状态
  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  const keyword = query.trim().toLowerCase();
  const visible = useMemo(() => {
    const all = history ?? [];
    if (!keyword) return all.slice(0, VISIBLE_LIMIT);
    return all.filter((h) => h.title.toLowerCase().includes(keyword));
  }, [history, keyword]);

  const total = history?.length ?? 0;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="观看历史"
      width="max-w-lg"
      // 搜索框放在固定副标题栏：历史较长时滚动列表仍可随时改关键字
      subheader={
        total > 0 ? (
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Icon
                name="search"
                className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-faint pointer-events-none"
              />
              <input
                type="text"
                className="w-full h-9 pl-8 pr-8 rounded-lg border border-line bg-chip text-sm text-content placeholder:text-faint focus:outline-none focus:border-accent focus:ring-1 focus:ring-accent/40"
                placeholder="搜索观看历史..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="搜索观看历史"
              />
              {query && (
                <button
                  type="button"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded-full text-faint hover:text-content hover:bg-hover transition-colors"
                  onClick={() => setQuery('')}
                  aria-label="清空搜索"
                >
                  <Icon name="close" className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <button
              className="shrink-0 px-2 py-1.5 rounded-md text-xs text-faint hover:text-danger hover:bg-hover transition-colors"
              onClick={() => setConfirmClear(true)}
            >
              清空历史
            </button>
          </div>
        ) : undefined
      }
    >
      {!history ? (
        <LoadingState />
      ) : total === 0 ? (
        <EmptyState variant="plain" title="暂无观看记录" />
      ) : visible.length === 0 ? (
        <EmptyState variant="plain" title={`没有匹配「${query.trim()}」的观看记录`} />
      ) : (
        <>
          {!keyword && total > VISIBLE_LIMIT && (
            <p className="text-xs text-faint mb-2">
              共 {total} 条记录，仅显示最近 {VISIBLE_LIMIT} 条，可用上方搜索查找更早的记录
            </p>
          )}
          <ul className="space-y-2">
            {visible.map((item) => (
              <HistoryItem
                key={`${item.sourceKey}_${item.vodId}`}
                item={item}
                onChanged={loadHistory}
              />
            ))}
          </ul>
        </>
      )}

      {/* 重操作：清空不可撤销，先确认并说明数量 */}
      <ConfirmDialog
        open={confirmClear}
        danger
        title="清空全部观看历史？"
        message={history ? `将删除 ${history.length} 条观看记录，此操作不可撤销。` : undefined}
        confirmLabel="清空"
        onCancel={() => setConfirmClear(false)}
        onConfirm={() => {
          void clearAllHistory().then(() => {
            loadHistory(); // 列表不再订阅 liveQuery，写操作后要自己重读一次
            toast('观看历史已清空', 'success');
          });
          setConfirmClear(false);
        }}
      />
    </Drawer>
  );
}

function HistoryItem({ item, onChanged }: { item: HistoryEntry; onChanged: () => void }) {
  // 精确订阅：整份 useAppStore() 会让每条历史在任意 store 变化（搜索健康度、测活写回等）时重渲染
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const customImageProxy = useAppStore((s) => s.customImageProxy);
  const customAPIs = useAppStore((s) => s.customAPIs);
  const envSources = useAppStore((s) => s.envSources);
  const { toast } = useToast();
  const [imgFailed, setImgFailed] = useState(false);
  const source = resolveSource({ customAPIs, envSources }, item.sourceKey);

  const hasPercent =
    item.playbackPosition > 10 && item.duration > 0 && item.playbackPosition < item.duration * 0.95;
  const percent = hasPercent ? Math.round((item.playbackPosition / item.duration) * 100) : 0;

  // 「最后检查」时间与「更新至 N 集」都来自 ltv-extra 写的 localStorage：
  // 面板每次重渲染（含收到 ltvx-history-updated 后重新读库）都会重新读一遍，所以核对完就自动更新。
  const recordId = `${item.sourceKey}_${item.vodId}`;
  const checkAt = lastCheckAt(recordId);
  const checkLabel = checkAt > 0 ? formatRelativeTime(checkAt) : '尚未核对';
  const baseTotal = baselineOf(recordId);
  // 与 ltv-extra 的 rowHtml 判定保持一致：有基线、总集数变多、且还没看到最后一集
  const hasUpdate =
    baseTotal != null && item.totalEpisodes > baseTotal && item.episodeIndex + 1 < item.totalEpisodes;
  const hasMetaBeforeCheck = item.totalEpisodes > 0 || hasUpdate || hasPercent;

  const href = buildWatchUrl({
    sourceKey: item.sourceKey,
    vodId: item.vodId,
    index: item.episodeIndex,
    title: item.title,
    sourceUrl: source?.url,
    detail: source?.detail,
  });

  const remove = () => {
    void removeHistory(item.sourceKey, item.vodId).then(() => {
      onChanged(); // 列表不再订阅 liveQuery：删除后重读一次
      // 轻操作：给撤销窗口，恢复时写回原记录
      toast('已删除该记录', 'info', {
        action: {
          label: '撤销',
          onClick: () => {
            void upsertHistory({
              sourceKey: item.sourceKey,
              sourceUrl: item.sourceUrl,
              vodId: item.vodId,
              title: item.title,
              pic: item.pic,
              episodeIndex: item.episodeIndex,
              totalEpisodes: item.totalEpisodes,
              playbackPosition: item.playbackPosition,
              duration: item.duration,
              timestamp: item.timestamp,
            }).then(() => {
              onChanged(); // 撤销写回后同样重读
              toast('已恢复', 'success');
            });
          },
        },
      });
    });
  };

  return (
    <li className="relative group">
      <Link
        href={href}
        onClick={() => {
          // 点击即同步一次时间戳，置顶最近观看；写完后重读，让列表顺序/时间文案跟上
          upsertHistory({ ...item, timestamp: Date.now() })
            .then(() => onChanged())
            .catch(() => {});
        }}
        className="block bg-card hover:bg-hover rounded-lg p-3 pr-10 transition-colors"
      >
        <div className="flex items-center gap-3">
          {item.pic && !imgFailed ? (
            <SmartImage
              url={item.pic}
              mode={imageProxyMode}
              customProxy={customImageProxy}
              alt=""
              className="w-10 h-14 object-cover rounded bg-chip"
              onExhausted={() => setImgFailed(true)}
            />
          ) : (
            <div className="w-10 h-14 rounded bg-chip flex items-center justify-center shrink-0">
              <svg className="w-4 h-4 text-faint" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 4v16m10-16v16M7 8h10M7 12h10" />
              </svg>
            </div>
          )}
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-content truncate">{item.title}</div>
            <div className="text-xs text-faint mt-0.5 flex items-center gap-1.5 flex-wrap">
              {item.totalEpisodes > 0 && <span>第 {item.episodeIndex + 1}/{item.totalEpisodes} 集</span>}
              {hasUpdate && <span className="ltvx-upd">更新至 {item.totalEpisodes} 集</span>}
              {hasPercent && <span>· {formatTime(item.playbackPosition)}</span>}
              {/* 最后观看时间对用户没有意义（排序仍按 timestamp），这里改成显示最后一次检查时间 */}
              <span>
                {hasMetaBeforeCheck && '· '}最后检查：{checkLabel}
              </span>
            </div>
            {hasPercent && (
              <div className="mt-1.5 h-1 bg-hover rounded-full overflow-hidden">
                <div className="h-full bg-accent" style={{ width: `${percent}%` }} />
              </div>
            )}
          </div>
        </div>
      </Link>
      <button
        className={cn(
          'absolute right-2 top-2 p-2 rounded-full text-faint hover:text-danger',
          'opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity'
        )}
        aria-label="删除记录"
        title="删除记录（可在提示中撤销）"
        onClick={remove}
      >
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </li>
  );
}
