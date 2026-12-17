import { Fragment } from 'react';
import type { ReactNode } from 'react';
import { extractBulletBadge } from './report-visual-utils.ts';

function isSafeHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}

function renderInline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  // Order matters: inline code first, then markdown links, bold, strikethrough, italic, bare https URLs
  const regex =
    /(`[^`\n]+`|\[[^\]]+\]\([^)\n]+\)|\*\*[^*\n]+?\*\*|~~[^~\n]+?~~|(?<![*\w])\*[^*\n]+?\*(?![*\w])|https?:\/\/[^\s)<>]+)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > last) out.push(text.slice(last, match.index));
    const token = match[0]!;

    if (token.startsWith('`') && token.endsWith('`')) {
      out.push(<code key={key++}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith('[')) {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (linkMatch) {
        const label = linkMatch[1]!;
        const href = linkMatch[2]!.trim();
        if (isSafeHttpUrl(href)) {
          out.push(
            <a key={key++} href={href} target="_blank" rel="noopener noreferrer" className="md-link">
              {label}
            </a>,
          );
        } else if (/^file:\/\//i.test(href)) {
          out.push(
            <code key={key++} className="md-file-ref" title={href}>
              {label}
            </code>,
          );
        } else {
          out.push(label);
        }
      } else {
        out.push(token);
      }
    } else if (token.startsWith('**') && token.endsWith('**')) {
      out.push(<strong key={key++}>{renderInline(token.slice(2, -2))}</strong>);
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      out.push(<del key={key++}>{renderInline(token.slice(2, -2))}</del>);
    } else if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
      out.push(<em key={key++}>{token.slice(1, -1)}</em>);
    } else if (/^https?:\/\//i.test(token)) {
      out.push(
        <a key={key++} href={token} target="_blank" rel="noopener noreferrer" className="md-link">
          {token}
        </a>,
      );
    } else {
      out.push(token);
    }
    last = match.index + token.length;
  }

  if (last < text.length) out.push(text.slice(last));
  return out;
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i += 1;
    } else if (trimmed[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += trimmed[i]!;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableSeparator(line: string): ('left' | 'center' | 'right')[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return null;
  if (!/^\|?[\s:|-]+\|?$/.test(trimmed)) return null;
  const cells = splitTableRow(trimmed);
  if (cells.length === 0) return null;
  const aligns: ('left' | 'center' | 'right')[] = [];
  for (const c of cells) {
    if (!/^:?-{2,}:?$/.test(c)) return null;
    if (c.startsWith(':') && c.endsWith(':')) aligns.push('center');
    else if (c.endsWith(':')) aligns.push('right');
    else aligns.push('left');
  }
  return aligns;
}

const ACTION_CALLOUT_RE = /^(→\s*(?:怎么做[：:]|Try this:|Next:))\s*(.*)$/i;

function isBlockStart(line: string, nextLine: string | undefined): boolean {
  const t = line.trim();
  if (!t) return true;
  if (/^(`{3,}|~{3,})/.test(t)) return true;
  if (/^#{1,6}\s+/.test(t)) return true;
  if (/^[-*_]{3,}$/.test(t)) return true;
  if (/^>\s?/.test(t)) return true;
  if (ACTION_CALLOUT_RE.test(t)) return true;
  if (/^[-*+]\s+/.test(t)) return true;
  if (/^\d+[.)]\s+/.test(t)) return true;
  if (t.includes('|') && nextLine !== undefined && parseTableSeparator(nextLine) !== null) return true;
  return false;
}

export function MarkdownView({
  text,
  compact = false,
  enhanceReportBadges = false,
}: {
  text: string;
  compact?: boolean;
  enhanceReportBadges?: boolean;
}) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let k = 0;
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i]!;
    const trimmed = raw.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // 1. Fenced code block (``` or ~~~)
    const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      const lang = fenceMatch[2]!.trim();
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i]!.trim())) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1; // consume closing fence
      blocks.push(
        <div key={k++} className="md-code-wrap">
          {lang && <div className="md-code-lang mono">{lang}</div>}
          <pre className="md-pre thin-scroll">
            <code>{codeLines.join('\n')}</code>
          </pre>
        </div>,
      );
      continue;
    }

    // 2. GFM Table
    if (trimmed.includes('|') && i + 1 < lines.length) {
      const aligns = parseTableSeparator(lines[i + 1]!);
      if (aligns) {
        const headers = splitTableRow(trimmed);
        i += 2;
        const bodyRows: string[][] = [];
        while (i < lines.length) {
          const rowLine = lines[i]!.trim();
          if (!rowLine || !rowLine.includes('|')) break;
          bodyRows.push(splitTableRow(rowLine));
          i += 1;
        }
        const colCount = Math.max(headers.length, aligns.length);
        blocks.push(
          <div key={k++} className="md-table-wrap thin-scroll">
            <table className="md-table">
              <thead>
                <tr>
                  {Array.from({ length: colCount }, (_, ci) => (
                    <th key={ci} style={{ textAlign: aligns[ci] ?? 'left' }}>
                      {renderInline(headers[ci] ?? '')}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {bodyRows.map((row, ri) => (
                  <tr key={ri}>
                    {Array.from({ length: colCount }, (_, ci) => (
                      <td key={ci} style={{ textAlign: aligns[ci] ?? 'left' }}>
                        {renderInline(row[ci] ?? '')}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
        continue;
      }
    }

    // 3. Headings (# .. ####)
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const content = renderInline(headingMatch[2]!.trim());
      if (level <= 2) blocks.push(<h2 key={k++}>{content}</h2>);
      else if (level === 3) blocks.push(<h3 key={k++}>{content}</h3>);
      else blocks.push(<h4 key={k++}>{content}</h4>);
      i += 1;
      continue;
    }

    // 4. Horizontal rule
    if (/^[-*_]{3,}$/.test(trimmed)) {
      blocks.push(<hr key={k++} className="md-hr" />);
      i += 1;
      continue;
    }

    // 5. Blockquote
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!.trim())) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote key={k++} className="md-quote">
          {quoteLines.map((ql, qi) => (
            <Fragment key={qi}>
              {qi > 0 && <br />}
              {renderInline(ql)}
            </Fragment>
          ))}
        </blockquote>,
      );
      continue;
    }

    // 5b. Action callout line (→ 怎么做： / → Try this: / → Next:)
    const actionMatch = ACTION_CALLOUT_RE.exec(trimmed);
    if (actionMatch) {
      blocks.push(
        <div key={k++} className="insight-action-callout">
          <span className="insight-action-callout-label">{actionMatch[1]}</span>
          <span>{renderInline(actionMatch[2] ?? '')}</span>
        </div>,
      );
      i += 1;
      continue;
    }

    // 6. Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const t = lines[i]!.trim();
        const m = /^[-*+]\s+(.+)$/.exec(t);
        if (m) {
          items.push(m[1]!);
          i += 1;
        } else if (t && /^\s{2,}/.test(lines[i]!) && items.length > 0 && !isBlockStart(lines[i]!, lines[i + 1])) {
          items[items.length - 1] = `${items[items.length - 1]} ${t}`;
          i += 1;
        } else {
          break;
        }
      }
      const parsedItems = enhanceReportBadges
        ? items.map((item) => ({ item, badge: extractBulletBadge(item) }))
        : null;
      const allTakeaways = Boolean(
        parsedItems && parsedItems.length > 0 && parsedItems.every((p) => p.badge && (p.badge.tone === 'keep' || p.badge.tone === 'cut')),
      );
      if (parsedItems && allTakeaways) {
        blocks.push(
          <ul key={k++} className="report-takeaway-list">
            {parsedItems.map(({ badge }, idx) => (
              <li key={idx} className="report-takeaway-item">
                <span className={`report-tag ${badge!.tone === 'keep' ? 'report-tag-keep' : 'report-tag-cut'}`}>
                  {badge!.label}
                </span>
                <span>{renderInline(badge!.rest)}</span>
              </li>
            ))}
          </ul>,
        );
      } else {
        blocks.push(
          <ul key={k++}>
            {items.map((item, idx) => {
              const badge = parsedItems?.[idx]?.badge ?? null;
              if (badge) {
                const toneCls =
                  badge.tone === 'keep'
                    ? 'report-tag report-tag-keep'
                    : badge.tone === 'cut'
                      ? 'report-tag report-tag-cut'
                      : 'report-tag';
                return (
                  <li key={idx}>
                    <span className="md-bullet" />
                    <span>
                      <span className={toneCls}>{badge.label}</span>
                      {renderInline(badge.rest)}
                    </span>
                  </li>
                );
              }
              return (
                <li key={idx}>
                  <span className="md-bullet" />
                  <span>{renderInline(item)}</span>
                </li>
              );
            })}
          </ul>,
        );
      }
      continue;
    }

    // 7. Ordered list
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: { num: string; text: string }[] = [];
      while (i < lines.length) {
        const t = lines[i]!.trim();
        const m = /^(\d+)[.)]\s+(.+)$/.exec(t);
        if (m) {
          items.push({ num: m[1]!, text: m[2]! });
          i += 1;
        } else if (t && /^\s{2,}/.test(lines[i]!) && items.length > 0 && !isBlockStart(lines[i]!, lines[i + 1])) {
          items[items.length - 1]!.text = `${items[items.length - 1]!.text} ${t}`;
          i += 1;
        } else {
          break;
        }
      }
      blocks.push(
        <ol key={k++} className="md-ol">
          {items.map((item, idx) => (
            <li key={idx}>
              <span className="md-ol-num num">{item.num}.</span>
              <span>{renderInline(item.text)}</span>
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    // 8. Paragraph (collect contiguous plain lines, preserving line breaks)
    const paraLines: string[] = [raw.trimEnd()];
    i += 1;
    while (i < lines.length && !isBlockStart(lines[i]!, lines[i + 1])) {
      paraLines.push(lines[i]!.trimEnd());
      i += 1;
    }
    blocks.push(
      <p key={k++}>
        {paraLines.map((pl, pi) => (
          <Fragment key={pi}>
            {pi > 0 && <br />}
            {renderInline(pl)}
          </Fragment>
        ))}
      </p>,
    );
  }

  return <div className={`md-body ${compact ? 'md-compact' : ''}`}>{blocks}</div>;
}

export function markdownToPlainText(md: string): string {
  return md
    .replace(/\r\n/g, '\n')
    .replace(/^#{1,4}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^[-*]\s+/gm, '• ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function parseSelfMirrorMarkdown(body: string): {
  observations: { title: string; body: string }[];
  ruleDraft: string | null;
  ruleBody: string | null;
} {
  const normalized = body.replace(/\r\n/g, '\n');
  const ruleIdx = normalized.search(
    /^##\s*.*(?:规则|行动|清单|建议|Rules?|Checklist|Actionable|Guardrails?|Principles?)/im,
  );
  const obsPart = ruleIdx >= 0 ? normalized.slice(0, ruleIdx) : normalized;
  const rulePart = ruleIdx >= 0 ? normalized.slice(ruleIdx).trim() : null;
  const ruleBody = rulePart ? rulePart.replace(/^##[^\n]*\n+/, '').trim() : null;

  const observations: { title: string; body: string }[] = [];
  const sections = obsPart.split(/^###\s+/m);
  for (let i = 1; i < sections.length; i += 1) {
    const sec = sections[i]!.trim();
    const nl = sec.indexOf('\n');
    if (nl === -1) {
      observations.push({ title: sec, body: '' });
    } else {
      observations.push({
        title: sec.slice(0, nl).trim(),
        body: sec.slice(nl + 1).trim(),
      });
    }
  }

  return {
    observations,
    ruleDraft: rulePart,
    ruleBody: ruleBody || rulePart,
  };
}
