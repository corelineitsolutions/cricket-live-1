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
import type { PushResult, PushStatus } from '@/lib/types';
import { useApi } from '@/lib/use-api';

type PlatformFilter = 'all' | 'android' | 'ios';

const PLATFORM_LABEL: Record<PlatformFilter, string> = {
  all: 'All platforms (Android + iOS)',
  android: 'Android only',
  ios: 'iOS only',
};

export default function NotificationsPage() {
  const { data: status, error, loading, refreshing, reload } = useApi<PushStatus>('/admin/notifications/status');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [platform, setPlatform] = useState<PlatformFilter>('all');
  const [deviceId, setDeviceId] = useState('');
  const [imageUrl, setImageUrl] = useState('');
  const [matchId, setMatchId] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'info' | 'warning'; text: string } | null>(null);
  const [lastResult, setLastResult] = useState<PushResult | null>(null);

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
        description="Send Firebase Cloud Messaging pushes to registered app installs. Filter by Android, iOS, or a single device."
        actions={
          <Button variant="secondary" size="sm" onClick={reload} loading={refreshing} disabled={loading}>
            Refresh status
          </Button>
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
