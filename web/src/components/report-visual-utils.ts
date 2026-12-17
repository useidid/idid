// Pure, DOM-free parsing and aggregation helpers for ReportVisualView.
// Kept zero-dependency so both Vite (browser) and Node 22 strip-types unit tests can import it directly.

export interface ParsedReportCard {
  id: string;
  index: string;
  title: string;
  stat: string | null;
  bodyMarkdown: string;
}

export interface ParsedReportSection {
  id: string;
  index: string;
  title: string;
  introMarkdown: string;
  cards: ParsedReportCard[];
  bodyMarkdown: string;
}

export interface ParsedReportDocument {
  leadTitle: string | null;
  leadMarkdown: string | null;
  sections: ParsedReportSection[];
  /** Non-null when the report contains zero `##` headings (or is empty). */
  fallbackMarkdown: string | null;
}

const LEAD_HEADING_RE =
  /^(?:核心摘要|年度总览|年度概览|本周概览|本月概览|今日概览|总览|概览|摘要|Executive\s+Summary|Annual\s+Overview|Overview|Summary)(?:\s*[（(].*[）)])?$/i;

const LEADING_NUM_H2_RE = /^(?:[一二三四五六七八九十百]+[、.．]\s*|\d{1,2}[.、)）]\s*|\d{2}\s+)/;
const LEADING_NUM_H3_RE = /^(?:\d{1,2}[.、)）]\s*|\d{2}\s+)/;
const TRAILING_PAREN_RE = /^(.*?)\s*[（(]([^（）()]{3,})[）)]\s*$/;
const STAT_LIKE_RE =
  /\d|[%·]|已完成|进行中|持续迭代|长期维护|已落地|已发版|已闭环|已上线|待跟进|sessions?\b|done\b|active\b/i;

function stripHeadingNumber(raw: string, re: RegExp): string {
  const trimmed = raw.trim();
  const stripped = trimmed.replace(re, '').trim();
  return stripped || trimmed;
}

function splitCardTitleAndStat(rawHeading: string): { title: string; stat: string | null } {
  const cleaned = stripHeadingNumber(rawHeading, LEADING_NUM_H3_RE);
  const match = TRAILING_PAREN_RE.exec(cleaned);
  if (match) {
    const base = (match[1] ?? '').trim();
    const paren = (match[2] ?? '').trim();
    if (base && STAT_LIKE_RE.test(paren)) {
      return { title: base, stat: paren };
    }
  }
  return { title: cleaned, stat: null };
}

function trimTrailingRule(markdown: string): string {
  const lines = markdown.trim().split('\n');
  while (lines.length > 0 && /^[-*_]{3,}$/.test(lines[lines.length - 1]!.trim())) {
    lines.pop();
    while (lines.length > 0 && !lines[lines.length - 1]!.trim()) lines.pop();
  }
  return lines.join('\n').trim();
}

function updateFenceState(trimmed: string, fenceChar: string | null, fenceLen: number): [string | null, number] {
  const m = /^(`{3,}|~{3,})/.exec(trimmed);
  if (!m) return [fenceChar, fenceLen];
  const token = m[1]!;
  if (fenceChar === null) return [token[0]!, token.length];
  if (token[0] === fenceChar && token.length >= fenceLen && trimmed === token) return [null, 0];
  return [fenceChar, fenceLen];
}

/**
 * Splits a report's Markdown body into an optional lead summary card and ordered `##` sections
 * (each optionally split into `###` sub-cards with trailing bracket stats extracted).
 * Never drops content or invents sections that are not present in the source Markdown.
 */
export function parseReportMarkdown(body: string): ParsedReportDocument {
  const normalized = (body ?? '').replace(/\r\n/g, '\n');
  if (!normalized.trim()) {
    return { leadTitle: null, leadMarkdown: null, sections: [], fallbackMarkdown: '' };
  }

  const lines = normalized.split('\n');
  let startIdx = 0;
  while (startIdx < lines.length && !lines[startIdx]!.trim()) startIdx += 1;
  // Drop a single leading `# Title` because the page article header already displays the report title.
  if (startIdx < lines.length && /^#\s+.+$/.test(lines[startIdx]!.trim())) {
    startIdx += 1;
    while (startIdx < lines.length && !lines[startIdx]!.trim()) startIdx += 1;
  }

  const prefaceLines: string[] = [];
  const rawSections: { rawTitle: string; lines: string[]; hasH3: boolean }[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    const [nextChar, nextLen] = updateFenceState(trimmed, fenceChar, fenceLen);
    const inFence = fenceChar !== null || nextChar !== null;
    if (fenceChar === null && nextChar !== null) {
      fenceChar = nextChar;
      fenceLen = nextLen;
    } else if (fenceChar !== null && nextChar === null) {
      fenceChar = null;
      fenceLen = 0;
    }

    if (!inFence) {
      const h2 = /^##\s+(.+)$/.exec(trimmed);
      if (h2) {
        rawSections.push({ rawTitle: h2[1]!.trim(), lines: [], hasH3: false });
        continue;
      }
      if (/^###\s+(.+)$/.test(trimmed) && rawSections.length > 0) {
        rawSections[rawSections.length - 1]!.hasH3 = true;
      }
    }

    if (rawSections.length === 0) {
      prefaceLines.push(line);
    } else {
      rawSections[rawSections.length - 1]!.lines.push(line);
    }
  }

  const preface = trimTrailingRule(prefaceLines.join('\n'));
  if (rawSections.length === 0) {
    return {
      leadTitle: null,
      leadMarkdown: null,
      sections: [],
      fallbackMarkdown: preface,
    };
  }

  let leadTitle: string | null = null;
  let leadMarkdown: string | null = preface || null;
  let secStart = 0;

  const first = rawSections[0]!;
  const firstCleanTitle = stripHeadingNumber(first.rawTitle, LEADING_NUM_H2_RE);
  if (!first.hasH3 && LEAD_HEADING_RE.test(firstCleanTitle)) {
    const firstBody = trimTrailingRule(first.lines.join('\n'));
    if (firstBody || preface) {
      leadTitle = firstCleanTitle;
      leadMarkdown = [preface, firstBody].filter(Boolean).join('\n\n');
      secStart = 1;
    }
  }

  const sections: ParsedReportSection[] = [];
  for (let si = secStart; si < rawSections.length; si += 1) {
    const rawSec = rawSections[si]!;
    const outIdx = sections.length;
    const secId = `report-sec-${outIdx}`;
    const secIndex = String(outIdx + 1).padStart(2, '0');
    const secTitle = stripHeadingNumber(rawSec.rawTitle, LEADING_NUM_H2_RE);

    if (!rawSec.hasH3) {
      sections.push({
        id: secId,
        index: secIndex,
        title: secTitle,
        introMarkdown: '',
        cards: [],
        bodyMarkdown: trimTrailingRule(rawSec.lines.join('\n')),
      });
      continue;
    }

    const introLines: string[] = [];
    const rawCards: { rawTitle: string; lines: string[] }[] = [];
    let cFenceChar: string | null = null;
    let cFenceLen = 0;

    for (const line of rawSec.lines) {
      const trimmed = line.trim();
      const [nc, nl] = updateFenceState(trimmed, cFenceChar, cFenceLen);
      const inFence = cFenceChar !== null || nc !== null;
      if (cFenceChar === null && nc !== null) {
        cFenceChar = nc;
        cFenceLen = nl;
      } else if (cFenceChar !== null && nc === null) {
        cFenceChar = null;
        cFenceLen = 0;
      }

      if (!inFence) {
        const h3 = /^###\s+(.+)$/.exec(trimmed);
        if (h3) {
          rawCards.push({ rawTitle: h3[1]!.trim(), lines: [] });
          continue;
        }
      }

      if (rawCards.length === 0) introLines.push(line);
      else rawCards[rawCards.length - 1]!.lines.push(line);
    }

    const cards: ParsedReportCard[] = rawCards.map((rc, ci) => {
      const { title, stat } = splitCardTitleAndStat(rc.rawTitle);
      return {
        id: `${secId}-card-${ci}`,
        index: String(ci + 1).padStart(2, '0'),
        title,
        stat,
        bodyMarkdown: trimTrailingRule(rc.lines.join('\n')),
      };
    });

    sections.push({
      id: secId,
      index: secIndex,
      title: secTitle,
      introMarkdown: trimTrailingRule(introLines.join('\n')),
      cards,
      bodyMarkdown: '',
    });
  }

  return {
    leadTitle,
    leadMarkdown,
    sections,
    fallbackMarkdown: null,
  };
}

export interface BulletBadgeMatch {
  label: string;
  tone: 'neutral' | 'keep' | 'cut';
  rest: string;
}

const KEEP_CUT_RE =
  /^(?:【(延续|减法)】|\*\*(延续|减法)\*\*\s*[:：]|\[(Keep|Cut)\]|\*\*(Keep|Cut)\*\*\s*:)\s*(.+)$/i;

const NEUTRAL_BADGE_RE =
  /^\*\*(结果|卡点|下一步|后续|关键转折|变化|Outcome|Result|Blocker|Next|Next\s+step|Turning\s+point|Shift|Change)\*\*\s*[:：]\s*(.+)$/i;

/**
 * Extracts a restrained inline label badge from a report bullet item ONLY when
 * it starts with an explicit known tag (e.g. `**结果**：`, `【延续】`, `**Next**:`).
 */
export function extractBulletBadge(itemText: string): BulletBadgeMatch | null {
  const trimmed = itemText.trim();
  const kc = KEEP_CUT_RE.exec(trimmed);
  if (kc) {
    const rawLabel = (kc[1] ?? kc[2] ?? kc[3] ?? kc[4] ?? '').trim();
    const rest = (kc[5] ?? '').trim();
    if (!rawLabel || !rest) return null;
    const isKeep = rawLabel === '延续' || rawLabel.toLowerCase() === 'keep';
    return { label: rawLabel, tone: isKeep ? 'keep' : 'cut', rest };
  }
  const nb = NEUTRAL_BADGE_RE.exec(trimmed);
  if (nb) {
    const label = (nb[1] ?? '').trim();
    const rest = (nb[2] ?? '').trim();
    if (!label || !rest) return null;
    return { label, tone: 'neutral', rest };
  }
  return null;
}

export interface ReportDayStat {
  date: string;
  focusTimeMs: number;
  agentTimeMs: number;
  turns?: number;
}

export interface ReportHourStat {
  hour: number;
  focusTimeMs: number;
  humanInputs?: number;
}

export interface ReportHighlights {
  activeDays: number;
  longestStreakDays: number;
  longestStreakRange: { start: string; end: string } | null;
  peakDay: { date: string; focusTimeMs: number } | null;
  peakHour: { hour: number; focusTimeMs: number } | null;
  totalTokens: number;
  latestNight: { date: string; time: string } | null;
}

function ymdToDayIndex(ymd: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  if (!m) return null;
  return Math.round(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000);
}

function dayIndexToYmd(idx: number): string {
  return new Date(idx * 86_400_000).toISOString().slice(0, 10);
}

export function computeReportHighlights(opts: {
  byDay: ReportDayStat[];
  byHour: ReportHourStat[];
  tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | null;
  annual?: {
    activeDays: number;
    longestStreakDays: number;
    peakDay: { date: string; focusTimeMs: number } | null;
    totalTokens: number;
    latestNight: { date: string; time: string } | null;
  } | null;
}): ReportHighlights {
  const activeDayList: { idx: number; date: string; focus: number; agent: number }[] = [];
  const seen = new Set<string>();
  for (const d of opts.byDay) {
    if (seen.has(d.date)) continue;
    const isActive = d.focusTimeMs > 0 || d.agentTimeMs > 0 || (d.turns ?? 0) > 0;
    if (!isActive) continue;
    const idx = ymdToDayIndex(d.date);
    if (idx === null) continue;
    seen.add(d.date);
    activeDayList.push({ idx, date: d.date, focus: d.focusTimeMs, agent: d.agentTimeMs });
  }
  activeDayList.sort((a, b) => a.idx - b.idx);

  let bestLen = 0;
  let bestRange: { start: string; end: string } | null = null;
  let curLen = 0;
  let curStart = '';
  let prevIdx = -1;
  for (const item of activeDayList) {
    if (curLen === 0 || item.idx !== prevIdx + 1) {
      curLen = 1;
      curStart = item.date;
    } else {
      curLen += 1;
    }
    if (curLen > bestLen) {
      bestLen = curLen;
      bestRange = { start: curStart, end: item.date };
    }
    prevIdx = item.idx;
  }

  let peakDay: { date: string; focusTimeMs: number } | null = null;
  for (const item of activeDayList) {
    if (item.focus > 0 && (!peakDay || item.focus > peakDay.focusTimeMs)) {
      peakDay = { date: item.date, focusTimeMs: item.focus };
    }
  }
  if (!peakDay && activeDayList.length > 0) {
    let bestAgent = activeDayList[0]!;
    for (const item of activeDayList) {
      if (item.agent > bestAgent.agent) bestAgent = item;
    }
    if (bestAgent.agent > 0) {
      peakDay = { date: bestAgent.date, focusTimeMs: bestAgent.focus };
    }
  }

  let peakHour: { hour: number; focusTimeMs: number } | null = null;
  for (const h of opts.byHour) {
    if (h.focusTimeMs > 0 && (!peakHour || h.focusTimeMs > peakHour.focusTimeMs)) {
      peakHour = { hour: h.hour, focusTimeMs: h.focusTimeMs };
    }
  }
  if (!peakHour) {
    let bestInputs = 0;
    for (const h of opts.byHour) {
      const cnt = h.humanInputs ?? 0;
      if (cnt > bestInputs) {
        bestInputs = cnt;
        peakHour = { hour: h.hour, focusTimeMs: h.focusTimeMs };
      }
    }
  }

  const computedTokens =
    (opts.tokens?.input ?? 0) +
    (opts.tokens?.output ?? 0) +
    (opts.tokens?.cacheRead ?? 0) +
    (opts.tokens?.cacheWrite ?? 0);

  if (opts.annual) {
    return {
      activeDays: opts.annual.activeDays,
      longestStreakDays: opts.annual.longestStreakDays,
      longestStreakRange: bestLen === opts.annual.longestStreakDays ? bestRange : null,
      peakDay: opts.annual.peakDay ?? peakDay,
      peakHour,
      totalTokens: opts.annual.totalTokens > 0 ? opts.annual.totalTokens : computedTokens,
      latestNight: opts.annual.latestNight,
    };
  }

  return {
    activeDays: activeDayList.length,
    longestStreakDays: bestLen,
    longestStreakRange: bestRange,
    peakDay,
    peakHour,
    totalTokens: computedTokens,
    latestNight: null,
  };
}

export type RhythmGranularity = 'hour' | 'day' | 'month';

export interface RhythmBucket {
  key: string;
  label: string;
  fullLabel: string;
  focusTimeMs: number;
  agentTimeMs: number;
  sessions?: number;
  isPeak: boolean;
}

export interface RhythmSeries {
  granularity: RhythmGranularity;
  buckets: RhythmBucket[];
  peakIdx: number;
  metric: 'focus' | 'agent';
}

const MONTHS_EN_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW_ZH_SHORT = ['日', '一', '二', '三', '四', '五', '六'];
const DOW_EN_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function buildRhythmSeries(opts: {
  startYmd: string;
  endInclusiveYmd: string;
  days: number;
  fullCalendarYear: number | null;
  byDay: ReportDayStat[];
  byHour: ReportHourStat[];
  annualByMonth?: { month: number; focusTimeMs: number; sessions: number }[] | null;
  isEn: boolean;
}): RhythmSeries {
  const buckets: RhythmBucket[] = [];
  let granularity: RhythmGranularity;

  if (opts.days <= 1) {
    granularity = 'hour';
    const hourMap = new Map(opts.byHour.map((h) => [h.hour, h]));
    for (let hr = 0; hr < 24; hr += 1) {
      const rec = hourMap.get(hr);
      const hh = String(hr).padStart(2, '0');
      const hhNext = String((hr + 1) % 24).padStart(2, '0');
      buckets.push({
        key: hh,
        label: hr === 0 || hr === 6 || hr === 12 || hr === 18 ? String(hr) : '',
        fullLabel: `${hh}:00–${hhNext}:00`,
        focusTimeMs: rec?.focusTimeMs ?? 0,
        agentTimeMs: 0,
        isPeak: false,
      });
    }
  } else if (opts.days <= 60) {
    granularity = 'day';
    const dayMap = new Map(opts.byDay.map((d) => [d.date, d]));
    const startIdx = ymdToDayIndex(opts.startYmd);
    const endIdx = ymdToDayIndex(opts.endInclusiveYmd);
    if (startIdx !== null && endIdx !== null && endIdx >= startIdx) {
      const span = Math.min(60, endIdx - startIdx + 1);
      for (let i = 0; i < span; i += 1) {
        const idx = startIdx + i;
        const ymd = dayIndexToYmd(idx);
        const rec = dayMap.get(ymd);
        const mm = ymd.slice(5, 7);
        const dd = Number(ymd.slice(8, 10));
        const ddStr = ymd.slice(8, 10);
        const dow = new Date(idx * 86_400_000).getUTCDay();
        let label = '';
        if (span === 7) {
          label = opts.isEn ? DOW_EN_SHORT[dow]! : DOW_ZH_SHORT[dow]!;
        } else if (span < 7) {
          label = `${Number(mm)}/${dd}`;
        } else if (span <= 31) {
          if (dd === 1 || dd === 5 || dd === 10 || dd === 15 || dd === 20 || dd === 25 || dd === 30) {
            label = String(dd);
          }
        } else if (i === 0 || i === span - 1 || i % 10 === 0) {
          label = `${Number(mm)}/${dd}`;
        }
        buckets.push({
          key: ymd,
          label,
          fullLabel: `${mm}/${ddStr}`,
          focusTimeMs: rec?.focusTimeMs ?? 0,
          agentTimeMs: rec?.agentTimeMs ?? 0,
          isPeak: false,
        });
      }
    }
  } else {
    granularity = 'month';
    const monthAgg = new Map<string, { focus: number; agent: number }>();
    for (const d of opts.byDay) {
      const ym = d.date.slice(0, 7);
      const cur = monthAgg.get(ym) ?? { focus: 0, agent: 0 };
      cur.focus += d.focusTimeMs;
      cur.agent += d.agentTimeMs;
      monthAgg.set(ym, cur);
    }
    const annualMonthMap = new Map<number, { focusTimeMs: number; sessions: number }>();
    if (opts.annualByMonth) {
      for (const m of opts.annualByMonth) {
        annualMonthMap.set(m.month, { focusTimeMs: m.focusTimeMs, sessions: m.sessions });
      }
    }

    const ymList: string[] = [];
    if (opts.fullCalendarYear !== null) {
      for (let m = 1; m <= 12; m += 1) {
        ymList.push(`${opts.fullCalendarYear}-${String(m).padStart(2, '0')}`);
      }
    } else {
      const sy = Number(opts.startYmd.slice(0, 4));
      const sm = Number(opts.startYmd.slice(5, 7));
      const ey = Number(opts.endInclusiveYmd.slice(0, 4));
      const em = Number(opts.endInclusiveYmd.slice(5, 7));
      if (Number.isInteger(sy) && Number.isInteger(sm) && Number.isInteger(ey) && Number.isInteger(em)) {
        let cy = sy;
        let cm = sm;
        let guard = 0;
        while ((cy < ey || (cy === ey && cm <= em)) && guard < 36) {
          ymList.push(`${cy}-${String(cm).padStart(2, '0')}`);
          cm += 1;
          if (cm > 12) {
            cm = 1;
            cy += 1;
          }
          guard += 1;
        }
      }
    }

    const multiYear = ymList.length > 0 && ymList[0]!.slice(0, 4) !== ymList[ymList.length - 1]!.slice(0, 4);
    for (let i = 0; i < ymList.length; i += 1) {
      const ym = ymList[i]!;
      const yr = ym.slice(0, 4);
      const mNum = Number(ym.slice(5, 7));
      const agg = monthAgg.get(ym);
      const ann = opts.fullCalendarYear !== null ? annualMonthMap.get(mNum) : undefined;
      const focusTimeMs = agg && agg.focus > 0 ? agg.focus : (ann?.focusTimeMs ?? 0);
      const agentTimeMs = agg?.agent ?? 0;
      const sparseSkip = ymList.length > 14 && i % 2 === 1 && i !== ymList.length - 1;
      const baseShort = opts.isEn ? MONTHS_EN_SHORT[mNum - 1]! : `${mNum}月`;
      buckets.push({
        key: ym,
        label: sparseSkip ? '' : multiYear && mNum === 1 ? `${yr.slice(2)}/${mNum}` : baseShort,
        fullLabel: multiYear
          ? opts.isEn
            ? `${MONTHS_EN_SHORT[mNum - 1]} ${yr}`
            : `${yr} 年 ${mNum} 月`
          : opts.isEn
            ? MONTHS_EN_SHORT[mNum - 1]!
            : `${mNum} 月`,
        focusTimeMs,
        agentTimeMs,
        ...(ann ? { sessions: ann.sessions } : {}),
        isPeak: false,
      });
    }
  }

  let peakIdx = -1;
  let maxFocus = 0;
  for (let i = 0; i < buckets.length; i += 1) {
    if (buckets[i]!.focusTimeMs > maxFocus) {
      maxFocus = buckets[i]!.focusTimeMs;
      peakIdx = i;
    }
  }
  let metric: 'focus' | 'agent' = 'focus';
  if (maxFocus === 0) {
    let maxAgent = 0;
    for (let i = 0; i < buckets.length; i += 1) {
      if (buckets[i]!.agentTimeMs > maxAgent) {
        maxAgent = buckets[i]!.agentTimeMs;
        peakIdx = i;
      }
    }
    if (maxAgent > 0) metric = 'agent';
  }
  if (peakIdx >= 0) {
    buckets[peakIdx]!.isPeak = true;
  }

  return { granularity, buckets, peakIdx, metric };
}

/**
 * True when topic grouping contains zero classified topics with activity
 * (i.e. empty or only unlinked/ad-hoc buckets), so the chart should fall back to repo grouping.
 */
export function shouldFallbackToRepoGroups(
  groups: { id: string | null; focusTimeMs: number; agentTimeMs: number; sessions: number }[],
): boolean {
  const active = groups.filter((g) => g.sessions > 0 || g.focusTimeMs > 0 || g.agentTimeMs > 0);
  if (active.length === 0) return true;
  return active.every((g) => g.id === null || g.id === '__adhoc__');
}

function normalizeMatchKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\-_/·•:：()（）\[\]【】,.，。'"`]+/g, '')
    .trim();
}

/**
 * Finds the best matching `###` card ID for a group/repo row so clicking the bar scrolls smoothly to it.
 * Returns null when there is no confident match (never produces a dead link).
 */
export function matchGroupToCardId(
  groupName: string,
  cards: { id: string; title: string }[],
): string | null {
  const needle = normalizeMatchKey(groupName);
  if (needle.length < 2) return null;
  for (const c of cards) {
    if (normalizeMatchKey(c.title) === needle) return c.id;
  }
  for (const c of cards) {
    const hay = normalizeMatchKey(c.title);
    if (hay.length >= 2 && (hay.includes(needle) || needle.includes(hay))) {
      return c.id;
    }
  }
  return null;
}

export function formatShortYmd(ymd: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return `${ymd.slice(5, 7)}/${ymd.slice(8, 10)}`;
  return ymd;
}
