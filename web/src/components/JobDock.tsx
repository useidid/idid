import { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, ChevronDown, Copy, ListTree, OctagonX, RotateCcw, Square, Terminal, X } from 'lucide-react';
import { formatTokenCount } from '../api.ts';
import type { JobTokenUsage, RunnerJob, StopMode, SyncTaskState } from '../api.ts';
import { useI18n } from '../i18n.ts';
import { getAgentMeta } from './AgentBadge.tsx';

interface JobDockProps {
  jobs: RunnerJob[];
  syncTask: SyncTaskState | null;
  onStopJob: (jobId: string, mode: StopMode) => Promise<void>;
  onUndoJob: (jobId: string) => Promise<void>;
  onRequestConsolidate?: () => void;
  onDismissJob: (jobId: string) => void;
  onDismissSync: () => void;
  onToast: (msg: string) => void;
}

function formatElapsed(startedAt: number, endedAt: number | null, now: number): string {
  const sec = Math.max(0, Math.floor(((endedAt ?? now) - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

function tokenBreakdownTooltip(u: JobTokenUsage, bi: (zh: string, en: string) => string): string {
  const parts: string[] = [
    bi(`输入 ${formatTokenCount(u.inputTokens)}`, `In ${formatTokenCount(u.inputTokens)}`),
    bi(`输出 ${formatTokenCount(u.outputTokens)}`, `Out ${formatTokenCount(u.outputTokens)}`),
  ];
  if (u.cacheReadTokens && u.cacheReadTokens > 0) {
    parts.push(bi(`缓存读取 ${formatTokenCount(u.cacheReadTokens)}`, `Cache read ${formatTokenCount(u.cacheReadTokens)}`));
  }
  if (u.cacheWriteTokens && u.cacheWriteTokens > 0) {
    parts.push(bi(`缓存写入 ${formatTokenCount(u.cacheWriteTokens)}`, `Cache write ${formatTokenCount(u.cacheWriteTokens)}`));
  }
  if (typeof u.costUsd === 'number' && u.costUsd > 0) {
    parts.push(`$${u.costUsd.toFixed(4)}`);
  }
  return parts.join(' · ');
}

function statusDotColor(status: RunnerJob['status']): string {
  if (status === 'running') return 'var(--accent)';
  if (status === 'completed') return 'var(--c-green)';
  if (status === 'failed') return 'var(--c-rose)';
  return 'var(--ink-3)';
}

export function JobDock({
  jobs,
  syncTask,
  onStopJob,
  onUndoJob,
  onRequestConsolidate,
  onDismissJob,
  onDismissSync,
  onToast,
}: JobDockProps) {
  const { bi } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [followLatest, setFollowLatest] = useState(true);
  const [selectedKey, setSelectedKey] = useState<string>('');
  const [now, setNow] = useState(() => Date.now());
  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const programmaticScrollRef = useRef(false);
  const seenJobIdsRef = useRef<Set<string>>(new Set());
  const lastSyncIdRef = useRef<string | null>(null);

  // Auto-focus any newly started job
  useEffect(() => {
    const known = seenJobIdsRef.current;
    let newestId: string | null = null;
    for (const j of jobs) {
      if (!known.has(j.id)) {
        known.add(j.id);
        newestId = j.id;
      }
    }
    if (newestId) {
      setSelectedKey(newestId);
      setFollowLatest(true);
    }
  }, [jobs]);

  // Auto-focus newly started sync task
  useEffect(() => {
    if (!syncTask) {
      lastSyncIdRef.current = null;
      return;
    }
    if (syncTask.id !== lastSyncIdRef.current) {
      lastSyncIdRef.current = syncTask.id;
      setSelectedKey('sync');
      setFollowLatest(true);
    }
  }, [syncTask?.id]);

  // Reset expanded when dock empties completely
  useEffect(() => {
    if (jobs.length === 0 && !syncTask) {
      setExpanded(false);
    }
  }, [jobs.length, syncTask]);

  const activeJob: RunnerJob | null =
    selectedKey === 'sync'
      ? null
      : (jobs.find((j) => j.id === selectedKey) ?? jobs.find((j) => j.status === 'running') ?? jobs[0] ?? null);
  const currentTrack: 'job' | 'sync' =
    selectedKey === 'sync' && syncTask ? 'sync' : activeJob ? 'job' : 'sync';

  // Auto-fade completed sync task after 3s unless user opened its logs
  useEffect(() => {
    if (!syncTask || syncTask.status !== 'completed') return;
    if (expanded && currentTrack === 'sync') return;
    const t = setTimeout(() => {
      onDismissSync();
    }, 3000);
    return () => clearTimeout(t);
  }, [syncTask?.id, syncTask?.status, expanded, currentTrack, onDismissSync]);

  // Tick elapsed timer every second while any job or sync is running
  const runningJobsCount = jobs.filter((j) => j.status === 'running').length;
  const anyRunning = runningJobsCount > 0 || syncTask?.status === 'running';
  useEffect(() => {
    if (!anyRunning) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [anyRunning, jobs.length, syncTask?.id]);

  const activeLogs = currentTrack === 'job' ? (activeJob?.logs ?? []) : (syncTask?.logs ?? []);
  const activeError = currentTrack === 'job' ? (activeJob?.error ?? null) : (syncTask?.error ?? null);

  // Auto-scroll to bottom when expanded + followLatest is ON and new logs arrive
  useEffect(() => {
    if (!expanded || !followLatest) return;
    const el = logBoxRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    el.scrollTop = el.scrollHeight;
    requestAnimationFrame(() => {
      programmaticScrollRef.current = false;
    });
  }, [expanded, followLatest, currentTrack, activeJob?.id, activeLogs.length, activeError, activeJob?.status, syncTask?.status]);

  if (jobs.length === 0 && !syncTask) return null;

  const totalTracks = jobs.length + (syncTask ? 1 : 0);
  const showTabs = totalTracks > 1;

  const handleScroll = () => {
    if (programmaticScrollRef.current) return;
    const el = logBoxRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > 24 && followLatest) {
      setFollowLatest(false);
    } else if (distanceFromBottom <= 8 && !followLatest) {
      setFollowLatest(true);
    }
  };

  const toggleFollow = () => {
    setFollowLatest((prev) => {
      const next = !prev;
      if (next && logBoxRef.current) {
        programmaticScrollRef.current = true;
        logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
        requestAnimationFrame(() => {
          programmaticScrollRef.current = false;
        });
      }
      return next;
    });
  };

  const copyLogs = () => {
    const content = [...activeLogs, ...(activeError ? [`[error] ${activeError}`] : [])].join('\n');
    const fallback = currentTrack === 'job' ? (activeJob?.phase ?? '') : bi('增量同步', 'Sync');
    void navigator.clipboard
      .writeText(content || fallback)
      .then(() => onToast(bi('已复制任务日志', 'Job logs copied')))
      .catch(() => onToast(bi('复制失败', 'Copy failed')));
  };

  // Derive active job display state
  const job = activeJob;
  const jobRunning = job?.status === 'running';
  const jobCompleted = job?.status === 'completed';
  const jobStopped = job?.status === 'stopped' || job?.status === 'cancelled';
  const jobFailed = job?.status === 'failed';
  const jobDotColor = job ? statusDotColor(job.status) : 'var(--ink-3)';

  const runnerName = job ? getAgentMeta(job.cli).name : '';
  const jobElapsed = job ? formatElapsed(job.startedAt, job.endedAt, now) : '';
  const tokenUsage = job?.tokenUsage && job.tokenUsage.totalTokens > 0 ? job.tokenUsage : null;
  const tokenPart = tokenUsage ? `${formatTokenCount(tokenUsage.totalTokens)} tokens` : null;
  const tokenTitle = tokenUsage ? tokenBreakdownTooltip(tokenUsage, bi) : undefined;
  const modelPart =
    job && job.model
      ? `${job.model}${
          job.effort && !job.model.toLowerCase().includes(job.effort.toLowerCase()) ? ` · ${job.effort}` : ''
        }`
      : null;

  const isMultiBatch = Boolean(job && (job.mode === 'continuous' || job.estimatedBatches > 1));
  const gracefulPending = Boolean(jobRunning && job?.stopRequested === 'graceful');
  const canUndoJob = Boolean(job && (jobCompleted || jobStopped) && !job.undone && job.runIds.length > 0);
  const showConsolidateHandoff = Boolean(
    job &&
      job.pluginId === 'auto-classify' &&
      (jobCompleted || jobStopped) &&
      job.batchIndex >= 2 &&
      onRequestConsolidate,
  );
  const undoLabel =
    job?.pluginId === 'auto-classify'
      ? bi('撤销本次归类', 'Undo Classify')
      : job?.pluginId === 'topic-consolidate'
        ? bi('撤销本次整理', 'Undo Cleanup')
        : job?.pluginId === 'topic-progress'
          ? bi('撤销本次更新', 'Undo Update')
          : bi('撤销本次写入', 'Undo Run');
  const undoShortLabel = bi('撤销', 'Undo');
  const undoTooltip = `${undoLabel}：${
    job?.pluginId === 'auto-classify'
      ? bi(
          '仅撤回本次自动归类写入的事项与归属，不删原始对话、不动手动修改',
          'Reverts only links and topics written by this run; preserves raw sessions and manual edits',
        )
      : bi(
          '仅撤回本次自动分析写入的记录，不删原始对话、不动手动修改',
          'Reverts only rows written by this run; preserves raw sessions and manual edits',
        )
  }`;

  const jobCollapsedTitle = (() => {
    if (!job) return '';
    if (jobRunning) {
      if (gracefulPending) {
        return isMultiBatch
          ? bi(
              `本批后停止…（第 ${job.batchIndex}/${job.estimatedBatches} 批）`,
              `Stopping after batch ${job.batchIndex}/${job.estimatedBatches}…`,
            )
          : bi('本批后停止…', 'Stopping after batch…');
      }
      if (isMultiBatch) {
        const remPart =
          job.remainingCount !== null
            ? bi(` · 剩 ${job.remainingCount} 条`, ` · ${job.remainingCount} left`)
            : '';
        return bi(
          `${job.pluginName}（第 ${job.batchIndex}/${job.estimatedBatches} 批${remPart}）`,
          `${job.pluginName} (${job.batchIndex}/${job.estimatedBatches}${remPart})`,
        );
      }
      return bi(`正在${job.pluginName}`, `Running ${job.pluginName}`);
    }
    if (jobCompleted) return bi(`已完成 · ${job.pluginName}`, `Done · ${job.pluginName}`);
    if (jobFailed) return bi(`失败 · ${job.pluginName}`, `Failed · ${job.pluginName}`);
    return bi(`已停止 · ${job.pluginName}`, `Stopped · ${job.pluginName}`);
  })();

  const jobCollapsedSub = (() => {
    if (!job) return '';
    if (jobRunning) {
      if (isMultiBatch) return jobElapsed;
      return `${runnerName}${modelPart ? ` (${modelPart})` : ''} · ${jobElapsed}`;
    }
    return `${runnerName}${modelPart ? ` (${modelPart})` : ''}${job.endedAt ? ` · ${jobElapsed}` : ''}`;
  })();

  // Derive sync display state
  const syncRunning = syncTask?.status === 'running';
  const syncCompleted = syncTask?.status === 'completed';
  const syncFailed = syncTask?.status === 'failed';
  const syncDotColor = syncRunning
    ? 'var(--accent)'
    : syncCompleted
      ? 'var(--c-green)'
      : 'var(--c-rose)';
  const syncElapsed = syncTask ? formatElapsed(syncTask.startedAt, syncTask.endedAt, now) : '';
  const syncCollapsedTitle = (() => {
    if (!syncTask) return '';
    if (syncRunning) {
      if (syncTask.currentHost && syncTask.currentAgent) {
        return bi(
          `正在同步 ${syncTask.currentHost} · ${getAgentMeta(syncTask.currentAgent).short}…`,
          `Syncing ${syncTask.currentHost} · ${getAgentMeta(syncTask.currentAgent).short}…`,
        );
      }
      if (syncTask.currentAgent) {
        return bi(
          `正在同步 ${getAgentMeta(syncTask.currentAgent).short}…`,
          `Syncing ${getAgentMeta(syncTask.currentAgent).short}…`,
        );
      }
      return bi('正在同步对话…', 'Syncing sessions…');
    }
    if (syncFailed) return bi('同步失败', 'Sync failed');
    return syncTask.addedSessions > 0
      ? bi(`已同步 · 新增 ${syncTask.addedSessions} 场对话`, `Synced · +${syncTask.addedSessions} new`)
      : bi('已同步 · 已是最新', 'Synced · Up to date');
  })();
  const syncCollapsedSub = (() => {
    if (!syncTask) return '';
    if (syncRunning) return syncElapsed;
    if (syncFailed) return syncTask.error?.slice(0, 36) ?? '';
    return `${(syncTask.durationMs / 1000).toFixed(1)}s`;
  })();

  const panelDotColor = currentTrack === 'job' ? jobDotColor : syncDotColor;
  const panelRunning = currentTrack === 'job' ? Boolean(jobRunning) : Boolean(syncRunning);
  const panelTitle =
    currentTrack === 'job' && job
      ? `${job.pluginName} · ${runnerName}${modelPart ? ` (${modelPart})` : ''}`
      : syncRunning && syncTask?.currentHost && syncTask?.currentAgent
        ? bi(
            `对话同步 · ${syncTask.currentHost} (${getAgentMeta(syncTask.currentAgent).short})`,
            `Session Sync · ${syncTask.currentHost} (${getAgentMeta(syncTask.currentAgent).short})`,
          )
        : bi('对话同步', 'Session Sync');
  const panelElapsed = currentTrack === 'job' ? jobElapsed : syncElapsed;

  return (
    <div className={`job-dock ${expanded ? 'expanded' : ''}`} role="status" aria-live="polite">
      {/* Multi-Job / Sync Switcher Strip */}
      {showTabs && (
        <div className="job-dock-tabs hair-b" style={{ flexWrap: 'wrap' }}>
          {runningJobsCount > 1 && (
            <span
              className="num"
              style={{
                fontSize: 11,
                fontWeight: 600,
                color: 'var(--accent)',
                padding: '0 6px',
                display: 'inline-flex',
                alignItems: 'center',
              }}
            >
              {bi(`${runningJobsCount} 个任务运行中`, `${runningJobsCount} running`)}
            </span>
          )}
          {jobs.map((j) => {
            const on = currentTrack === 'job' && activeJob?.id === j.id;
            return (
              <button
                key={j.id}
                type="button"
                className={`job-dock-tab ${on ? 'on' : ''}`}
                onClick={() => setSelectedKey(j.id)}
                title={j.phase}
              >
                <span
                  className={`job-dot ${j.status === 'running' ? 'pulse' : ''}`}
                  style={{ background: statusDotColor(j.status) }}
                />
                <span className="truncate">{j.pluginName}</span>
              </button>
            );
          })}
          {syncTask && (
            <button
              type="button"
              className={`job-dock-tab ${currentTrack === 'sync' ? 'on' : ''}`}
              onClick={() => setSelectedKey('sync')}
            >
              <span className={`job-dot ${syncRunning ? 'pulse' : ''}`} style={{ background: syncDotColor }} />
              <span>{bi('同步对话', 'Sync')}</span>
            </button>
          )}
        </div>
      )}

      {/* Expanded Non-Blocking Log Drawer (opens upward in-place) */}
      {expanded && (
        <div className="job-dock-panel">
          <div className="job-dock-panel-head hair-b">
            <div className="job-dock-head-info" data-testid="job-dock-head-info">
              <span className={`job-dot ${panelRunning ? 'pulse' : ''}`} style={{ background: panelDotColor }} />
              <span
                className="truncate"
                style={{ fontSize: 12.5, fontWeight: 600, flex: '0 1 auto', minWidth: 0 }}
                title={panelTitle}
              >
                {panelTitle}
              </span>
              <span className="num" style={{ fontSize: 11.5, color: 'var(--ink-3)', flexShrink: 0, whiteSpace: 'nowrap' }}>
                {panelElapsed}
              </span>
              {currentTrack === 'job' && tokenPart && (
                <span
                  className="num"
                  style={{ fontSize: 11.5, color: 'var(--ink-3)', flexShrink: 0, whiteSpace: 'nowrap' }}
                  title={tokenTitle}
                >
                  · {tokenPart}
                </span>
              )}
            </div>

            <div className="job-dock-actions" data-testid="job-dock-head-actions">
              <button
                type="button"
                className={`job-follow-btn ${followLatest ? 'on' : ''}`}
                onClick={toggleFollow}
                title={followLatest ? bi('点击暂停自动滚动', 'Pause auto-scroll') : bi('点击开启跟随最新日志', 'Follow latest logs')}
              >
                <ArrowDownToLine size={12} strokeWidth={1.7} />
                <span>{bi('跟随最新', 'Follow')}</span>
              </button>
              <button type="button" className="mac-icon-btn" onClick={copyLogs} title={bi('复制日志', 'Copy logs')}>
                <Copy size={13} strokeWidth={1.6} />
              </button>
              <button type="button" className="mac-icon-btn" onClick={() => setExpanded(false)} title={bi('收起日志', 'Collapse logs')}>
                <ChevronDown size={14} strokeWidth={1.6} />
              </button>
            </div>
          </div>

          {/* Explicit Graceful / Force Stop Bar when Analysis Job is Running */}
          {currentTrack === 'job' && job && jobRunning && (
            <div className="job-dock-subbar hair-b">
              <span
                className="truncate num"
                style={{ fontSize: 11.5, color: 'var(--ink-2)', minWidth: 0, flex: '1 1 0%', overflow: 'hidden' }}
                title={job.phase}
              >
                {isMultiBatch
                  ? bi(
                      `第 ${job.batchIndex}/${job.estimatedBatches} 批${job.remainingCount !== null ? ` · 剩 ${job.remainingCount} 条` : ''} · ${job.phase}`,
                      `Batch ${job.batchIndex}/${job.estimatedBatches}${job.remainingCount !== null ? ` · ${job.remainingCount} left` : ''} · ${job.phase}`,
                    )
                  : job.phase}
              </span>
              <div className="job-dock-actions" style={{ gap: 6 }}>
                <button
                  type="button"
                  className="mac-btn"
                  style={{ height: 24, padding: '0 8px', fontSize: 11.5 }}
                  disabled={gracefulPending}
                  onClick={() => void onStopJob(job.id, 'graceful')}
                  title={bi('等待当前批次完成入库后停止', 'Finish current batch then stop')}
                >
                  <Square size={10} strokeWidth={1.8} />
                  <span>{gracefulPending ? bi('等待本批结束…', 'Finishing batch…') : bi('本批后停', 'Stop After')}</span>
                </button>
                <button
                  type="button"
                  className="job-stop-force-btn"
                  onClick={() => void onStopJob(job.id, 'force')}
                  title={bi('立即终止当前进程，保留之前已完成批次的写入', 'Terminate immediately; keeps prior completed batches')}
                >
                  <OctagonX size={11.5} strokeWidth={1.8} />
                  <span>{bi('强制终止', 'Force Stop')}</span>
                </button>
              </div>
            </div>
          )}

          <div ref={logBoxRef} onScroll={handleScroll} className="job-dock-logs thin-scroll mono">
            {activeLogs.length === 0 ? (
              <div style={{ color: 'var(--ink-3)' }}>{bi('等待日志输出…', 'Waiting for output…')}</div>
            ) : (
              activeLogs.map((line, idx) => (
                <div key={idx} className="job-log-line">
                  {line}
                </div>
              ))
            )}
            {activeError && (
              <div className="job-log-line" style={{ color: 'var(--c-rose)' }}>
                [error] {activeError}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Compact Bottom-Right Dock Bar */}
      {currentTrack === 'job' && job ? (
        <div className={`job-dock-bar ${expanded ? 'hair-t' : ''}`}>
          <div
            className="job-dock-info"
            data-testid="job-dock-info"
            style={{ cursor: 'pointer' }}
            onClick={() => setExpanded((v) => !v)}
            title={
              `${jobCollapsedTitle}${jobCollapsedSub ? ` · ${jobCollapsedSub}` : ''}${tokenPart ? ` · ${tokenPart}` : ''}${job.phase ? `\n${job.phase}` : ''}`
            }
          >
            <span className={`job-dot ${jobRunning ? 'pulse' : ''}`} style={{ background: jobDotColor }} />
            <div className="job-dock-text">
              <span
                className="truncate num"
                style={{
                  fontSize: 12.5,
                  fontWeight: 500,
                  color: jobFailed ? 'var(--c-rose)' : 'var(--ink)',
                  flex: '0 1 auto',
                  minWidth: 0,
                }}
              >
                {jobCollapsedTitle}
              </span>
              {!expanded && jobCollapsedSub && (
                <span
                  className="truncate num"
                  style={{ fontSize: 12, color: 'var(--ink-3)', flex: '0 1 auto', minWidth: 0 }}
                >
                  {jobCollapsedSub}
                </span>
              )}
              {!expanded && tokenPart && (
                <span
                  className="num"
                  style={{ fontSize: 11.5, color: 'var(--ink-3)', flexShrink: 0, whiteSpace: 'nowrap' }}
                  title={tokenTitle}
                >
                  · {tokenPart}
                </span>
              )}
            </div>
          </div>

          <div className="job-dock-actions" data-testid="job-dock-actions">
            {showConsolidateHandoff && (
              <button
                type="button"
                className="mac-btn-ghost"
                style={{ height: 24, padding: '0 7px', fontSize: 12, color: 'var(--accent)' }}
                onClick={onRequestConsolidate}
                title={bi(
                  '多批归类已完成，点击确认后可一键合并重复事项并刷新进展总结',
                  'Multi-batch classification finished. Consolidate duplicate topics and refresh progress.',
                )}
              >
                <ListTree size={12} strokeWidth={1.6} />
                <span>{bi('整理全部事情', 'Reorganize')}</span>
              </button>
            )}

            {canUndoJob && (
              <button
                type="button"
                className="mac-btn-ghost"
                style={{ height: 24, padding: '0 7px', fontSize: 12 }}
                onClick={() => void onUndoJob(job.id)}
                title={undoTooltip}
              >
                <RotateCcw size={12} strokeWidth={1.6} />
                <span>{undoShortLabel}</span>
              </button>
            )}

            <button
              type="button"
              className="mac-btn-ghost"
              style={{
                height: 24,
                padding: '0 7px',
                fontSize: 12,
                color: expanded ? 'var(--ink)' : 'var(--ink-2)',
                background: expanded ? 'var(--hover)' : 'transparent',
              }}
              onClick={() => setExpanded((v) => !v)}
            >
              <Terminal size={12} strokeWidth={1.6} />
              <span>{expanded ? bi('收起', 'Hide') : bi('日志', 'Logs')}</span>
            </button>

            {jobRunning ? (
              gracefulPending ? (
                <button
                  type="button"
                  className="job-stop-force-btn"
                  onClick={() => void onStopJob(job.id, 'force')}
                  title={bi('立即强制终止当前批次', 'Force stop current batch immediately')}
                >
                  <OctagonX size={11.5} strokeWidth={1.8} />
                  <span>{bi('强制终止', 'Force Stop')}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="mac-btn-ghost"
                  style={{ height: 24, padding: '0 7px', fontSize: 12, color: 'var(--ink-2)' }}
                  onClick={() => void onStopJob(job.id, 'graceful')}
                  title={bi('等待本批完成入库后停止', 'Stop after current batch')}
                >
                  <Square size={10.5} strokeWidth={1.8} />
                  <span>{bi('停止', 'Stop')}</span>
                </button>
              )
            ) : (
              <button
                type="button"
                className="mac-icon-btn"
                style={{ width: 24, height: 24 }}
                onClick={() => onDismissJob(job.id)}
                title={bi('关闭', 'Dismiss')}
              >
                <X size={13.5} strokeWidth={1.6} />
              </button>
            )}
          </div>
        </div>
      ) : syncTask ? (
        <div className={`job-dock-bar ${expanded ? 'hair-t' : ''}`}>
          <div
            className="job-dock-info"
            data-testid="job-dock-info"
            style={{ cursor: 'pointer' }}
            onClick={() => setExpanded((v) => !v)}
            title={syncTask.error ?? syncCollapsedTitle}
          >
            <span className={`job-dot ${syncRunning ? 'pulse' : ''}`} style={{ background: syncDotColor }} />
            <div className="job-dock-text">
              <span
                className="truncate num"
                style={{
                  fontSize: 12.5,
                  fontWeight: 500,
                  color: syncFailed ? 'var(--c-rose)' : 'var(--ink)',
                  flex: '0 1 auto',
                  minWidth: 0,
                }}
              >
                {syncCollapsedTitle}
              </span>
              {!expanded && syncCollapsedSub && (
                <span
                  className="truncate num"
                  style={{ fontSize: 12, color: 'var(--ink-3)', flex: '0 1 auto', minWidth: 0 }}
                >
                  {syncCollapsedSub}
                </span>
              )}
            </div>
          </div>

          <div className="job-dock-actions" data-testid="job-dock-actions">
            <button
              type="button"
              className="mac-btn-ghost"
              style={{
                height: 24,
                padding: '0 7px',
                fontSize: 12,
                color: expanded ? 'var(--ink)' : 'var(--ink-2)',
                background: expanded ? 'var(--hover)' : 'transparent',
              }}
              onClick={() => setExpanded((v) => !v)}
            >
              <Terminal size={12} strokeWidth={1.6} />
              <span>{expanded ? bi('收起', 'Hide') : bi('日志', 'Logs')}</span>
            </button>

            {!syncRunning && (
              <button
                type="button"
                className="mac-icon-btn"
                style={{ width: 24, height: 24 }}
                onClick={onDismissSync}
                title={bi('关闭', 'Dismiss')}
              >
                <X size={13.5} strokeWidth={1.6} />
              </button>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
