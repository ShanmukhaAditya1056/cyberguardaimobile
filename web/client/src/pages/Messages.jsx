import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import ScamMessageScanner from '../components/ScamMessageScanner.jsx';
import { Icon } from '../components/icons.jsx';
import {
  Banner,
  EmptyState,
  PageHeader,
  RiskBadge,
  ShapBars,
  Skeleton,
  Spinner,
  Tabs,
  formatDate,
  timeAgo,
} from '../components/ui.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { api } from '../lib/api.js';

/**
 * SMS threats the user's phone flagged, synced through the shared account.
 *
 * A browser cannot read anyone's text messages, so this page never sees an
 * inbox: the phone scans locally, and only messages it flagged — their link
 * and a masked sender, never the text — arrive here for review. Decisions made
 * here (not a threat, block this sender) go back to the phone on its next sync.
 */

const TABS = [
  { id: 'flagged', label: 'Flagged' },
  { id: 'scan', label: 'Scan a message' },
  { id: 'blocked', label: 'Blocked senders' },
];

const FILTERS = [
  { id: 'new', label: 'Needs review' },
  { id: 'confirmed', label: 'Confirmed' },
  { id: 'false_positive', label: 'Not a threat' },
  { id: 'blocked', label: 'Blocked' },
  { id: 'all', label: 'All' },
];

const STATUS_LABEL = {
  new: 'Needs review',
  confirmed: 'Confirmed threat',
  false_positive: 'Marked not a threat',
  blocked: 'Sender blocked',
};

/**
 * What blocking can and cannot do, said once and reused. Android lets only
 * the default SMS app stop a message arriving; CyberGuard is not that app.
 */
const BLOCK_EXPLAINER =
  'Blocking does not stop the messages arriving — on Android only your SMS ' +
  'app can do that. CyberGuard will warn you about every message from this ' +
  'sender instead, whatever the link looks like.';

function ThreatRow({ threat, onStatus, onBlock, onRemove, busy }) {
  const [open, setOpen] = useState(false);
  const detailsId = `threat-${threat.id}`;
  const verdict = threat.isPhishing
    ? `Phishing · ${threat.confidence}% confidence`
    : `Looks safe to the server · ${threat.confidence}% confidence — your phone flagged it`;

  return (
    <li className="scan-row" style={{ alignItems: 'flex-start' }}>
      <span
        className="scan-icon"
        style={{
          color: threat.isPhishing ? 'var(--sev-high)' : 'var(--sev-medium)',
        }}
        aria-hidden="true"
      >
        <Icon name="mark_email_unread" size={15} />
      </span>

      <div className="scan-body">
        <div className="row" style={{ gap: 8, marginBottom: 3, flexWrap: 'wrap' }}>
          <RiskBadge level={threat.isPhishing ? 'high' : 'medium'} />
          <strong>{threat.sender.masked}</strong>
          <span className="hint">{STATUS_LABEL[threat.status]}</span>
        </div>
        <div className="mono" style={{ wordBreak: 'break-all' }}>
          {threat.url}
        </div>
        <div className="hint" style={{ marginTop: 3 }}>
          {verdict} ·{' '}
          <time dateTime={threat.detectedAt} title={formatDate(threat.detectedAt)}>
            {timeAgo(threat.detectedAt)}
          </time>
        </div>

        <div className="row" style={{ gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="link"
            aria-expanded={open}
            aria-controls={detailsId}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? 'Hide details' : 'Why was this flagged?'}
          </button>
          {threat.status !== 'confirmed' && threat.status !== 'blocked' && (
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => onStatus(threat, 'confirmed')}
            >
              Confirm threat
            </button>
          )}
          {threat.status !== 'false_positive' && threat.status !== 'blocked' && (
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => onStatus(threat, 'false_positive')}
            >
              Not a threat
            </button>
          )}
          {threat.status !== 'blocked' && (
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => onBlock(threat)}
            >
              Block sender
            </button>
          )}
          {threat.status === 'blocked' && (
            <span className="hint">Unblock this sender under Blocked senders.</span>
          )}
          {(threat.status === 'confirmed' || threat.status === 'false_positive') && (
            <button
              type="button"
              className="ghost"
              disabled={busy}
              onClick={() => onStatus(threat, 'new')}
            >
              Move back to review
            </button>
          )}
        </div>

        {open && (
          <div id={detailsId} style={{ marginTop: 12 }}>
            <ShapBars reasons={threat.shapReasons} />
            {threat.deviceReasons.length > 0 && (
              <p className="hint" style={{ marginTop: 8 }}>
                Your phone ({threat.deviceScore}/100):{' '}
                {threat.deviceReasons.join(' · ')}
              </p>
            )}
          </div>
        )}
      </div>

      <button
        type="button"
        className="icon-btn"
        title="Delete"
        aria-label={`Delete the flagged message from ${threat.sender.masked}`}
        disabled={busy}
        onClick={() => onRemove(threat)}
      >
        <Icon name="delete_outline" size={16} />
      </button>
    </li>
  );
}

function FlaggedTab() {
  const { user } = useAuth();
  const linked = user?.authProvider === 'firebase';

  const [filter, setFilter] = useState('new');
  const [threats, setThreats] = useState(null);
  const [cursor, setCursor] = useState(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(() => {
    setThreats(null);
    setError('');
    api.messages
      .list({ status: filter })
      .then((r) => {
        setThreats(r.threats);
        setCursor(r.nextCursor);
      })
      .catch((e) => setError(e.message));
  }, [filter]);

  useEffect(load, [load]);

  const loadMore = async () => {
    setLoadingMore(true);
    try {
      const r = await api.messages.list({ status: filter, before: cursor });
      setThreats((prev) => [...prev, ...r.threats]);
      setCursor(r.nextCursor);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoadingMore(false);
    }
  };

  // Runs one action against one row and reports failure without losing the
  // list the user was working through.
  const act = async (threat, fn) => {
    setBusyId(threat.id);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusyId('');
    }
  };

  const onStatus = (threat, status) =>
    act(threat, async () => {
      const { threat: updated } = await api.messages.setStatus(threat.id, status);
      setThreats((prev) =>
        filter === 'all' || filter === status
          ? prev.map((t) => (t.id === updated.id ? updated : t))
          : prev.filter((t) => t.id !== updated.id),
      );
    });

  const onBlock = (threat) => {
    const ok = window.confirm(
      `Block ${threat.sender.masked}?\n\n${BLOCK_EXPLAINER}\n\n` +
        'Every message already received from this sender will be marked blocked too.',
    );
    if (!ok) return;
    // Blocking re-marks every message from the sender, so reload rather than
    // guess which rows changed.
    act(threat, async () => {
      await api.messages.block(threat.id);
      load();
    });
  };

  const onRemove = (threat) =>
    act(threat, async () => {
      await api.messages.remove(threat.id);
      setThreats((prev) => prev.filter((t) => t.id !== threat.id));
    });

  return (
    <>
      {!linked && (
        <Banner kind="info">
          You are signed in with an account that only exists on this console, so
          your phone cannot sync to it. Sign in here with the same account you use
          in the CyberGuard Android app to see the messages it flags.
        </Banner>
      )}
      <Banner kind="error">{error}</Banner>

      <div className="chips" style={{ margin: '16px 0' }}>
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            className={`chip ${filter === f.id ? 'on' : ''}`}
            aria-pressed={filter === f.id}
            onClick={() => setFilter(f.id)}
          >
            {f.label}
          </button>
        ))}
        <button type="button" className="ghost" onClick={load} style={{ marginLeft: 'auto' }}>
          Refresh
        </button>
      </div>

      <div className="card">
        {threats === null ? (
          error ? null : <Skeleton rows={3} height={72} />
        ) : threats.length === 0 ? (
          <EmptyState
            icon="mark_email_unread"
            title={filter === 'new' ? 'Nothing to review' : 'No messages here'}
            hint={
              linked
                ? `When CyberGuard on your phone flags a text message and "Sync flagged SMS to web" is on, it appears here. Sign in on the phone as ${user.email}.`
                : 'Messages flagged on your phone appear here once you sign in with the account you use in the app.'
            }
          />
        ) : (
          <ul className="list">
            {threats.map((t) => (
              <ThreatRow
                key={t.id}
                threat={t}
                busy={busyId === t.id}
                onStatus={onStatus}
                onBlock={onBlock}
                onRemove={onRemove}
              />
            ))}
          </ul>
        )}
      </div>

      {cursor && threats?.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <button type="button" className="secondary" onClick={loadMore} disabled={loadingMore}>
            {loadingMore ? <Spinner /> : 'Load older messages'}
          </button>
        </div>
      )}
    </>
  );
}

function BlockedTab() {
  const [blocked, setBlocked] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    api.messages
      .blocked()
      .then((r) => setBlocked(r.blocked))
      .catch((e) => setError(e.message));
  }, []);

  useEffect(load, [load]);

  const unblock = async (sender) => {
    setError('');
    try {
      await api.messages.unblock(sender.id);
      setBlocked((prev) => prev.filter((b) => b.id !== sender.id));
    } catch (e) {
      setError(e.message);
    }
  };

  return (
    <>
      <p className="muted" style={{ margin: '16px 0' }}>
        {BLOCK_EXPLAINER}
      </p>
      <Banner kind="error">{error}</Banner>

      <div className="card">
        {blocked === null ? (
          error ? null : <Skeleton rows={2} />
        ) : blocked.length === 0 ? (
          <EmptyState
            title="No blocked senders"
            hint="Block a sender from any flagged message to have CyberGuard warn on everything they send."
          />
        ) : (
          <ul className="list">
            {blocked.map((b) => (
              <li key={b.id} className="scan-row">
                <div className="scan-body">
                  <strong>{b.masked}</strong>
                  <div className="hint">
                    {b.kind === 'number' ? 'Phone number' : 'Sender ID'} · blocked{' '}
                    {timeAgo(b.createdAt).toLowerCase()}
                  </div>
                </div>
                <button
                  type="button"
                  className="secondary"
                  aria-label={`Unblock ${b.masked}`}
                  onClick={() => unblock(b)}
                >
                  Unblock
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

function ScanTab() {
  return (
    <div style={{ marginTop: 16 }}>
      <ScamMessageScanner />
      <p className="hint" style={{ marginTop: 12 }}>
        To check the links inside a message, paste it into the{' '}
        <Link to="/phishing">Phishing scanner</Link>.
      </p>
    </div>
  );
}

export default function Messages() {
  const [params, setParams] = useSearchParams();
  const requested = params.get('tab');
  const tab = TABS.some((t) => t.id === requested) ? requested : 'flagged';

  const select = (id) => setParams(id === 'flagged' ? {} : { tab: id }, { replace: true });

  return (
    <>
      <PageHeader
        title="Messages"
        sub="Text messages your phone flagged, synced through your CyberGuard account"
      />
      <Tabs
        tabs={TABS.map((t) => ({ key: t.id, label: t.label }))}
        active={tab}
        onSelect={select}
      />

      <div className="pad">
        {tab === 'flagged' && <FlaggedTab />}
        {tab === 'scan' && <ScanTab />}
        {tab === 'blocked' && <BlockedTab />}
      </div>
    </>
  );
}
