import {
  formatLocalDate,
  formatLocalTime,
  isUnknownRepo,
  sessionDisplayTitle,
  shortProject,
  stripMarkdown,
  stripXmlWrappers,
} from './api.ts';
import type { SessionReadResponse, TopicDetailResponse } from './api.ts';

/**
 * Clips text cleanly at a paragraph, newline, or sentence boundary rather than mid-sentence.
 */
export function clipAtBoundary(text: string | null | undefined, maxChars: number): string {
  if (!text) return '';
  const cleaned = text.replace(/\r\n/g, '\n').trim();
  if (cleaned.length <= maxChars) return cleaned;

  const minCut = Math.floor(maxChars * 0.6);
  const slice = cleaned.slice(0, maxChars);

  const paraBreak = slice.lastIndexOf('\n\n');
  if (paraBreak >= minCut) return `${slice.slice(0, paraBreak).trimEnd()}…`;

  const lineBreak = slice.lastIndexOf('\n');
  if (lineBreak >= minCut) return `${slice.slice(0, lineBreak).trimEnd()}…`;

  const sentenceRe = /[。！？!?.](?:\s|$)/g;
  let lastSentenceEnd = -1;
  let match: RegExpExecArray | null;
  while ((match = sentenceRe.exec(slice)) !== null) {
    lastSentenceEnd = match.index + 1;
  }
  if (lastSentenceEnd >= minCut) return `${slice.slice(0, lastSentenceEnd).trimEnd()}…`;

  const spaceIdx = slice.lastIndexOf(' ');
  if (spaceIdx >= minCut) return `${slice.slice(0, spaceIdx).trimEnd()}…`;

  return `${slice.trimEnd()}…`;
}

function clipMiddlePreservingEnds(text: string, sessionId: string, lang: 'zh' | 'en'): string {
  const cleaned = text.replace(/\r\n/g, '\n').trim();
  if (cleaned.length <= 2500) return cleaned;

  const head = clipAtBoundary(cleaned, 1400).replace(/…$/, '');
  const tailSlice = cleaned.slice(-950);
  const paraIdx = tailSlice.indexOf('\n\n');
  const lineIdx = tailSlice.indexOf('\n');
  const tail =
    paraIdx >= 0 && paraIdx < 240
      ? tailSlice.slice(paraIdx + 2).trimStart()
      : lineIdx >= 0 && lineIdx < 160
        ? tailSlice.slice(lineIdx + 1).trimStart()
        : tailSlice.trimStart();
  const omitted = Math.max(0, cleaned.length - head.length - tail.length);
  const marker =
    lang === 'en'
      ? `… (omitted ~${omitted} chars; read full transcript via \`read_session("${sessionId}")\`) …`
      : `…（中间省略约 ${omitted} 字，完整原文可通过 \`read_session("${sessionId}")\` 读取）…`;
  return `${head}\n\n${marker}\n\n${tail}`;
}

export function buildTopicHandoff(
  detail: TopicDetailResponse,
  opts: { lang: 'zh' | 'en'; statusText: string },
): string {
  const isEn = opts.lang === 'en';
  const { topic, progress, sessions, hosts, repos, modifiedFiles } = detail;
  const realRepos = repos.filter((r) => !isUnknownRepo(r.project));
  const sections: string[] = [];

  sections.push(isEn ? `# Handoff: Continue "${topic.name}"` : `# 交接：继续推进「${topic.name}」`);

  const metaParts: string[] = [
    isEn ? `Status: ${opts.statusText}` : `状态：${opts.statusText}`,
    isEn ? `Sessions: ${detail.totalSessions}` : `共 ${detail.totalSessions} 场对话`,
  ];
  if (hosts.length > 0) {
    const hostList = hosts.map((h) => h.host).join(isEn ? ', ' : '、');
    metaParts.push(isEn ? `Machines: ${hostList}` : `涉及机器：${hostList}`);
  }
  if (realRepos.length > 0) {
    const repoList = realRepos
      .slice(0, 5)
      .map((r) => r.project)
      .join(isEn ? ', ' : '、');
    metaParts.push(isEn ? `Repos: ${repoList}` : `涉及仓库：${repoList}`);
  }
  sections.push(metaParts.join(' · '));

  if (progress) {
    const progLines: string[] = [isEn ? '## Current Progress' : '## 当前进展', progress.summary.trim()];
    if (progress.nextStep) {
      progLines.push(
        isEn ? `**Next step:** ${progress.nextStep.trim()}` : `**下一步建议：** ${progress.nextStep.trim()}`,
      );
    }
    if (progress.milestones.length > 0) {
      progLines.push('', isEn ? '### Key Milestones' : '### 关键阶段节点');
      for (const m of progress.milestones) {
        const prefix = m.date ? `${m.date} ` : '';
        const detailPart = m.detail ? (isEn ? `: ${m.detail}` : `：${m.detail}`) : '';
        progLines.push(`- **${prefix}${m.title}**${detailPart}`);
      }
    }
    sections.push(progLines.join('\n'));
  }

  if (modifiedFiles.length > 0) {
    const fileLines: string[] = [isEn ? '## Frequently Edited Files' : '## 高频改动文件'];
    for (const f of modifiedFiles.slice(0, 8)) {
      fileLines.push(
        isEn
          ? `- \`${f.path}\` (${f.edits} ${f.edits === 1 ? 'edit' : 'edits'})`
          : `- \`${f.path}\`（改动 ${f.edits} 次）`,
      );
    }
    sections.push(fileLines.join('\n'));
  }

  if (sessions.length > 0) {
    const recent = sessions.slice(0, 5);
    const sessLines: string[] = [isEn ? '## Recent Linked Sessions' : '## 最近相关对话'];
    for (const s of recent) {
      const title = sessionDisplayTitle(s);
      const stateTag = s.outcome?.state ?? s.lastStatus;
      const dateStr = formatLocalDate(s.lastActiveAt);
      const header = `- **${title}**（${s.agent}${s.host ? ` @ ${s.host}` : ''} · ${dateStr} · ${stateTag} · \`${s.id}\`）`;
      const enHeader = `- **${title}** (${s.agent}${s.host ? ` @ ${s.host}` : ''} · ${dateStr} · ${stateTag} · \`${s.id}\`)`;
      const bodyRaw = s.summary
        ? s.summary.trim()
        : s.lastConclusion
          ? clipAtBoundary(stripXmlWrappers(s.lastConclusion), 800)
          : s.firstInput
            ? clipAtBoundary(stripXmlWrappers(s.firstInput), 400)
            : '';
      const indentedBody = bodyRaw
        ? `\n  ${bodyRaw.replace(/\n+/g, '\n  ')}`
        : '';
      sessLines.push(`${isEn ? enHeader : header}${indentedBody}`);
    }
    sections.push(sessLines.join('\n'));
  }

  sections.push(
    isEn
      ? `---\n> For full transcripts or earlier turns, call idid MCP \`get_topic_detail("${topic.id}")\` or \`read_session("<sessionId>")\`.`
      : `---\n> 如需拉取完整原文或更多历史回合，请通过 idid MCP 调用 \`get_topic_detail("${topic.id}")\` 或 \`read_session("<sessionId>")\`。`,
  );

  return sections.join('\n\n');
}

export function buildSessionHandoff(
  data: SessionReadResponse,
  opts: { lang: 'zh' | 'en' },
): string {
  const isEn = opts.lang === 'en';
  const { session, turns, topicLinks, annotations } = data;
  const title = sessionDisplayTitle({
    title: session.title,
    firstInput: turns[0]?.input ?? null,
    id: session.id,
  });

  const sections: string[] = [];
  sections.push(isEn ? `# Handoff: Continue Session "${title}"` : `# 交接：继续对话「${title}」`);

  const metaParts: string[] = [];
  if (topicLinks.length > 0) {
    metaParts.push(
      isEn ? `Topic: ${topicLinks[0]!.topicName}` : `所属事情：${topicLinks[0]!.topicName}`,
    );
  }
  metaParts.push(`${session.agent}${session.host ? ` @ ${session.host}` : ''}`);
  if (!isUnknownRepo(session.project)) {
    const repoStr = `${shortProject(session.project)}${session.gitBranch ? ` / ${session.gitBranch}` : ''}`;
    metaParts.push(isEn ? `Repo: ${repoStr}` : `仓库：${repoStr}`);
  }
  metaParts.push(`\`${session.id}\``);
  sections.push(metaParts.join(' · '));

  const summaryAnn = annotations.find(
    (a) => a.kind === 'summary' && !a.startTurnId && !a.endTurnId && typeof a.value?.text === 'string',
  );
  const outcomeAnn = annotations.find(
    (a) => a.kind === 'outcome' && !a.startTurnId && !a.endTurnId && typeof a.value?.state === 'string',
  );
  if (summaryAnn || outcomeAnn) {
    const sumLines: string[] = [isEn ? '## Session Summary' : '## 本场小结'];
    if (summaryAnn) sumLines.push(String(summaryAnn.value.text).trim());
    if (outcomeAnn) {
      const st = String(outcomeAnn.value.state);
      const note = typeof outcomeAnn.value.note === 'string' ? stripMarkdown(outcomeAnn.value.note) : '';
      sumLines.push(
        isEn
          ? `**Status:** ${st}${note ? ` — ${note}` : ''}`
          : `**状态：** ${st}${note ? ` — ${note}` : ''}`,
      );
    }
    sections.push(sumLines.join('\n'));
  }

  const firstHumanTurn = turns.find((t) => t.input && t.input.trim().length > 0) ?? null;
  if (firstHumanTurn?.input) {
    const goalText = clipAtBoundary(stripXmlWrappers(firstHumanTurn.input), 1200);
    if (goalText) {
      sections.push(`${isEn ? '## Original Goal' : '## 原始目标'}\n${goalText}`);
    }
  }

  const meaningfulTurns = turns
    .map((t, idx) => ({ turn: t, num: idx + 1 }))
    .filter(({ turn }) => Boolean(turn.input?.trim() || turn.conclusion?.trim()));
  const recentTurns = meaningfulTurns.slice(-2);

  if (recentTurns.length > 0) {
    const turnBlocks: string[] = [isEn ? '## Latest Progress & Conclusions' : '## 最新进展与结论'];
    for (const { turn, num } of recentTurns) {
      const timeStr = `${formatLocalDate(turn.startedAt)} ${formatLocalTime(turn.startedAt)}`;
      const statusSuffix =
        turn.status && turn.status !== 'completed' ? ` · ${turn.status}` : '';
      const heading = isEn
        ? `### Turn ${num} (${timeStr}${statusSuffix})`
        : `### 第 ${num} 轮（${timeStr}${statusSuffix}）`;
      const parts: string[] = [heading];

      const cleanedInput = turn.input ? stripXmlWrappers(turn.input) : '';
      const isDuplicateOfGoal = firstHumanTurn !== null && turn.id === firstHumanTurn.id;
      if (cleanedInput && !isDuplicateOfGoal) {
        parts.push(
          `${isEn ? '**User request:**' : '**用户需求：**'}\n${clipAtBoundary(cleanedInput, 1000)}`,
        );
      }
      if (turn.conclusion && turn.conclusion.trim().length > 0) {
        const conclusionMd = clipMiddlePreservingEnds(
          stripXmlWrappers(turn.conclusion),
          session.id,
          opts.lang,
        );
        parts.push(`${isEn ? '**Agent conclusion:**' : '**Agent 结论：**'}\n${conclusionMd}`);
      }
      turnBlocks.push(parts.join('\n\n'));
    }
    sections.push(turnBlocks.join('\n\n'));
  }

  // Prefer server-provided modifiedFiles (available even in dialogue mode); fallback to turn tool calls
  let editedFiles: { path: string; edits: number }[] = data.modifiedFiles ?? [];
  if (editedFiles.length === 0) {
    const counts = new Map<string, number>();
    for (const t of turns) {
      for (const c of t.tools?.calls ?? []) {
        if (!c.target) continue;
        if (/edit|write|patch|replace|create/i.test(c.name)) {
          counts.set(c.target, (counts.get(c.target) ?? 0) + 1);
        }
      }
    }
    editedFiles = [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([path, edits]) => ({ path, edits }));
  }

  if (editedFiles.length > 0) {
    const fileLines: string[] = [isEn ? '## Edited Files' : '## 涉及改动文件'];
    for (const f of editedFiles.slice(0, 8)) {
      fileLines.push(
        isEn
          ? `- \`${f.path}\` (${f.edits} ${f.edits === 1 ? 'edit' : 'edits'})`
          : `- \`${f.path}\`（改动 ${f.edits} 次）`,
      );
    }
    sections.push(fileLines.join('\n'));
  }

  sections.push(
    isEn
      ? `---\n> For earlier turns or full tool calls, call idid MCP \`read_session("${session.id}", mode: "dialogue")\` or \`mode: "full_progress"\`.`
      : `---\n> 如需查看更早回合或完整工具调用，请通过 idid MCP 调用 \`read_session("${session.id}", mode: "dialogue")\` 或 \`mode: "full_progress"\`。`,
  );

  return sections.join('\n\n');
}
