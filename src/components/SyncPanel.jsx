import { RefreshCw, Users, X, Share2, QrCode } from 'lucide-preact';
import { viewerMessages } from '../i18n/viewer';

export function SyncPanel({
  locale,
  open,
  onClose,
  roomId,
  status,
  error,
  peerCount,
  onCopyInvite,
  onStartSync,
  onShowQR,
  onDisconnect,
}) {
  const messages = viewerMessages(locale);
  const isActive = status === 'connecting' || status === 'connected';

  const statusLabel = (s) => {
    switch (s) {
      case 'connecting': return messages.syncConnecting;
      case 'connected': return messages.syncConnected;
      case 'error': return messages.syncError;
      default: return messages.syncDisconnected;
    }
  };

  if (!open) return null;

  return (
    <div className={`modal-backdrop ${open ? 'open' : ''}`} onClick={onClose}>
      <div className="modal-card sync-card" onClick={(event) => event.stopPropagation()}>
        <div className="settings-header">
          <div>
            <h2>Sync</h2>
            <p className="subtle">{messages.syncDescription}</p>
          </div>

          <div className="sync-header-right">
            <div className={`sync-status-pill ${status}`}>
              {statusLabel(status)}
            </div>
            {isActive && (
              <div className="sync-count">
                <Users size={14} style={{ marginRight: 4 }} />
                {messages.syncPeerCount.replace('{count}', peerCount)}
              </div>
            )}
            <button className="settings-close" onClick={onClose} aria-label={messages.syncClose}><X size={20} /></button>
          </div>
        </div>

        <div className="settings-section">
          <div className="settings-row">
            <label className="settings-label">
              {messages.syncRoomId}
            </label>
            <div className="sync-inline">
              <input
                type="text"
                value={roomId || messages.syncNoRoom}
                readOnly
                placeholder={messages.syncRoomId}
              />
              <button type="button" className="primary" onClick={onCopyInvite}>
                <Share2 size={16} style={{ marginRight: 4 }} />
                {roomId ? messages.syncCopyInvite : messages.syncInvite}
              </button>
              {roomId && (
                <button type="button" onClick={onShowQR} title={messages.syncShowQr}>
                  <QrCode size={16} />
                </button>
              )}
            </div>
          </div>

          <div className="sync-actions">
            {isActive ? (
              <button type="button" className="danger" onClick={onDisconnect} style={{ width: '100%' }}>
                {messages.syncStop}
              </button>
            ) : (
              <button type="button" className="primary" onClick={onStartSync} style={{ width: '100%' }}>
                <RefreshCw size={16} style={{ marginRight: 8 }} />
                {messages.syncStart}
              </button>
            )}
          </div>

          {error && <p className="hint error">{error}</p>}
          {!isActive && (
            <p className="hint">
              {messages.syncHintStart} {messages.syncHintShare}
            </p>
          )}
        </div>

        <div className="sync-footer">
          <a href="https://github.com/tik-choco-lab/mistlib" target="_blank" rel="noopener noreferrer">
            Powered by mistlib
          </a>
        </div>
      </div>
    </div>
  );
}
