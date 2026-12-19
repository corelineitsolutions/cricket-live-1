'use client';

import type { ReactNode } from 'react';
import { useMemo, useState } from 'react';
import { PageHeader } from '@/components/layout/header';
import { Button } from '@/components/ui/button';
import { DataTable, type Column } from '@/components/ui/data-table';
import { Field, TextInput } from '@/components/ui/form';
import { MetricCard, UsageBar } from '@/components/ui/metric-card';
import { DescriptionList, Panel } from '@/components/ui/panel';
import { EmptyState, ErrorState, InlineNotice, LoadingState } from '@/components/ui/states';
import { healthTone, StatusBadge } from '@/components/ui/status-badge';
import { dayBoundary, localDateInput } from '@/lib/date-filter';
import { formatDateTime, formatInterval, formatNumber, formatRelative, humanize } from '@/lib/format';
import type { ActivityWindow, Dashboard, DashboardActiveDevice, DownloadWindow } from '@/lib/types';
import { useApi, useNow } from '@/lib/use-api';

const REFRESH_MS = 15_000;

const WINDOW_CHIPS: Array<{ id: ActivityWindow; label: string }> = [
  { id: '1h', label: '1 hour' },
  { id: '7h', label: '7 hours' },
  { id: '24h', label: '24 hours' },
  { id: '2d', label: '2 days' },
  { id: '7d', label: '7 days' },
];

const DOWNLOAD_CHIPS: Array<{ id: DownloadWindow; label: string }> = [
  { id: 'today', label: 'Today' },
  { id: '7d', label: 'Last 7 days' },
];

const WORKER_HEALTH_TEXT: Record<Dashboard['dependencies']['worker'], string> = {
  up: 'Reporting normally',
  down: 'No report recently: crashed or stuck',
  disabled: 'Disabled (no Latiyal token)',
  unknown: 'Never reported, or Redis unavailable',
};

function ServiceTile({ name, status, detail }: { name: string; status: string; detail: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 rounded-md border border-slate-200 p-4">
      <div>
        <p className="text-sm font-medium text-slate-900">{name}</p>
        <p className="mt-0.5 text-xs text-slate-500">{detail}</p>
      </div>
      <StatusBadge tone={healthTone(status)}>{status === 'up' ? 'Up' : humanize(status)}</StatusBadge>
    </div>
  );
}

export default function DashboardPage() {
  const now = useNow();
  const [window, setWindow] = useState<ActivityWindow>('24h');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const customActive = Boolean(customFrom);
  const [downloadWindow, setDownloadWindow] = useState<DownloadWindow>('today');
  const [downloadFrom, setDownloadFrom] = useState('');
  const [downloadTo, setDownloadTo] = useState('');
  const downloadCustomActive = Boolean(downloadFrom);

  const query = useMemo(() => {
    const activity = customActive
      ? {
          activeFrom: dayBoundary(customFrom, 'start'),
          activeTo: customTo ? dayBoundary(customTo, 'end') : undefined,
        }
      : { window };

    const today = localDateInput(0);
    const downloads = downloadCustomActive
      ? {
          downloadFrom: dayBoundary(downloadFrom, 'start'),
          downloadTo: downloadTo ? dayBoundary(downloadTo, 'end') : undefined,
        }
      : downloadWindow === '7d'
        ? {
            downloadWindow,
            downloadFrom: dayBoundary(localDateInput(6), 'start'),
            downloadTo: dayBoundary(today, 'end'),
          }
        : {
            downloadWindow,
            downloadFrom: dayBoundary(today, 'start'),
            downloadTo: dayBoundary(today, 'end'),
          };

    return { ...activity, ...downloads };
  }, [customActive, customFrom, customTo, window, downloadCustomActive, downloadFrom, downloadTo, downloadWindow]);

  const { data, error, loading, refreshing, lastLoadedAt, reload } = useApi<Dashboard>('/admin/dashboard', {
    pollMs: REFRESH_MS,
    query,
  });

  if (loading) {
    return <LoadingState label="Loading dashboard…" />;
  }
  if (!data) {
    return (
      <>
        <PageHeader title="Dashboard" />
        <ErrorState title="NestJS API unreachable" error={error ?? 'No data'} onRetry={reload} />
      </>
    );
  }

  const { provider: sm, dependencies: deps, activity, ask } = data;
  const downloads = data.downloads ?? { selected: 'today' as const, from: '', to: null, count: null };
  const lastSuccessAge = sm.lastSuccessAt ? now - Date.parse(sm.lastSuccessAt) : null;
  const pollIsLate = lastSuccessAge !== null && lastSuccessAge > Math.max(3 * (sm.pollingIntervalMs ?? sm.configuredIntervalsMs.idle), 120_000);

  const deviceColumns: Column<DashboardActiveDevice>[] = [
    { key: 'deviceId', header: 'Device ID', render: (d) => <code className="text-xs text-slate-900">{d.deviceId}</code> },
    { key: 'platform', header: 'Platform', render: (d) => (d.platform === 'ios' ? 'iOS' : 'Android') },
    { key: 'appVersion', header: 'App', render: (d) => d.appVersion ?? '—' },
    {
      key: 'lastSeen',
      header: 'Last active',
      render: (d) => <span title={formatDateTime(d.lastSeenAt)}>{formatRelative(d.lastSeenAt, now)}</span>,
    },
    {
      key: 'status',
      header: 'Push',
      render: (d) =>
        d.isActive ? <StatusBadge tone="success">Active</StatusBadge> : <StatusBadge tone="neutral">Inactive</StatusBadge>,
    },
  ];

  const lastQ = ask.lastQuestion;

  return (
    <>
      <PageHeader
        title="Dashboard"
        description={`Refreshes every ${REFRESH_MS / 1000} s · updated ${formatRelative(lastLoadedAt ? new Date(lastLoadedAt).toISOString() : null, now)}`}
        actions={
          <Button variant="secondary" size="sm" onClick={reload} loading={refreshing}>
            Refresh
          </Button>
        }
      />

      {error && (
        <div className="mb-4">
          <InlineNotice>Last refresh failed ({error.describe()}). Showing the previous data.</InlineNotice>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard label="Live matches" value={formatNumber(data.matches.liveCount)} hint={data.matches.liveCount === null ? 'Live store unavailable' : 'In the live feed now'} />
        <MetricCard label="Registered devices" value={formatNumber(data.devices.registered)} />
        <MetricCard
          label="Live users"
          value={formatNumber(data.realtime.connectedClients)}
          footer={`${data.realtime.instances} API instance${data.realtime.instances === 1 ? '' : 's'} reporting`}
        />
        <MetricCard
          label="Active ads"
          value={formatNumber(data.ads.visibleNow)}
          hint={`${formatNumber(data.ads.enabled)} enabled · ${formatNumber(data.ads.total)} total`}
        />
      </div>

      <div className="mt-6">
        <Panel
          title={downloadCustomActive ? 'Downloads' : downloadWindow === '7d' ? 'Downloads (last 7 days)' : 'Downloads today'}
          description="New app installs that registered with the API. Pick today, last 7 days, or a custom date."
        >
          <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
            <div>
              <p className="text-3xl font-semibold tracking-tight text-slate-900 tabular-nums">
                {formatNumber(downloads.count)}
              </p>
              <p className="mt-1 text-sm text-slate-500">
                {downloads.count === null ? 'Device registry unavailable' : 'First-time device registrations'}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {DOWNLOAD_CHIPS.map((chip) => {
                const selected = !downloadCustomActive && downloadWindow === chip.id;
                return (
                  <button
                    key={chip.id}
                    type="button"
                    onClick={() => {
                      setDownloadFrom('');
                      setDownloadTo('');
                      setDownloadWindow(chip.id);
                    }}
                    className={`rounded-md px-3 py-1.5 text-sm font-medium ring-1 transition-colors ${
                      selected
                        ? 'bg-indigo-600 text-white ring-indigo-600'
                        : 'bg-white text-slate-700 ring-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    {chip.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label="Custom from" htmlFor="downloadFrom">
              <TextInput
                id="downloadFrom"
                type="date"
                value={downloadFrom}
                onChange={(e) => setDownloadFrom(e.target.value)}
              />
            </Field>
            <Field label="Custom to" htmlFor="downloadTo">
              <TextInput
                id="downloadTo"
                type="date"
                value={downloadTo}
                min={downloadFrom || undefined}
                onChange={(e) => setDownloadTo(e.target.value)}
              />
            </Field>
            <div className="flex items-end gap-2">
              {downloadCustomActive && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setDownloadFrom('');
                    setDownloadTo('');
                  }}
                >
                  Clear custom
                </Button>
              )}
            </div>
          </div>
        </Panel>
      </div>

      <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2">
        <MetricCard
          label="Questions today (UTC)"
          value={formatNumber(ask.questionsToday)}
          hint={ask.questionsToday === null ? 'Ask log unavailable' : 'From AI training log (AI_LOG_QUESTIONS)'}
        />
        <MetricCard
          label="Last question"
          value={
            lastQ ? (
              <span className="block text-lg font-semibold leading-snug text-slate-900 normal-case tracking-normal">
                {lastQ.question}
              </span>
            ) : (
              '—'
            )
          }
          hint={
            lastQ ? (
              <span title={formatDateTime(lastQ.createdAt)}>
                {formatRelative(lastQ.createdAt, now)} · {lastQ.language.toUpperCase()} · {humanize(lastQ.outcome)}
                {lastQ.matchId ? ` · match ${lastQ.matchId}` : ''}
              </span>
            ) : (
              'No Ask logged yet'
            )
          }
          footer={lastQ?.answerPreview ? <span className="line-clamp-2 text-slate-600">{lastQ.answerPreview}</span> : undefined}
        />
      </div>

      <div className="mt-6">
        <Panel
          title="Last active players"
          description="Devices by lastSeenAt. Pick a window or a custom date range."
          actions={
            <span className="text-sm font-medium text-slate-700 tabular-nums">
              {formatNumber(activity.selectedCount)} active
            </span>
          }
        >
          <div className="mb-4 flex flex-wrap gap-2">
            {WINDOW_CHIPS.map((chip) => {
              const count = activity.windows[chip.id];
              const selected = !customActive && activity.selected === chip.id;
              return (
                <button
                  key={chip.id}
                  type="button"
                  onClick={() => {
                    setCustomFrom('');
                    setCustomTo('');
                    setWindow(chip.id);
                  }}
                  className={`rounded-md px-3 py-1.5 text-sm font-medium ring-1 transition-colors ${
                    selected
                      ? 'bg-indigo-600 text-white ring-indigo-600'
                      : 'bg-white text-slate-700 ring-slate-200 hover:bg-slate-50'
                  }`}
                >
                  {chip.label}
                  <span className={`ml-1.5 tabular-nums ${selected ? 'text-indigo-100' : 'text-slate-500'}`}>
                    {formatNumber(count)}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label="Custom from" htmlFor="activeFrom">
              <TextInput
                id="activeFrom"
                type="date"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
              />
            </Field>
            <Field label="Custom to" htmlFor="activeTo">
              <TextInput
                id="activeTo"
                type="date"
                value={customTo}
                min={customFrom || undefined}
                onChange={(e) => setCustomTo(e.target.value)}
              />
            </Field>
            <div className="flex items-end gap-2">
              {customActive && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setCustomFrom('');
                    setCustomTo('');
                  }}
                >
                  Clear custom
                </Button>
              )}
            </div>
          </div>

          {activity.recent.length === 0 ? (
            <EmptyState
              title="No devices in this window"
              description={
                customActive
                  ? 'Try a wider custom range, or pick 7 days.'
                  : 'No app installs reported activity in this period.'
              }
            />
          ) : (
            <DataTable
              columns={deviceColumns}
              rows={activity.recent}
              rowKey={(row) => row.deviceId}
              busy={refreshing}
              caption="Recently active devices"
            />
          )}
        </Panel>
      </div>

      <div className="mt-6">
        <Panel title="Infrastructure" description="Each service is checked independently.">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <ServiceTile name="NestJS API" status={deps.api} detail="Answered this request" />
            <ServiceTile name="Live-score worker" status={deps.worker} detail={WORKER_HEALTH_TEXT[deps.worker]} />
            <ServiceTile name="Redis" status={deps.redis} detail={deps.redis === 'up' ? 'Live state, cache, pub/sub' : 'Live data and caching unavailable'} />
            <ServiceTile name="MySQL" status={deps.mysql} detail={deps.mysql === 'up' ? 'Stored matches, devices, ads' : 'Stored data unavailable'} />
          </div>
        </Panel>
      </div>

      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Panel
          title="Latiyal worker"
          actions={<StatusBadge tone={healthTone(sm.workerState)}>{sm.workerState ? humanize(sm.workerState) : 'No status'}</StatusBadge>}
        >
          {pollIsLate && (
            <div className="mb-3">
              <InlineNotice>The last successful poll is older than expected. Check the worker logs.</InlineNotice>
            </div>
          )}
          <DescriptionList
            items={[
              { label: 'Status message', value: sm.workerMessage ?? '—' },
              {
                label: 'Last successful poll',
                value: sm.lastSuccessAt ? (
                  <span title={formatDateTime(sm.lastSuccessAt)}>
                    {formatRelative(sm.lastSuccessAt, now)}
                    {sm.lastSuccess && (
                      <span className="text-slate-500">
                        {' '}
                        · {sm.lastSuccess.liveMatches} live · {sm.lastSuccess.durationMs} ms
                      </span>
                    )}
                  </span>
                ) : (
                  'Never'
                ),
              },
              {
                label: 'Last error',
                value: sm.lastError ? (
                  <span>
                    <span className="font-medium text-rose-700">
                      {humanize(sm.lastError.kind)}
                      {sm.lastError.status ? ` (HTTP ${sm.lastError.status})` : ''}
                    </span>{' '}
                    <span className="text-slate-500" title={formatDateTime(sm.lastError.at)}>
                      {formatRelative(sm.lastError.at, now)}
                    </span>
                    <span className="mt-0.5 block text-xs text-slate-500">{sm.lastError.message}</span>
                  </span>
                ) : (
                  'None'
                ),
              },
              {
                label: 'Polling interval',
                value: (
                  <span>
                    {formatInterval(sm.pollingIntervalMs)}
                    <span className="text-slate-500">
                      {' '}
                      · next {formatRelative(sm.nextPollAt, now)} · configured idle {formatInterval(sm.configuredIntervalsMs.idle)} / live{' '}
                      {formatInterval(sm.configuredIntervalsMs.live)} / close finish {formatInterval(sm.configuredIntervalsMs.active)}
                    </span>
                  </span>
                ),
              },
              { label: 'Worker last report', value: formatRelative(sm.workerUpdatedAt, now) },
            ]}
          />
        </Panel>

        <Panel title="Latiyal usage" description="Counted across every worker and API instance through Redis.">
          <div className="mb-4">
            <div className="mb-1.5 flex items-baseline justify-between text-sm">
              <span className="font-medium text-slate-900">
                {formatNumber(sm.callsThisHour)} {sm.hourlyLimit === null ? '' : `/ ${formatNumber(sm.hourlyLimit)} `}calls this hour
              </span>
              <span className="text-slate-500">resets {formatRelative(sm.quotaResetsAt, now)}</span>
            </div>
            {sm.hourlyLimit !== null && <UsageBar used={sm.callsThisHour ?? 0} limit={sm.hourlyLimit} />}
          </div>
          <DescriptionList
            items={[
              { label: 'Calls this hour', value: formatNumber(sm.callsThisHour) },
              { label: 'Configured limit', value: sm.hourlyLimit === null ? 'Unlimited' : `${formatNumber(sm.hourlyLimit)} / hour` },
              {
                label: 'Remaining quota',
                value: sm.remainingQuota === null ? (sm.hourlyLimit === null ? 'Unlimited' : 'Unavailable') : (
                  <span>
                    {formatNumber(sm.remainingQuota)}
                    <span className="text-slate-500"> · {sm.quotaSource === 'api' ? 'from API headers' : 'local count'}</span>
                  </span>
                ),
              },
              {
                label: 'HTTP 429 responses',
                value: (
                  <span className={sm.count429 ? 'font-medium text-rose-700' : ''}>
                    {formatNumber(sm.count429)}
                    {sm.last429At && <span className="font-normal text-slate-500"> · last {formatRelative(sm.last429At, now)}</span>}
                  </span>
                ),
              },
              {
                label: 'App requests (feeds, scorecard, commentary)',
                value:
                  sm.onDemandHourlyLimit === null
                    ? `${formatNumber(sm.onDemandCallsThisHour)} calls this hour`
                    : `${formatNumber(sm.onDemandCallsThisHour)} / ${formatNumber(sm.onDemandHourlyLimit)} calls this hour`,
              },
              { label: 'Last HTTP status', value: sm.lastStatus ?? '—' },
            ]}
          />
        </Panel>
      </div>
    </>
  );
}
