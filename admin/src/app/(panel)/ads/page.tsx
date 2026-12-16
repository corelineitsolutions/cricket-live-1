'use client';

import { useMemo, useState } from 'react';
import { AdFormModal } from '@/components/ads/ad-form-modal';
import { PageHeader } from '@/components/layout/header';
import { Button } from '@/components/ui/button';
import { Field, Select } from '@/components/ui/form';
import { ConfirmDialog } from '@/components/ui/modal';
import { Pagination } from '@/components/ui/pagination';
import { EmptyState, ErrorState, InlineNotice, LoadingState } from '@/components/ui/states';
import { StatusBadge, type Tone } from '@/components/ui/status-badge';
import { adState, type AdState } from '@/lib/ad-form';
import { ApiError, apiRequest } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { AD_PLACEMENT_LABELS, AD_PLACEMENTS, type Ad, type AdPlacement } from '@/lib/types';
import { useApi, useNow } from '@/lib/use-api';

const PAGE_SIZE = 50;

const STATE_BADGE: Record<AdState, { tone: Tone; label: string }> = {
  visible: { tone: 'success', label: 'Showing' },
  scheduled: { tone: 'info', label: 'Scheduled' },
  expired: { tone: 'warning', label: 'Expired' },
  inactive: { tone: 'neutral', label: 'Inactive' },
};

type Editing = { ad: Ad | null } | null;
type Deleting = { kind: 'one'; ad: Ad } | { kind: 'group'; groupId: string; title: string; count: number } | null;

/** Group multi-placement creatives into one admin row. */
export function groupAds(ads: Ad[]): Array<{ key: string; groupId: string | null; members: Ad[] }> {
  const map = new Map<string, { key: string; groupId: string | null; members: Ad[] }>();
  for (const ad of ads) {
    const key =
      ad.groupId ||
      `solo:${ad.title}\0${ad.imageUrl}\0${ad.clickUrl}\0${ad.priority}\0${ad.displaySeconds}\0${ad.startAt ?? ''}\0${ad.endAt ?? ''}`;
    const existing = map.get(key);
    if (existing) {
      existing.members.push(ad);
      if (!existing.groupId && ad.groupId) existing.groupId = ad.groupId;
    } else {
      map.set(key, { key, groupId: ad.groupId ?? null, members: [ad] });
    }
  }
  return [...map.values()];
}

export default function AdsPage() {
  const now = useNow(30_000);
  const [placement, setPlacement] = useState<'' | AdPlacement>('');
  const [status, setStatus] = useState<'' | 'true' | 'false'>('');
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<Editing>(null);
  const [deleting, setDeleting] = useState<Deleting>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [notice, setNotice] = useState<{ tone: 'info' | 'warning'; text: string } | null>(null);

  const { data, meta, error, loading, refreshing, reload } = useApi<Ad[]>('/admin/ads', {
    query: { page, limit: PAGE_SIZE, placement: placement || undefined, isActive: status || undefined },
  });

  const groups = useMemo(() => groupAds(data ?? []), [data]);

  const run = async (key: string, action: () => Promise<unknown>, success: string) => {
    setBusyKey(key);
    setNotice(null);
    try {
      await action();
      setNotice({ tone: 'info', text: success });
      reload();
    } catch (err) {
      setNotice({ tone: 'warning', text: err instanceof ApiError ? err.describe() : 'Unexpected error.' });
    } finally {
      setBusyKey(null);
    }
  };

  const toggleOne = (ad: Ad) =>
    run(
      ad.id,
      () => apiRequest<Ad>(`/admin/ads/${ad.id}/${ad.isActive ? 'deactivate' : 'activate'}`, { method: 'PATCH' }),
      `"${ad.title}" (${AD_PLACEMENT_LABELS[ad.placement]}) ${ad.isActive ? 'deactivated' : 'activated'}.`,
    );

  const toggleGroup = (groupId: string, title: string, currentlyActive: boolean) =>
    run(
      groupId,
      () =>
        apiRequest(`/admin/ads/groups/${groupId}/${currentlyActive ? 'deactivate' : 'activate'}`, {
          method: 'PATCH',
        }),
      `"${title}" ${currentlyActive ? 'deactivated' : 'activated'} on all placements.`,
    );

  const confirmDelete = async () => {
    if (!deleting) return;
    if (deleting.kind === 'one') {
      const ad = deleting.ad;
      await run(ad.id, () => apiRequest(`/admin/ads/${ad.id}`, { method: 'DELETE' }), `"${ad.title}" deleted.`);
    } else {
      const { groupId, title, count } = deleting;
      await run(
        groupId,
        () => apiRequest(`/admin/ads/groups/${groupId}`, { method: 'DELETE' }),
        `"${title}" deleted from ${count} placements.`,
      );
    }
    setDeleting(null);
  };

  const filtered = placement !== '' || status !== '';

  return (
    <>
      <PageHeader
        title="Ads"
        description="Ads served to the app by GET /api/v1/ads. Multi-placement creatives show as one row."
        actions={<Button onClick={() => setEditing({ ad: null })}>New ad</Button>}
      />

      <div className="mb-4 grid grid-cols-1 gap-4 rounded-lg bg-white p-4 shadow-sm ring-1 ring-slate-200 sm:grid-cols-3">
        <Field label="Placement" htmlFor="filter-placement">
          <Select
            id="filter-placement"
            value={placement}
            onChange={(e) => {
              setPlacement(e.target.value as '' | AdPlacement);
              setPage(1);
            }}
          >
            <option value="">All placements</option>
            {AD_PLACEMENTS.map((value) => (
              <option key={value} value={value}>
                {AD_PLACEMENT_LABELS[value]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Status" htmlFor="filter-status">
          <Select
            id="filter-status"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value as '' | 'true' | 'false');
              setPage(1);
            }}
          >
            <option value="">Active and inactive</option>
            <option value="true">Active only</option>
            <option value="false">Inactive only</option>
          </Select>
        </Field>
      </div>

      {notice && (
        <div className="mb-4">
          <InlineNotice tone={notice.tone}>{notice.text}</InlineNotice>
        </div>
      )}

      {loading ? (
        <LoadingState label="Loading ads…" />
      ) : !data ? (
        <ErrorState error={error ?? 'No data'} onRetry={reload} />
      ) : (
        <>
          {error && (
            <div className="mb-4">
              <InlineNotice>{error.describe()}</InlineNotice>
            </div>
          )}
          {groups.length === 0 ? (
            <EmptyState
              title={filtered ? 'No ads match these filters' : 'No ads yet'}
              description={filtered ? 'Try another placement or status.' : 'Create the first ad to show it in the app.'}
              action={!filtered && <Button onClick={() => setEditing({ ad: null })}>New ad</Button>}
            />
          ) : (
            <div className={`space-y-3 transition-opacity ${refreshing ? 'opacity-60' : ''}`}>
              {groups.map((group) => {
                const primary = group.members[0]!;
                const multi = group.members.length > 1;
                const open = expanded[group.key] ?? false;
                const allActive = group.members.every((m) => m.isActive);
                const anyActive = group.members.some((m) => m.isActive);
                const groupBusy = busyKey === (group.groupId ?? primary.id);
                const states = [...new Set(group.members.map((m) => adState(m, now)))];
                const badge =
                  states.length === 1
                    ? STATE_BADGE[states[0]!]
                    : { tone: 'warning' as Tone, label: 'Mixed' };

                return (
                  <article key={group.key} className="rounded-lg bg-white shadow-sm ring-1 ring-slate-200">
                    <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between">
                      <div className="flex min-w-0 flex-1 gap-3">
                        <a
                          href={primary.clickUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="block w-24 shrink-0"
                          title={primary.clickUrl}
                        >
                          {/* eslint-disable-next-line @next/next/no-img-element -- arbitrary external ad creatives */}
                          <img
                            src={primary.imageUrl}
                            alt={primary.title}
                            loading="lazy"
                            referrerPolicy="no-referrer"
                            className="h-12 w-24 rounded border border-slate-200 bg-slate-50 object-contain"
                          />
                        </a>
                        <div className="min-w-0">
                          <p className="truncate font-medium text-slate-900">{primary.title}</p>
                          <p className="truncate text-xs text-slate-500">{primary.clickUrl}</p>
                          <div className="mt-1.5 flex flex-wrap items-center gap-2">
                            <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                            <span className="text-xs text-slate-500">Priority {primary.priority}</span>
                            {multi ? (
                              <button
                                type="button"
                                className="text-xs font-medium text-indigo-600 hover:text-indigo-500"
                                onClick={() => setExpanded((c) => ({ ...c, [group.key]: !open }))}
                              >
                                {open ? 'Hide' : 'Show'} {group.members.length} placements
                              </button>
                            ) : (
                              <span className="text-xs text-slate-500">
                                {AD_PLACEMENT_LABELS[primary.placement] ?? primary.placement}
                              </span>
                            )}
                          </div>
                          <p className="mt-1 text-xs text-slate-500">
                            From: {primary.startAt ? formatDateTime(primary.startAt) : 'immediately'} · Until:{' '}
                            {primary.endAt ? formatDateTime(primary.endAt) : 'no end'}
                          </p>
                        </div>
                      </div>
                      <div className="flex flex-wrap justify-end gap-1">
                        <Button variant="ghost" size="sm" onClick={() => setEditing({ ad: primary })} disabled={groupBusy}>
                          Edit
                        </Button>
                        {multi ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            loading={groupBusy}
                            onClick={() => {
                              if (group.groupId) {
                                void toggleGroup(group.groupId, primary.title, allActive || anyActive);
                                return;
                              }
                              void run(
                                primary.id,
                                async () => {
                                  const turnOn = !(allActive || anyActive);
                                  await Promise.all(
                                    group.members.map((m) =>
                                      apiRequest(`/admin/ads/${m.id}/${turnOn ? 'activate' : 'deactivate'}`, {
                                        method: 'PATCH',
                                      }),
                                    ),
                                  );
                                },
                                `"${primary.title}" ${allActive || anyActive ? 'deactivated' : 'activated'} on all placements.`,
                              );
                            }}
                          >
                            {allActive || anyActive ? 'Deactivate all' : 'Activate all'}
                          </Button>
                        ) : (
                          <Button variant="ghost" size="sm" loading={busyKey === primary.id} onClick={() => toggleOne(primary)}>
                            {primary.isActive ? 'Deactivate' : 'Activate'}
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-rose-600 hover:text-rose-700"
                          disabled={groupBusy}
                          onClick={() =>
                            setDeleting(
                              group.groupId && multi
                                ? {
                                    kind: 'group',
                                    groupId: group.groupId,
                                    title: primary.title,
                                    count: group.members.length,
                                  }
                                : { kind: 'one', ad: primary },
                            )
                          }
                        >
                          {multi && group.groupId ? 'Delete all' : 'Delete'}
                        </Button>
                      </div>
                    </div>

                    {multi && open && (
                      <div className="border-t border-slate-100 bg-slate-50 px-4 py-3">
                        <p className="mb-2 text-xs font-medium uppercase tracking-wide text-slate-500">Placements</p>
                        <ul className="space-y-2">
                          {group.members.map((member) => {
                            const memberBadge = STATE_BADGE[adState(member, now)];
                            return (
                              <li
                                key={member.id}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-white px-3 py-2 ring-1 ring-slate-200"
                              >
                                <div className="flex items-center gap-2">
                                  <span className="text-sm text-slate-800">
                                    {AD_PLACEMENT_LABELS[member.placement] ?? member.placement}
                                  </span>
                                  <StatusBadge tone={memberBadge.tone}>{memberBadge.label}</StatusBadge>
                                </div>
                                <div className="flex gap-1">
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => setEditing({ ad: member })}
                                    disabled={busyKey === member.id}
                                  >
                                    Edit
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    loading={busyKey === member.id}
                                    onClick={() => toggleOne(member)}
                                  >
                                    {member.isActive ? 'Off' : 'On'}
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    className="text-rose-600 hover:text-rose-700"
                                    disabled={busyKey === member.id}
                                    onClick={() => setDeleting({ kind: 'one', ad: member })}
                                  >
                                    Delete
                                  </Button>
                                </div>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
          {meta && meta.total > 0 && <Pagination meta={meta} onPageChange={setPage} />}
        </>
      )}

      {editing && (
        <AdFormModal
          key={editing.ad?.id ?? 'new'}
          ad={editing.ad}
          onClose={() => setEditing(null)}
          onSaved={(saved, createdCount) => {
            setEditing(null);
            const text = editing.ad
              ? saved.groupId
                ? `"${saved.title}" updated (all placements in this group).`
                : `"${saved.title}" updated.`
              : createdCount && createdCount > 1
                ? `"${saved.title}" created on ${createdCount} placements (one row).`
                : `"${saved.title}" created.`;
            setNotice({ tone: 'info', text });
            reload();
          }}
        />
      )}

      <ConfirmDialog
        open={deleting !== null}
        title={deleting?.kind === 'group' ? 'Delete all placements' : 'Delete ad'}
        message={
          deleting?.kind === 'group' ? (
            <>
              Permanently delete <span className="font-medium text-slate-900">{deleting.title}</span> from{' '}
              {deleting.count} placements? This cannot be undone.
            </>
          ) : (
            <>
              Permanently delete <span className="font-medium text-slate-900">{deleting?.ad.title}</span>
              {deleting?.ad ? ` (${AD_PLACEMENT_LABELS[deleting.ad.placement]})` : ''}? This cannot be undone.
            </>
          )
        }
        confirmLabel="Delete"
        busy={
          deleting !== null &&
          busyKey === (deleting.kind === 'group' ? deleting.groupId : deleting.ad.id)
        }
        onConfirm={confirmDelete}
        onClose={() => setDeleting(null)}
      />
    </>
  );
}
