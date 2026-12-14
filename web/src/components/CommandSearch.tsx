import { useEffect, useState } from 'react';
import { Search } from 'lucide-react';
import { api, stripMarkdown } from '../api.ts';
import type { ScopeFilter, SearchHit } from '../api.ts';
import { useI18n } from '../i18n.ts';
import { AgentMark, getAgentMeta } from './AgentBadge.tsx';

interface CommandSearchProps {
  open: boolean;
  workScope?: ScopeFilter;
  onClose: () => void;
  onSelectTopic: (topicId: string) => void;
  onOpenSession: (sessionId: string, turnId: string | null) => void;
}

export function CommandSearch({ open, workScope = 'all', onClose, onSelectTopic, onOpenSession }: CommandSearchProps) {
  const { bi } = useI18n();
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setHits([]);
      return;
    }
    const q = query.trim();
    if (!q) {
      setHits([]);
      return;
    }
    let alive = true;
    setLoading(true);
    const timer = setTimeout(() => {
      api
        .search(q, workScope)
        .then((res) => {
          if (alive) setHits(res.hits);
        })
        .catch(() => {
          if (alive) setHits([]);
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
    }, 160);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [open, query, workScope]);

  if (!open) return null;

  return (
    <div className="overlay-mask spotlight" onClick={onClose}>
      <div
        className="modal-sheet"
        style={{ maxWidth: 500, maxHeight: '66vh' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="hair-b"
          style={{ padding: '12px 16px', display: 'flex', alignItems: 'center', gap: 10 }}
        >
          <Search size={15} strokeWidth={1.6} style={{ color: 'var(--ink-3)', flexShrink: 0 }} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={bi('查找历史对话、报错或事情…', 'Search sessions, errors, or topics…')}
            autoFocus
            style={{
              flex: 1,
              background: 'transparent',
              border: 'none',
              outline: 'none',
              fontSize: 14,
              color: 'var(--ink)',
            }}
          />
          <span
            className="mono"
            style={{
              fontSize: 11,
              padding: '2px 6px',
              borderRadius: 4,
              background: 'var(--subtle)',
              color: 'var(--ink-3)',
            }}
          >
            ESC
          </span>
        </div>

        <div className="thin-scroll" style={{ flex: 1, overflowY: 'auto', padding: 6 }}>
          {!query.trim() ? (
            <div style={{ padding: '32px 16px', textAlign: 'center', fontSize: 13, color: 'var(--ink-3)' }}>
              {bi('输入关键词检索事情、会话标题或对话原话', 'Type keywords to search topics, titles, or messages')}
            </div>
          ) : loading ? (
            <div style={{ padding: '32px 16px', textAlign: 'center', fontSize: 13, color: 'var(--ink-3)' }}>
              {bi('检索中…', 'Searching…')}
            </div>
          ) : hits.length === 0 ? (
            <div style={{ padding: '32px 16px', textAlign: 'center', fontSize: 13, color: 'var(--ink-3)' }}>
              {bi('没有找到相关记录', 'No matching results')}
            </div>
          ) : (
            hits.slice(0, 14).map((h, idx) => (
              <div
                key={`${h.kind}-${h.topicId ?? h.sessionId ?? idx}-${h.turnId ?? ''}`}
                className="paper-row"
                style={{
                  padding: '10px 12px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
                onClick={() => {
                  onClose();
                  if (h.kind === 'topic' && h.topicId) onSelectTopic(h.topicId);
                  else if (h.sessionId) onOpenSession(h.sessionId, h.turnId);
                }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="truncate" style={{ fontSize: 13.5, fontWeight: 500 }}>
                    {stripMarkdown(h.title) || h.sessionId || bi('未命名', 'Untitled')}
                  </div>
                  <div className="truncate" style={{ fontSize: 12, color: 'var(--ink-2)', marginTop: 2 }}>
                    {h.kind === 'topic' ? bi('事情', 'Topic') : h.matchedIn} · {stripMarkdown(h.excerpt)}
                  </div>
                </div>
                {h.agent && (
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      fontSize: 12,
                      color: 'var(--ink-3)',
                      flexShrink: 0,
                    }}
                  >
                    <AgentMark agent={h.agent} size={11} />
                    <span>{getAgentMeta(h.agent).short}</span>
                  </span>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
