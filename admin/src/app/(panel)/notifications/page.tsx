'use client';

import { FormEvent, useMemo, useState } from 'react';
import { PageHeader } from '@/components/layout/header';
import { Button } from '@/components/ui/button';
import { Field, FormError, Select, TextInput } from '@/components/ui/form';
import { MetricCard } from '@/components/ui/metric-card';
import { ConfirmDialog } from '@/components/ui/modal';
import { Panel } from '@/components/ui/panel';
import { EmptyState, ErrorState, InlineNotice, LoadingState } from '@/components/ui/states';
import { StatusBadge } from '@/components/ui/status-badge';
import { ApiError, apiRequest } from '@/lib/api';
import type { MatchPushItem, PushResult, PushStatus } from '@/lib/types';
import { useApi } from '@/lib/use-api';

type PlatformFilter = 'all' | 'android' | 'ios';

const PLATFORM_LABEL: Record<PlatformFilter, string> = {
  all: 'All platforms (Android + iOS)',
  android: 'Android only',
  ios: 'iOS only',
};

export default function NotificationsPage() {
  const { data: status, error, loading, refreshing, reload } = useApi<PushStatus>('/admin/notifications/status');
  const {
    data: matchRows,
    error: matchError,
    loading: matchLoading,
    refreshing: matchRefreshing,
    reload: reloadMatches,
  } = useApi<MatchPushItem[]>('/admin/notifications/matches');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [platform, setPlatform] = useState<PlatformFilter>('all');
  const [deviceId, setDeviceId] = useState('');
  const [imageUrl, setImageUrl] = useState('');
  const [matchId, setMatchId] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toggleId, setToggleId] = useState<number | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'info' | 'warning'; text: string } | null>(null);
  const [matchNotice, setMatchNotice] = useState<{ tone: 'info' | 'warning'; text: string } | null>(null);
  const [lastResult, setLastResult] = useState<PushResult | null>(null);

  const toggleMatch = async (row: MatchPushItem, enabled: boolean) => {
    setToggleId(row.matchId);
    setMatchNotice(null);
    try {
      await apiRequest<MatchPushItem>(`/admin/notifications/matches/${row.matchId}`, {
        method: 'PATCH',
        body: { enabled },
      });
      setMatchNotice({
        tone: 'info',
        text: enabled
          ? `${row.teamA} vs ${row.teamB}: auto alerts ON (past toss/chase/result and existing 50s/100s/5-fors will not be re-sent).`
          : `${row.teamA} vs ${row.teamB}: auto alerts OFF.`,
      });
      reloadMatches();
    } catch (err) {
      setMatchNotice({ tone: 'warning', text: err instanceof ApiError ? err.describe() : 'Could not update match alerts.' });
    } finally {
      setToggleId(null);
    }
  };

  const audience = useMemo(() => {
    if (!status) return 0;
    if (deviceId.trim()) return 1;
    if (platform === 'android') return status.android;
    if (platform === 'ios') return status.ios;
    return status.active;
  }, [status, platform, deviceId]);

  const titleInvalid = title.trim().length === 0 || title.trim().length > 200;
  const bodyInvalid = body.trim().length === 0 || body.trim().length > 1000;
  const canPreview = !titleInvalid && !bodyInvalid && Boolean(status?.firebaseReady);

  const openConfirm = (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    setNotice(null);
    if (titleInvalid || bodyInvalid) {
      setFormError('Title (1–200) and body (1–1000) are required.');
      return;
    }
    if (!status?.firebaseReady) {
      setFormError('Firebase is not configured on the API. Set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY.');
      return;
    }
    setConfirmOpen(true);
  };

  const send = async () => {
    setBusy(true);
    setFormError(null);
    setNotice(null);
    try {
      const data: Record<string, string> = {};
      if (matchId.trim()) data.matchId = matchId.trim();
      const payload = {
        title: title.trim(),
        body: body.trim(),
        platform: deviceId.trim() ? undefined : platform,
        deviceId: deviceId.trim() || undefined,
        imageUrl: imageUrl.trim() || undefined,
        data: Object.keys(data).length ? data : undefined,
      };
      const { data: result } = await apiRequest<PushResult>('/admin/notifications/send', {
        method: 'POST',
        body: payload,
      });
      setLastResult(result);
      setConfirmOpen(false);
      if (result.skipped === 'firebase_not_configured') {
        setNotice({ tone: 'warning', text: 'Firebase is not configured — nothing was sent.' });
      } else if (result.skipped === 'no_active_devices') {
        setNotice({ tone: 'warning', text: 'No active devices matched this filter.' });
      } else {
        setNotice({
          tone: 'info',
          text: `Sent ${result.sent} of ${result.targeted} (failed ${result.failed}, deactivated ${result.deactivated}).`,
        });
      }
      reload();
    } catch (err) {
      setConfirmOpen(false);
      setFormError(err instanceof ApiError ? err.describe() : 'Unexpected error.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        title="Notifications"
        description="Auto match alerts from homeList (toss → chase → result) plus manual FCM broadcasts."
        actions={
          <div className="flex gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                reload();
                reloadMatches();
              }}
              loading={refreshing || matchRefreshing}
              disabled={loading || matchLoading}
            >
              Refresh
            </Button>
          </div>
        }
      />

      {loading && !status ? (
        <LoadingState label="Loading Firebase status…" />
      ) : !status ? (
        error ? <ErrorState error={error} onRetry={reload} /> : <EmptyState title="No status" description="Could not load notification status." />
      ) : (
        <>
          {error && (
            <div className="mb-4">
              <InlineNotice>{error.describe()}</InlineNotice>
            </div>
          )}

          <div className="mb-4 grid grid-cols-1 gap-4 lg:grid-cols-3">
            <MetricCard
              label="Firebase status"
              value={status.firebaseReady ? 'Ready' : 'Off'}
              hint={
                status.firebaseReady ? (
                  <StatusBadge tone="success">Admin SDK connected</StatusBadge>
                ) : (
                  <StatusBadge tone="warning">Set FIREBASE_* on API</StatusBadge>
                )
              }
              footer={status.firebaseAppName ? `App: ${status.firebaseAppName}` : undefined}
            />
            <MetricCard
              label="Firebase project"
              value={status.projectId ?? '—'}
              hint="From Firebase Admin SDK (not MySQL)"
            />
            <MetricCard
              label="Service account"
              value={status.clientEmail ? status.clientEmail.split('@')[0] + '@…' : '—'}
              hint={status.clientEmail ?? 'Not connected'}
            />
          </div>

          <div className="mb-4">
            <Panel
              title="Auto match notifications"
              description="Turn ON for a match to push toss, chase, result, new batter 50/100, and new bowler 5-wicket. Enabling mid-match snapshots the current scorecard first — already completed 50s/100s/5-fors (including earlier innings) are not pushed."
            >
              {matchNotice && (
                <div className="mb-3">
                  <InlineNotice>
                    <span className={matchNotice.tone === 'warning' ? 'text-amber-800' : undefined}>{matchNotice.text}</span>
                  </InlineNotice>
                </div>
              )}
              {matchError && (
                <div className="mb-3">
                  <InlineNotice>{matchError.describe()}</InlineNotice>
                </div>
              )}
              {matchLoading && !matchRows ? (
                <LoadingState label="Loading matches…" />
              ) : !matchRows || matchRows.length === 0 ? (
                <EmptyState title="No matches on homeList" description="Live / upcoming / finished rows appear here from homeList." />
              ) : (
                <div className="overflow-x-auto">
                  <table className="min-w-full divide-y divide-slate-200 text-sm">
                    <thead className="bg-slate-50 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
                      <tr>
                        <th className="px-3 py-2">Match</th>
                        <th className="px-3 py-2">Status</th>
                        <th className="px-3 py-2">Next / last line</th>
                        <th className="px-3 py-2">Handled</th>
                        <th className="px-3 py-2">Alerts</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 bg-white">
                      {matchRows.map((row) => {
                        const line = row.result || row.chase || row.toss || '—';
                        return (
                          <tr key={row.matchId} className="align-top">
                            <td className="px-3 py-3">
                              <p className="font-medium text-slate-900">
                                {row.teamA} vs {row.teamB}
                              </p>
                              <p className="text-xs text-slate-500">
                                #{row.matchId}
                                {row.series ? ` · ${row.series}` : ''}
                              </p>
                            </td>
                            <td className="px-3 py-3">
                              <StatusBadge
                                tone={
                                  row.matchStatus?.toLowerCase() === 'live'
                                    ? 'success'
                                    : row.matchStatus?.toLowerCase() === 'finished'
                                      ? 'neutral'
                                      : 'info'
                                }
                              >
                                {row.matchStatus ?? '—'}
                              </StatusBadge>
                            </td>
                            <td className="max-w-sm px-3 py-3 text-slate-600">{line}</td>
                            <td className="px-3 py-3 text-xs text-slate-500">
                              {[
                                row.tossHandled ? 'toss' : null,
                                row.chaseHandled ? 'chase' : null,
                                row.resultHandled ? 'result' : null,
                                (row.milestonesSent?.length ?? 0) > 0
                                  ? `players:${row.milestonesSent.length}`
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(', ') || '—'}
                            </td>
                            <td className="px-3 py-3">
                              <Button
                                size="sm"
                                variant={row.notificationsEnabled ? 'danger' : 'primary'}
                                loading={toggleId === row.matchId}
                                disabled={toggleId !== null}
                                onClick={() => toggleMatch(row, !row.notificationsEnabled)}
                              >
                                {row.notificationsEnabled ? 'Turn off' : 'Turn on'}
                              </Button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </Panel>
          </div>

          <div className="mb-4">
            <Panel
              title="Send audience (app registrations)"
              description="FCM does not expose a device list. These counts come from installs that called POST /devices/register — that registry is what we send to through Firebase."
            >
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <MetricCard label="Active tokens" value={status.active} hint={`${status.registered} registered total`} />
                <MetricCard label="Android" value={status.android} hint="Active Android installs" />
                <MetricCard label="iOS" value={status.ios} hint="Active iOS installs" />
              </div>
            </Panel>
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-5">
            <div className="lg:col-span-3">
              <Panel title="Compose push" description="Broadcast to a platform, or leave Device ID filled to test one install.">
                <form className="space-y-4" onSubmit={openConfirm}>
                  <Field label="Title" htmlFor="push-title" error={title.trim().length > 200 ? 'Max 200 characters.' : undefined}>
                    <TextInput
                      id="push-title"
                      value={title}
                      maxLength={200}
                      placeholder="Match starting soon"
                      invalid={title.trim().length > 200}
                      onChange={(e) => setTitle(e.target.value)}
                    />
                  </Field>
                  <Field label="Body" htmlFor="push-body" error={body.trim().length > 1000 ? 'Max 1000 characters.' : undefined}>
                    <textarea
                      id="push-body"
                      rows={4}
                      maxLength={1000}
                      value={body}
                      placeholder="India vs Australia begins in 10 minutes."
                      onChange={(e) => setBody(e.target.value)}
                      className="block w-full rounded-md border-0 bg-white px-3 py-2 text-sm text-slate-900 shadow-sm ring-1 ring-inset ring-slate-300 placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:ring-indigo-600"
                    />
                  </Field>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <Field label="Platform" htmlFor="push-platform" hint="Ignored when Device ID is set.">
                      <Select
                        id="push-platform"
                        value={platform}
                        disabled={Boolean(deviceId.trim())}
                        onChange={(e) => setPlatform(e.target.value as PlatformFilter)}
                      >
                        <option value="all">{PLATFORM_LABEL.all}</option>
                        <option value="android">{PLATFORM_LABEL.android}</option>
                        <option value="ios">{PLATFORM_LABEL.ios}</option>
                      </Select>
                    </Field>
                    <Field label="Device ID (optional test)" htmlFor="push-device" hint="Same id the app sends to POST /devices/register.">
                      <TextInput
                        id="push-device"
                        value={deviceId}
                        maxLength={128}
                        placeholder="Leave empty to broadcast"
                        onChange={(e) => setDeviceId(e.target.value)}
                      />
                    </Field>
                  </div>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <Field label="Image URL (optional)" htmlFor="push-image">
                      <TextInput
                        id="push-image"
                        type="url"
                        value={imageUrl}
                        maxLength={500}
                        placeholder="https://…"
                        onChange={(e) => setImageUrl(e.target.value)}
                      />
                    </Field>
                    <Field label="matchId data (optional)" htmlFor="push-match" hint="Delivered to the app as data.matchId.">
                      <TextInput
                        id="push-match"
                        value={matchId}
                        maxLength={32}
                        placeholder="e.g. 61521"
                        onChange={(e) => setMatchId(e.target.value)}
                      />
                    </Field>
                  </div>

                  <FormError message={formError} />
                  {notice && (
                    <InlineNotice>
                      <span className={notice.tone === 'warning' ? 'text-amber-800' : undefined}>{notice.text}</span>
                    </InlineNotice>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
                    <p className="text-sm text-slate-500">
                      {deviceId.trim()
                        ? 'Will send to 1 device (if active).'
                        : `Estimated audience: ${audience} active ${platform === 'all' ? 'devices' : platform} device(s).`}
                    </p>
                    <Button type="submit" disabled={!canPreview || busy} loading={busy}>
                      Review & send
                    </Button>
                  </div>
                </form>
              </Panel>
            </div>

            <div className="space-y-4 lg:col-span-2">
              <Panel title="How it works">
                <ul className="list-disc space-y-2 pl-5 text-sm text-slate-600">
                  <li>App registers FCM token via <code className="text-xs">POST /api/v1/devices/register</code>.</li>
                  <li>This screen uses Firebase Admin on the API to multicast.</li>
                  <li>Filter Android or iOS, or test one deviceId.</li>
                  <li>Live scores stay on WebSocket — FCM is for alerts only.</li>
                </ul>
              </Panel>
              {lastResult && (
                <Panel title="Last send result">
                  <dl className="grid grid-cols-2 gap-3 text-sm">
                    <div>
                      <dt className="text-slate-500">Platform</dt>
                      <dd className="font-medium text-slate-900">{lastResult.platform}</dd>
                    </div>
                    <div>
                      <dt className="text-slate-500">Targeted</dt>
                      <dd className="font-medium text-slate-900">{lastResult.targeted}</dd>
                    </div>
                    <div>
                      <dt className="text-slate-500">Sent</dt>
                      <dd className="font-medium text-slate-900">{lastResult.sent}</dd>
                    </div>
                    <div>
                      <dt className="text-slate-500">Failed</dt>
                      <dd className="font-medium text-slate-900">{lastResult.failed}</dd>
                    </div>
                    <div>
                      <dt className="text-slate-500">Deactivated</dt>
                      <dd className="font-medium text-slate-900">{lastResult.deactivated}</dd>
                    </div>
                    <div>
                      <dt className="text-slate-500">Skipped</dt>
                      <dd className="font-medium text-slate-900">{lastResult.skipped ?? '—'}</dd>
                    </div>
                  </dl>
                </Panel>
              )}
            </div>
          </div>
        </>
      )}

      <ConfirmDialog
        open={confirmOpen}
        title="Send this notification?"
        message={
          <span>
            {deviceId.trim() ? (
              <>
                Send <strong>{title.trim()}</strong> to device <code>{deviceId.trim()}</code>.
              </>
            ) : (
              <>
                Send <strong>{title.trim()}</strong> to about <strong>{audience}</strong> active device(s)
                ({PLATFORM_LABEL[platform]}).
              </>
            )}
          </span>
        }
        confirmLabel="Send now"
        busy={busy}
        onConfirm={send}
        onClose={() => !busy && setConfirmOpen(false)}
      />
    </>
  );
}
