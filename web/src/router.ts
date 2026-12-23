import { formatLocalDate } from './api.ts';
import type { ReviewTab } from './components/ReviewPage.tsx';
import type { SpaceRoute } from './components/Sidebar.tsx';

export const IS_STATIC_DEMO = import.meta.env.VITE_STATIC_DEMO === '1';

export interface UrlState {
  route: SpaceRoute;
  topicId: string | null;
  reviewTab: ReviewTab;
  reviewAnchorMs: number;
  agentFilter: string;
  sessionId: string | null;
  highlightTurnId: string | null;
}

const VALID_REVIEW_TABS = new Set<ReviewTab>(['day', 'week', 'month']);

function parseYmdNoon(raw: string | null): number | null {
  if (!raw) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(y, mo - 1, d, 12, 0, 0, 0);
  return Number.isNaN(dt.getTime()) ? null : dt.getTime();
}

export function parseLocation(
  pathname: string,
  search: string,
  fallbackNow = Date.now(),
): UrlState {
  const qs = new URLSearchParams(search);
  const rawTab = qs.get('tab');
  const reviewTab: ReviewTab =
    rawTab && VALID_REVIEW_TABS.has(rawTab as ReviewTab) ? (rawTab as ReviewTab) : 'week';
  const reviewAnchorMs = parseYmdNoon(qs.get('date')) ?? fallbackNow;
  const agentFilter = qs.get('agent')?.trim() || 'all';
  const sessionId = qs.get('session')?.trim() || null;
  const highlightTurnId = sessionId ? qs.get('turn')?.trim() || null : null;

  const cleanPath = pathname.replace(/\/+$/, '') || '/';
  const topicMatch = /^\/topics\/([^/]+)$/.exec(cleanPath);
  if (topicMatch) {
    let topicId = topicMatch[1]!;
    try {
      topicId = decodeURIComponent(topicId);
    } catch {
      // keep raw
    }
    return {
      route: 'topic',
      topicId,
      reviewTab,
      reviewAnchorMs,
      agentFilter,
      sessionId,
      highlightTurnId,
    };
  }

  if (cleanPath === '/topics') {
    return {
      route: 'topics',
      topicId: null,
      reviewTab,
      reviewAnchorMs,
      agentFilter,
      sessionId,
      highlightTurnId,
    };
  }

  if (cleanPath === '/reports' || cleanPath === '/report') {
    return {
      route: 'reports',
      topicId: null,
      reviewTab,
      reviewAnchorMs,
      agentFilter,
      sessionId,
      highlightTurnId,
    };
  }

  if (cleanPath === '/review' || cleanPath === '/calendar') {
    // Backward compatibility: redirect legacy `/calendar?tab=report` cleanly to standalone `/reports`
    if (rawTab === 'report') {
      return {
        route: 'reports',
        topicId: null,
        reviewTab: 'week',
        reviewAnchorMs,
        agentFilter,
        sessionId,
        highlightTurnId,
      };
    }
    return {
      route: 'review',
      topicId: null,
      reviewTab,
      reviewAnchorMs,
      agentFilter,
      sessionId,
      highlightTurnId,
    };
  }

  if (cleanPath === '/me' || cleanPath === '/insights') {
    return {
      route: 'me',
      topicId: null,
      reviewTab,
      reviewAnchorMs,
      agentFilter,
      sessionId,
      highlightTurnId,
    };
  }

  return {
    route: 'today',
    topicId: null,
    reviewTab,
    reviewAnchorMs,
    agentFilter,
    sessionId,
    highlightTurnId,
  };
}

export function buildUrl(state: UrlState): string {
  const qs = new URLSearchParams();
  let path = '/today';

  if (state.route === 'review') {
    path = '/calendar';
    qs.set('tab', state.reviewTab);
    qs.set('date', formatLocalDate(state.reviewAnchorMs));
    if (state.agentFilter && state.agentFilter !== 'all') {
      qs.set('agent', state.agentFilter);
    }
  } else if (state.route === 'reports') {
    path = '/reports';
  } else if (state.route === 'me') {
    path = '/insights';
  } else if (state.route === 'topics') {
    path = '/topics';
  } else if (state.route === 'topic' && state.topicId) {
    path = `/topics/${encodeURIComponent(state.topicId)}`;
  }

  if (state.sessionId) {
    qs.set('session', state.sessionId);
    if (state.highlightTurnId) {
      qs.set('turn', state.highlightTurnId);
    }
  }

  const qStr = qs.toString();
  return qStr ? `${path}?${qStr}` : path;
}

export function readLocationState(fallbackNow = Date.now()): UrlState {
  if (IS_STATIC_DEMO) {
    const rawHash = window.location.hash.replace(/^#/, '');
    if (!rawHash || !rawHash.startsWith('/')) {
      return parseLocation('/today', '', fallbackNow);
    }
    const qIdx = rawHash.indexOf('?');
    const pathname = qIdx >= 0 ? rawHash.slice(0, qIdx) : rawHash;
    const search = qIdx >= 0 ? rawHash.slice(qIdx) : '';
    return parseLocation(pathname, search, fallbackNow);
  }
  return parseLocation(window.location.pathname, window.location.search, fallbackNow);
}

export function formatBrowserUrl(state: UrlState): string {
  const rel = buildUrl(state);
  return IS_STATIC_DEMO ? `#${rel}` : rel;
}

export function currentBrowserUrl(): string {
  return IS_STATIC_DEMO ? window.location.hash || '' : `${window.location.pathname}${window.location.search}`;
}
