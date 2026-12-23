import type { TopicStatus } from '../api.ts';

export interface AgentMeta {
  id: string;
  name: string;
  short: string;
  tint: string;
}

const KNOWN_AGENTS: Record<string, AgentMeta> = {
  'claude-code': { id: 'claude-code', name: 'Claude Code', short: 'Claude', tint: 'var(--ag-claude)' },
  claude: { id: 'claude-code', name: 'Claude Code', short: 'Claude', tint: 'var(--ag-claude)' },
  codex: { id: 'codex', name: 'Codex', short: 'Codex', tint: 'var(--ag-codex)' },
  antigravity: { id: 'antigravity', name: 'Antigravity', short: 'Antigravity', tint: 'var(--ag-agy)' },
  agy: { id: 'antigravity', name: 'Antigravity', short: 'Antigravity', tint: 'var(--ag-agy)' },
  opencode: { id: 'opencode', name: 'OpenCode', short: 'OpenCode', tint: 'var(--ag-opencode)' },
  dsh: { id: 'dsh', name: 'DeepSeek Harness', short: 'DSH', tint: 'var(--ag-dsh)' },
  'deepseek-harness': { id: 'dsh', name: 'DeepSeek Harness', short: 'DSH', tint: 'var(--ag-dsh)' },
  pi: { id: 'pi', name: 'Pi', short: 'Pi', tint: 'var(--ag-pi)' },
};

export function getAgentMeta(agent: string | null | undefined): AgentMeta {
  const raw = typeof agent === 'string' ? agent.trim() : '';
  const key = raw.toLowerCase();
  const known = KNOWN_AGENTS[key];
  if (known) return known;
  const label = raw || 'Agent';
  return { id: key || 'agent', name: label, short: label, tint: 'var(--ink-2)' };
}

export function agentMonogram(agent: string | null | undefined): string {
  const key = (typeof agent === 'string' ? agent.trim() : '').toLowerCase();
  if (key === 'deepseek-harness' || key === 'dsh') return 'DS';
  const parts = key.split(/[-_\s]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ''}${parts[1]![0] ?? ''}`.toUpperCase();
  }
  const single = parts[0] ?? 'AG';
  return single.slice(0, 2).toUpperCase();
}

export function AgentMark({
  agent,
  size = 12,
  tinted = true,
}: {
  agent: string | null | undefined;
  size?: number;
  tinted?: boolean;
}) {
  const key = (typeof agent === 'string' ? agent.trim() : '').toLowerCase();
  const meta = getAgentMeta(key);
  const col = tinted ? meta.tint : 'currentColor';

  if (key === 'claude-code' || key === 'claude') {
    // Official Claude 16-ray starburst mark
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill={col}
        style={{ flexShrink: 0 }}
        aria-hidden="true"
      >
        <path d="m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889Z" />
      </svg>
    );
  }

  if (key === 'codex') {
    // Official OpenAI / Codex 6-petal interlocking blossom mark
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill={col}
        style={{ flexShrink: 0 }}
        aria-hidden="true"
      >
        <path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z" />
      </svg>
    );
  }

  if (key === 'antigravity' || key === 'agy') {
    // Official Google Antigravity arch mark
    return (
      <svg
        width={size}
        height={size}
        viewBox="-0.5 0.5 25 23.5"
        fill={col}
        fillRule="evenodd"
        style={{ flexShrink: 0 }}
        aria-hidden="true"
      >
        <path d="M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z" />
      </svg>
    );
  }

  if (key === 'opencode') {
    // Official OpenCode geometric double-frame O mark (centered in square viewBox)
    return (
      <svg
        width={size}
        height={size}
        viewBox="-32.18 0 320.36 320.36"
        fill="none"
        style={{ flexShrink: 0 }}
        aria-hidden="true"
      >
        <path fill={col} fillOpacity="0.35" d="M191.985 256.287H63.983V128.144h128.002z" />
        <path
          fill={col}
          fillRule="evenodd"
          d="M256 320.357H0V0h256zM192.001 64.072H63.999v192.214h128.002z"
        />
      </svg>
    );
  }

  if (key === 'dsh' || key === 'deepseek-harness') {
    // Official DeepSeek whale mark
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill={col}
        style={{ flexShrink: 0 }}
        aria-hidden="true"
      >
        <path d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 0 1-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 0 0-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 0 1-.465.137 9.597 9.597 0 0 0-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 0 0 1.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 0 1 1.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614z" />
      </svg>
    );
  }

  if (key === 'pi') {
    // Official Pi (pi.dev) geometric mark
    return (
      <svg
        width={size}
        height={size}
        viewBox="120 120 560 560"
        fill="none"
        style={{ flexShrink: 0 }}
        aria-hidden="true"
      >
        <path
          fill={col}
          fillRule="evenodd"
          d="M165.29 165.29 H517.36 V400 H400 V517.36 H282.65 V634.72 H165.29 Z M282.65 282.65 V400 H400 V282.65 Z"
        />
        <path fill={col} d="M517.36 400 H634.72 V634.72 H517.36 Z" />
      </svg>
    );
  }

  // Unified monochrome monospace badge fallback for unknown / third-party harnesses
  return (
    <span className="agent-fallback-badge" title={meta.name} aria-hidden="true">
      {agentMonogram(agent)}
    </span>
  );
}

export function AgentBadge({
  agent,
  size = 11.5,
  fullName = false,
  tinted = true,
  className = '',
}: {
  agent: string | null | undefined;
  size?: number;
  fullName?: boolean;
  tinted?: boolean;
  className?: string;
}) {
  const meta = getAgentMeta(agent);
  return (
    <span
      className={className}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 5, whiteSpace: 'nowrap' }}
    >
      <AgentMark agent={agent} size={size} tinted={tinted} />
      <span>{fullName ? meta.name : meta.short}</span>
    </span>
  );
}

const TOPIC_PALETTE = [
  'var(--ink-3)',
  'var(--c-blue)',
  'var(--c-green)',
  'var(--c-amber)',
  'var(--c-plum)',
  'var(--c-rose)',
  'var(--c-teal)',
] as const;

export function topicColorVar(colorIdx: number): string {
  if (colorIdx >= 0 && colorIdx < TOPIC_PALETTE.length) return TOPIC_PALETTE[colorIdx]!;
  return TOPIC_PALETTE[(Math.abs(colorIdx) % 6) + 1]!;
}

export function TopicGlyph({
  status,
  colorIdx,
  autoIdle = false,
  size = 13,
  ringActive = false,
}: {
  status: TopicStatus | 'stalled';
  colorIdx: number;
  autoIdle?: boolean;
  size?: number;
  ringActive?: boolean;
}) {
  if (status === 'planned') {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0 }} aria-hidden="true">
        <circle cx="8" cy="8" r="5.75" stroke="var(--ink-3)" strokeWidth="1.4" strokeDasharray="2.3 2.1" />
      </svg>
    );
  }
  if (status === 'done') {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0 }} aria-hidden="true">
        <circle
          cx="8"
          cy="8"
          r="6"
          fill={ringActive ? 'var(--c-green)' : 'none'}
          fillOpacity={ringActive ? '0.16' : undefined}
          stroke="var(--c-green)"
          strokeWidth="1.4"
        />
        <path
          d="M5.4 8.1 7.1 9.8 10.7 6.2"
          stroke="var(--c-green)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (status === 'archived') {
    if (ringActive) {
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          stroke="var(--ink-3)"
          strokeWidth="1.35"
          strokeLinecap="round"
          style={{ flexShrink: 0 }}
          aria-hidden="true"
        >
          <rect x="2.5" y="3" width="11" height="2.6" rx="0.8" />
          <path d="M3.5 5.6V12a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V5.6" />
          <line x1="6.5" y1="8.5" x2="9.5" y2="8.5" />
        </svg>
      );
    }
    return (
      <span
        className={`dot-${colorIdx}`}
        style={{
          width: 7,
          height: 7,
          borderRadius: '50%',
          display: 'inline-block',
          flexShrink: 0,
          opacity: 0.45,
        }}
      />
    );
  }
  if (status === 'stalled' || autoIdle) {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0 }} aria-hidden="true">
        <circle
          cx="8"
          cy="8"
          r="5.75"
          stroke="var(--c-amber)"
          strokeWidth="1.4"
          strokeDasharray={autoIdle ? '2.6 1.8' : undefined}
        />
        <line x1="6.6" y1="5.7" x2="6.6" y2="10.3" stroke="var(--c-amber)" strokeWidth="1.5" strokeLinecap="round" />
        <line x1="9.4" y1="5.7" x2="9.4" y2="10.3" stroke="var(--c-amber)" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    );
  }
  if (ringActive) {
    const color = topicColorVar(colorIdx);
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0 }} aria-hidden="true">
        <circle cx="8" cy="8" r="5.75" stroke={color} strokeWidth="1.4" strokeOpacity="0.45" />
        <circle cx="8" cy="8" r="3" fill={color} />
      </svg>
    );
  }
  return (
    <span
      className={`dot-${colorIdx}`}
      style={{
        width: 7,
        height: 7,
        borderRadius: '50%',
        display: 'inline-block',
        flexShrink: 0,
      }}
    />
  );
}
