import { useEffect, useState } from 'react';
import {
  ArrowDownToLine,
  Check,
  Copy,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { api, formatBytes } from '../api.ts';
import type { UpdateStatusResponse } from '../api.ts';
import { useI18n } from '../i18n.ts';

const GITHUB_RELEASES_FALLBACK = 'https://github.com/useidid/idid/releases/latest';
const CLI_UPGRADE_CMD = 'npm install -g useidid@latest';

interface UpdateModalProps {
  open: boolean;
  status: UpdateStatusResponse | null;
  onStatusChange: (next: UpdateStatusResponse) => void;
  onClose: () => void;
  onToast: (msg: string) => void;
}

export function UpdateModal({ open, status, onStatusChange, onClose, onToast }: UpdateModalProps) {
  const { lang, bi } = useI18n();
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [restartingLostConn, setRestartingLostConn] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const stage = status?.progress.stage ?? 'idle';
  const isBusy = stage === 'downloading' || stage === 'verifying' || stage === 'extracting' || stage === 'applying';
  const canDismiss = stage !== 'applying';

  useEffect(() => {
    if (!open) {
      setRestartingLostConn(false);
      setCopiedCmd(false);
      return;
    }
    if (!isBusy) return;

    const timer = setInterval(() => {
      api
        .updateStatus(false)
        .then((next) => {
          onStatusChange(next);
          if (next.progress.stage === 'applying') {
            setRestartingLostConn(false);
          }
        })
        .catch(() => {
          // Once the server closes for self-update, connection drop is expected while restarting.
          if (stage === 'applying') {
            setRestartingLostConn(true);
          }
        });
    }, 450);

    return () => clearInterval(timer);
  }, [open, isBusy, stage, onStatusChange]);

  if (!open || !status) return null;

  const isWindows = status.installKind === 'windows-portable' || status.installKind === 'windows-nsis';
  const isMac = status.installKind === 'macos-app';
  const isCli = status.installKind === 'cli';
  const manualDownloadUrl = status.asset?.url ?? status.releaseUrl ?? GITHUB_RELEASES_FALLBACK;
  const releaseNotesUrl = status.releaseUrl ?? GITHUB_RELEASES_FALLBACK;

  const installKindLabel =
    status.installKind === 'macos-app'
      ? bi('macOS 桌面版', 'macOS Desktop App')
      : status.installKind === 'windows-portable'
        ? bi('Windows 便携版', 'Windows Portable')
        : status.installKind === 'windows-nsis'
          ? bi('Windows 安装版', 'Windows Installer')
          : bi('CLI 命令行版', 'CLI Package');

  const stageLabel =
    stage === 'downloading'
      ? bi('正在下载安装包…', 'Downloading update package…')
      : stage === 'verifying'
        ? bi('正在校验安装包…', 'Verifying update package…')
        : stage === 'extracting'
          ? bi('正在解压并预检新版本…', 'Extracting and validating package…')
          : stage === 'applying'
            ? restartingLostConn
              ? bi('旧版本已退出，正在启动新版本…', 'Old version closed — launching new version…')
              : bi('正在关闭当前版本并重启到新版本…', 'Closing current app and launching update…')
            : '';

  const handleStartApply = async () => {
    setSubmitting(true);
    setRestartingLostConn(false);
    try {
      const next = await api.updateApply();
      onStatusChange(next);
    } catch (err) {
      onToast(bi(`启动更新失败：${(err as Error).message}`, `Failed to start update: ${(err as Error).message}`));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async () => {
    setCancelling(true);
    try {
      const next = await api.updateCancel();
      onStatusChange(next);
      onToast(bi('已取消下载并清理临时文件', 'Download cancelled and temporary files removed'));
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setCancelling(false);
    }
  };

  const handleCopyCliCmd = () => {
    void navigator.clipboard
      .writeText(CLI_UPGRADE_CMD)
      .then(() => {
        setCopiedCmd(true);
        onToast(bi('已复制升级命令', 'Upgrade command copied'));
        setTimeout(() => setCopiedCmd(false), 1800);
      })
      .catch(() => onToast(bi('复制失败', 'Copy failed')));
  };

  return (
    <div
      className="overlay-mask"
      onClick={() => {
        if (canDismiss) onClose();
      }}
    >
      <div
        className="modal-sheet"
        data-testid="update-modal"
        style={{ maxWidth: 488 }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          className="hair-b"
          style={{
            padding: '13px 20px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>
              {status.hasUpdate ? bi('发现新版本', 'Update Available') : bi('版本与更新', 'Version & Updates')}
            </h3>
            <span
              style={{
                fontSize: 11,
                padding: '2px 7px',
                borderRadius: 999,
                background: 'var(--subtle)',
                color: 'var(--ink-2)',
              }}
            >
              {installKindLabel}
            </span>
          </div>
          {canDismiss && (
            <button type="button" className="mac-icon-btn" onClick={onClose} title={bi('关闭', 'Close')}>
              <X size={15} strokeWidth={1.6} />
            </button>
          )}
        </div>

        {/* Body */}
        <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* Version summary */}
          <div
            className="hair-all"
            style={{
              borderRadius: 9,
              padding: '12px 14px',
              background: 'var(--subtle)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
              <div className="mono" style={{ fontSize: 14, fontWeight: 600, color: 'var(--ink)' }}>
                v{status.currentVersion}
                {status.latestVersion ? ` → v${status.latestVersion}` : ''}
              </div>
              <div style={{ fontSize: 12, color: 'var(--ink-2)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {status.asset && <span className="num">{formatBytes(status.asset.size)}</span>}
                {status.asset && <span>·</span>}
                <a
                  href={releaseNotesUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    color: 'var(--accent)',
                    textDecoration: 'none',
                  }}
                >
                  <span>{bi('查看更新说明', 'View release notes')}</span>
                  <ExternalLink size={11.5} strokeWidth={1.6} />
                </a>
              </div>
            </div>
          </div>

          {/* CLI upgrade snippet */}
          {isCli && status.hasUpdate && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ fontSize: 12.5, color: 'var(--ink-2)' }}>
                {bi(
                  '当前以 CLI 模式运行，在终端执行以下命令即可升级到最新版：',
                  'You are running idid via CLI. Run the command below in your terminal to upgrade:',
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <pre
                  className="mono hair-all"
                  style={{
                    flex: 1,
                    margin: 0,
                    padding: '8px 10px',
                    borderRadius: 7,
                    background: 'var(--subtle)',
                    color: 'var(--ink)',
                    fontSize: 12.5,
                    overflowX: 'auto',
                  }}
                >
                  {CLI_UPGRADE_CMD}
                </pre>
                <button type="button" className="mac-btn" onClick={handleCopyCliCmd}>
                  {copiedCmd ? <Check size={13} strokeWidth={1.8} /> : <Copy size={13} strokeWidth={1.6} />}
                  <span>{copiedCmd ? bi('已复制', 'Copied') : bi('复制', 'Copy')}</span>
                </button>
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                {bi(
                  '如果你平时用 npx 启动，直接运行 npx useidid@latest 即可。你的数据目录（~/.idid）不会受任何影响。',
                  'If you run via npx, use "npx useidid@latest". Your local data (~/.idid) is untouched.',
                )}
              </div>
            </div>
          )}

          {/* Blocked auto-apply explanation (e.g. macOS /Volumes DMG or unwritable directory) */}
          {!isCli && status.hasUpdate && !status.canAutoApply && status.blockedReason && (
            <div
              className="hair-all"
              style={{
                borderRadius: 9,
                padding: '10px 12px',
                background: 'var(--subtle)',
                fontSize: 12.5,
                lineHeight: 1.55,
                color: 'var(--ink)',
              }}
            >
              {lang === 'en' ? status.blockedReason.en : status.blockedReason.zh}
            </div>
          )}

          {/* Calm safety, antivirus, and zero-leftover cleanup note */}
          {!isCli && status.hasUpdate && (
            <div
              className="hair-all"
              style={{
                borderRadius: 9,
                padding: '11px 13px',
                display: 'flex',
                alignItems: 'flex-start',
                gap: 9,
                fontSize: 12,
                lineHeight: 1.6,
                color: 'var(--ink-2)',
              }}
            >
              <ShieldCheck size={15} strokeWidth={1.6} style={{ color: 'var(--c-green)', marginTop: 2, flexShrink: 0 }} />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {isWindows ? (
                  <>
                    <div>
                      <strong style={{ color: 'var(--ink)', fontWeight: 550 }}>
                        {bi('杀软提示说明：', 'Antivirus note: ')}
                      </strong>
                      {bi(
                        'idid 桌面版为未购买商业签名的开源构建，自动更新需要替换本地 idid.exe，360、火绒或 Windows Defender 可能会弹出拦截提示，属正常现象；选择「允许」或改用下方手动下载即可。',
                        'idid desktop is an unsigned open-source build. Replacing idid.exe in place may prompt Windows Defender, 360, or Huorong — this is expected. Choose Allow or use the manual download link below.',
                      )}
                    </div>
                    <div>
                      {bi(
                        '更新全程不触碰你的会话与配置目录（~/.idid），新版启动后会自动清理全部临时包与旧版备份，不额外占用磁盘。',
                        'Your data folder (~/.idid) is never touched, and all temporary archives and backups are automatically deleted right after restart.',
                      )}
                    </div>
                  </>
                ) : isMac ? (
                  <div>
                    {bi(
                      '点击后会自动下载并替换 idid.app 完成更新。全程不触碰 ~/.idid 数据目录，重启到新版后会自动清理临时文件与旧版备份，不留多余文件。',
                      'Downloads the update and replaces idid.app automatically. Your ~/.idid data is never touched, and temporary files and backups are automatically deleted after restart.',
                    )}
                  </div>
                ) : null}
              </div>
            </div>
          )}

          {/* Live progress bar */}
          {isBusy && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12.5 }}>
                <span style={{ color: 'var(--ink)', fontWeight: 500 }}>{stageLabel}</span>
                {stage === 'downloading' && (
                  <span className="num" style={{ color: 'var(--ink-2)', fontSize: 12 }}>
                    {formatBytes(status.progress.downloadedBytes)}
                    {status.progress.totalBytes > 0 ? ` / ${formatBytes(status.progress.totalBytes)}` : ''} (
                    {status.progress.percent}%)
                  </span>
                )}
              </div>
              <div
                style={{
                  height: 6,
                  borderRadius: 999,
                  background: 'var(--subtle)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    height: '100%',
                    width: `${stage === 'downloading' ? Math.max(3, status.progress.percent) : 100}%`,
                    background: 'var(--accent)',
                    borderRadius: 999,
                    transition: 'width 180ms ease',
                  }}
                />
              </div>
              {stage === 'applying' && (
                <div style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                  {bi(
                    '窗口将在 1–3 秒内自动关闭并重新打开，请稍候。',
                    'The window will close and reopen automatically in a few seconds.',
                  )}
                </div>
              )}
            </div>
          )}

          {/* Error banner */}
          {stage === 'error' && status.progress.error && (
            <div
              className="hair-all"
              style={{
                borderRadius: 9,
                padding: '10px 12px',
                borderColor: 'var(--c-red)',
                fontSize: 12.5,
                lineHeight: 1.5,
                color: 'var(--c-red)',
              }}
            >
              <div>{bi('更新未能完成：', 'Update could not finish: ')}{status.progress.error}</div>
              <div style={{ fontSize: 11.5, color: 'var(--ink-2)', marginTop: 4 }}>
                {bi(
                  '已自动清理临时文件，当前版本未受影响。你可以点击重试，或通过下方链接手动从 GitHub 下载安装。',
                  'Temporary files have been cleaned up and your current version is intact. Retry below or download manually from GitHub.',
                )}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className="hair-t"
          style={{
            padding: '12px 20px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <a
            href={manualDownloadUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="mac-btn-ghost"
            style={{ textDecoration: 'none', fontSize: 12.5 }}
          >
            <ExternalLink size={13} strokeWidth={1.6} />
            <span>{bi('手动从 GitHub 下载', 'Manual download')}</span>
          </a>

          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            {stage === 'downloading' ? (
              <button
                type="button"
                className="mac-btn"
                disabled={cancelling}
                onClick={() => void handleCancel()}
              >
                {cancelling ? bi('取消中…', 'Cancelling…') : bi('取消下载', 'Cancel')}
              </button>
            ) : isCli ? (
              <button type="button" className="mac-btn-primary" onClick={onClose}>
                {bi('知道了', 'Done')}
              </button>
            ) : (
              <>
                {canDismiss && (
                  <button type="button" className="mac-btn" onClick={onClose}>
                    {bi('稍后再说', 'Later')}
                  </button>
                )}
                {status.hasUpdate && status.canAutoApply && (
                  <button
                    type="button"
                    className="mac-btn-primary"
                    data-testid="update-apply-btn"
                    disabled={submitting || isBusy}
                    onClick={() => void handleStartApply()}
                  >
                    {stage === 'error' ? (
                      <RefreshCw size={13} strokeWidth={1.7} />
                    ) : (
                      <ArrowDownToLine size={13} strokeWidth={1.7} />
                    )}
                    <span>
                      {submitting || isBusy
                        ? bi('更新中…', 'Updating…')
                        : stage === 'error'
                          ? bi('重试更新', 'Retry')
                          : status.installKind === 'windows-nsis'
                            ? bi('下载并启动安装器', 'Download & Run Installer')
                            : bi('立即更新并重启', 'Update & Restart')}
                    </span>
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
