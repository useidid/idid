import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { isoWeekNumber } from './api.ts';
import type { StalledReason, TopicStatus } from './api.ts';

export type Lang = 'zh' | 'en';

export const LANG_STORAGE_KEY = 'idid_lang_v1';

export function detectInitialLang(): Lang {
  try {
    const saved = localStorage.getItem(LANG_STORAGE_KEY);
    if (saved === 'zh' || saved === 'en') return saved;
  } catch {
    // ignore
  }
  if (typeof navigator !== 'undefined' && navigator.language) {
    return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
  }
  return 'zh';
}

export function getStoredLang(): Lang {
  return detectInitialLang();
}

const MONTHS_EN_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_EN_LONG = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const WEEKDAYS_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DOW_MON_ZH = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const DOW_MON_EN = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export interface I18nValue {
  lang: Lang;
  isEn: boolean;
  setLang: (next: Lang) => void;
  bi: (zh: string, en: string) => string;
  dowMon: readonly string[];
  statusLabel: (status: TopicStatus) => string;
  stalledReasonLabel: (reason: StalledReason, idleDays: number) => string;
  manualBadge: {
    label: string;
    restoreLabel: string;
    tooltip: string;
    restoredToast: string;
  };
  fmtDuration: (ms: number) => string;
  fmtDurationLong: (ms: number) => string;
  fmtTodayHeading: (ms: number) => string;
  fmtFullDate: (ms: number) => string;
  fmtMonthDay: (ymdOrMs: string | number) => string;
  fmtWeekPeriod: (weekStartMs: number, weekEndInclusiveMs: number) => string;
  fmtMonthPeriod: (ms: number) => string;
  fmtReviewWeekTitle: (anchorMs: number) => string;
  fmtReviewMonthTitle: (anchorMs: number) => string;
  fmtPeakHours: (byHour: { hour: number; humanInputs: number; focusTimeMs: number }[]) => string;
  pluginCopy: (plugin: { id: string; name: string; description: string }) => { name: string; description: string };
}

const BUILTIN_PLUGIN_COPY: Record<string, { zhName: string; enName: string; zhDesc: string; enDesc: string }> = {
  idid: {
    zhName: '通用回顾助手',
    enName: 'idid Review Assistant',
    zhDesc: '回顾跨机跨 Agent 历史对话，完成统计、归类、进展整理与周期总结。',
    enDesc: 'Review AI sessions across machines and agents: stats, classification, progress tracking, and periodic reports.',
  },
  'auto-classify': {
    zhName: '归类新对话',
    enName: 'Classify New',
    zhDesc: '把新对话归进对应事情并补上小结与初始进展。',
    enDesc: 'Assign new or updated sessions to topics with concise summaries and initial progress.',
  },
  'topic-consolidate': {
    zhName: '整理全部事情',
    enName: 'Reorganize Topics',
    zhDesc: '合并重复、拆开混杂、调整层级并刷新各事情进展。',
    enDesc: 'Merge duplicates, split mixed topics, tidy hierarchy, and refresh active progress.',
  },
  'topic-progress': {
    zhName: '更新事情进展总结',
    enName: 'Refresh Topic Progress',
    zhDesc: '汇总单个事情的当前现状、下一步建议与带原话链接的关键阶段节点。',
    enDesc: 'Summarize a topic’s current status, next steps, and dated milestones linked back to session transcripts.',
  },
  'weekly-report': {
    zhName: '周期工作报告',
    enName: 'Periodic Work Report',
    zhDesc: '基于真实统计与对话记录生成大白话日报/周报/月报/年报，附可点击原文链接。',
    enDesc: 'Generate a plain-language daily, weekly, monthly, or annual report grounded in exact stats and clickable source links.',
  },
  'daily-plan': {
    zhName: '今日计划',
    enName: 'Daily Plan',
    zhDesc: '结合昨日对话尾声与当前进行中、搁置和待开始的事情，整理 3–5 条今日优先项。',
    enDesc: 'Combine yesterday’s wrap-up with active, stalled, and planned topics into 3–5 priorities for today.',
  },
  'self-mirror': {
    zhName: '协作习惯复盘',
    enName: 'Collaboration Review',
    zhDesc: '只读你亲手发出的提问，温和盘点近期与 AI 协作的表达与分工习惯。',
    enDesc: 'Review only your own prompts to spot collaboration patterns and practical ways to work smoother with AI.',
  },
  'insight-double-loop': {
    zhName: '习惯与规则',
    enName: 'Habits & Rules',
    zhDesc: '从反复返工的对话里，总结出可以直接写进 AGENTS.md 的协作规则。',
    enDesc: 'Spot recurring rework habits and turn them into rules for AGENTS.md.',
  },
  'insight-drucker': {
    zhName: '时间与投入',
    enName: 'Time & Focus',
    zhDesc: '看清时间花在主线还是杂活上，找出最值得投入的事。',
    enDesc: 'See whether your time goes to core work or distractions, and spot what pays off most.',
  },
  'insight-munger': {
    zhName: '决策与取舍',
    enName: 'Decisions & Trade-offs',
    zhDesc: '回顾关键方案的改动和弯路，看看哪些早点做减法更好。',
    enDesc: 'Review key design pivots and detours to see where simplifying earlier would have helped.',
  },
  'insight-aar': {
    zhName: '卡点与作息',
    enName: 'Blockers & Habits',
    zhDesc: '找出经常卡住、报错中断和深夜加班的原因。',
    enDesc: 'Find what triggers stuck loops, tool errors, and late-night sessions.',
  },
};

const I18nContext = createContext<I18nValue | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(detectInitialLang);

  useEffect(() => {
    try {
      document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    } catch {
      // ignore
    }
  }, [lang]);

  const setLang = useCallback((next: Lang) => {
    setLangState(next);
    try {
      localStorage.setItem(LANG_STORAGE_KEY, next);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    }
  }, [lang]);

  const value = useMemo<I18nValue>(() => {
    const isEn = lang === 'en';
    const bi = (zh: string, en: string) => (isEn ? en : zh);

    const statusLabel = (status: TopicStatus): string => {
      switch (status) {
        case 'planned':
          return isEn ? 'Planned' : '待开始';
        case 'active':
          return isEn ? 'Active' : '进行中';
        case 'done':
          return isEn ? 'Done' : '已完成';
        case 'stalled':
          return isEn ? 'Stalled' : '已搁置';
        case 'archived':
          return isEn ? 'Archived' : '已归档';
      }
    };

    const stalledReasonLabel = (reason: StalledReason, idleDays: number): string => {
      const base =
        reason === 'interrupted'
          ? isEn
            ? 'Interrupted'
            : '中途中断'
          : reason === 'failed'
            ? isEn
              ? 'Failed'
              : '执行失败'
            : isEn
              ? 'Stalled'
              : '已搁置';
      if (idleDays <= 0) return base;
      return isEn ? `${base} · idle ${idleDays}d` : `${base} · 停了 ${idleDays} 天`;
    };

    const fmtDuration = (ms: number): string => {
      if (!ms || ms < 30_000) return '0m';
      const mins = Math.round(ms / 60_000);
      if (mins < 60) return `${mins}m`;
      const h = Math.floor(mins / 60);
      const m = mins % 60;
      return m === 0 ? `${h}h` : `${h}h ${m}m`;
    };

    const fmtDurationLong = (ms: number): string => {
      if (!ms || ms < 30_000) return isEn ? '0 min' : '0 分钟';
      const mins = Math.round(ms / 60_000);
      const h = Math.floor(mins / 60);
      const m = mins % 60;
      if (!h) return isEn ? `${m} min` : `${m} 分钟`;
      if (!m) return isEn ? `${h}h` : `${h} 小时`;
      return `${h}h ${m}m`;
    };

    const fmtTodayHeading = (ms: number): string => {
      const d = new Date(ms);
      if (isEn) {
        return `${WEEKDAYS_EN[d.getDay()]}, ${MONTHS_EN_SHORT[d.getMonth()]} ${d.getDate()}`;
      }
      return `${d.getMonth() + 1} 月 ${d.getDate()} 日 · ${WEEKDAYS_ZH[d.getDay()]}`;
    };

    const fmtFullDate = (ms: number): string => {
      const d = new Date(ms);
      if (isEn) {
        return `${MONTHS_EN_SHORT[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
      }
      return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
    };

    const fmtMonthDay = (ymdOrMs: string | number): string => {
      let month: number;
      let day: number;
      if (typeof ymdOrMs === 'number') {
        const d = new Date(ymdOrMs);
        month = d.getMonth() + 1;
        day = d.getDate();
      } else {
        const parts = ymdOrMs.split('-').map(Number);
        month = parts[1] || 1;
        day = parts[2] || 1;
      }
      if (isEn) return `${MONTHS_EN_SHORT[month - 1] ?? month} ${day}`;
      return `${month}/${day}`;
    };

    const fmtWeekPeriod = (weekStartMs: number, weekEndInclusiveMs: number): string => {
      const start = new Date(weekStartMs);
      const end = new Date(weekEndInclusiveMs);
      const wk = isoWeekNumber(weekStartMs);
      if (isEn) {
        const sameMonth = start.getMonth() === end.getMonth();
        const range = sameMonth
          ? `${MONTHS_EN_SHORT[start.getMonth()]} ${start.getDate()}–${end.getDate()}`
          : `${MONTHS_EN_SHORT[start.getMonth()]} ${start.getDate()}–${MONTHS_EN_SHORT[end.getMonth()]} ${end.getDate()}`;
        return `Week ${wk}, ${start.getFullYear()} · ${range}`;
      }
      return `${start.getFullYear()} 年第 ${wk} 周 · ${start.getMonth() + 1}/${start.getDate()}–${end.getMonth() + 1}/${end.getDate()}`;
    };

    const fmtMonthPeriod = (ms: number): string => {
      const d = new Date(ms);
      if (isEn) return `${MONTHS_EN_LONG[d.getMonth()]} ${d.getFullYear()}`;
      return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月`;
    };

    const fmtReviewWeekTitle = (anchorMs: number): string => {
      const d = new Date(anchorMs);
      const wk = isoWeekNumber(anchorMs);
      if (isEn) return `${MONTHS_EN_SHORT[d.getMonth()]} · Week ${wk}`;
      return `${d.getMonth() + 1} 月 · 第 ${wk} 周`;
    };

    const fmtReviewMonthTitle = (anchorMs: number): string => fmtMonthPeriod(anchorMs);

    const fmtPeakHours = (byHour: { hour: number; humanInputs: number; focusTimeMs: number }[]): string => {
      const ranked = [...byHour]
        .filter((h) => h.humanInputs > 0 || h.focusTimeMs > 0)
        .sort((a, b) => b.humanInputs - a.humanInputs || b.focusTimeMs - a.focusTimeMs);
      if (ranked.length === 0) return isEn ? 'No peak yet' : '暂无活跃高峰';
      const picks: number[] = [ranked[0]!.hour];
      const second = ranked.find((h) => Math.abs(h.hour - picks[0]!) >= 3);
      if (second) picks.push(second.hour);
      picks.sort((a, b) => a - b);
      const hoursStr = picks.map((h) => `${String(h).padStart(2, '0')}:00`).join(' · ');
      return isEn ? `Peak ${hoursStr}` : `高峰 ${hoursStr}`;
    };

    return {
      lang,
      isEn,
      setLang,
      bi,
      dowMon: isEn ? DOW_MON_EN : DOW_MON_ZH,
      statusLabel,
      stalledReasonLabel,
      manualBadge: {
        label: isEn ? 'Manual' : '不自动覆盖',
        restoreLabel: isEn ? 'Auto-update' : '允许自动更新',
        tooltip: isEn
          ? "Your manual edits won't be overwritten automatically. Click to re-enable auto-updates."
          : '你手动修改过的内容不会被自动整理覆盖，点击可恢复自动更新',
        restoredToast: isEn ? 'Auto-updates re-enabled' : '已恢复允许自动更新',
      },
      fmtDuration,
      fmtDurationLong,
      fmtTodayHeading,
      fmtFullDate,
      fmtMonthDay,
      fmtWeekPeriod,
      fmtMonthPeriod,
      fmtReviewWeekTitle,
      fmtReviewMonthTitle,
      fmtPeakHours,
      pluginCopy: (plugin) => {
        const hit = BUILTIN_PLUGIN_COPY[plugin.id];
        if (!hit) return { name: plugin.name, description: plugin.description };
        return {
          name: isEn ? hit.enName : hit.zhName,
          description: isEn ? hit.enDesc : hit.zhDesc,
        };
      },
    };
  }, [lang, setLang]);

  return createElement(I18nContext.Provider, { value }, children);
}

export function useI18n(): I18nValue {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error('useI18n must be used within I18nProvider');
  return ctx;
}
