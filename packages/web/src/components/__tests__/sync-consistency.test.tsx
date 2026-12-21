import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { api, type SyncStatusResponse } from '../../api.js';
import { SyncPage } from '../SyncPage.js';

describe('sync status and SyncPage consistency', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('preserves structured contacts and bridge diagnostics when /sync/reminders/status returns 502', async () => {
    const payload: SyncStatusResponse = {
      configured: true,
      ok: false,
      error: 'The operation was aborted due to timeout',
      macserver_dependency: false,
      shortcut_sync_available: true,
      write_enabled: true,
      contacts: {
        contacts_write_enabled: true,
        reminders_write_enabled: true,
        carddav_connected: true,
        transport_mode: 'direct_carddav',
      },
      auto_sync: {
        enabled: true,
        interval_sec: 300,
        last_run_at: '2026-12-21T06:46:13.279Z',
        last_result: { pushed: 0, updated: 0, pulled_completed: 0, errors: ['原提醒待核对'] },
      },
    };
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(payload, { status: 502 })));

    const status = await api.getSyncStatus();
    expect(status.ok).toBe(false);
    expect(status.contacts?.contacts_write_enabled).toBe(true);
    expect(status.auto_sync?.last_result?.errors).toEqual(['原提醒待核对']);
  });

  it('renders Beijing time, live Work count, degraded error, and keeps Contacts enabled when Reminders fails', () => {
    const degraded: SyncStatusResponse = {
      configured: true,
      ok: false,
      error: '2FA session expired',
      macserver_dependency: false,
      shortcut_sync_available: true,
      write_enabled: true,
      contacts: {
        contacts_write_enabled: true,
        reminders_write_enabled: true,
        carddav_connected: true,
        transport_mode: 'direct_carddav',
      },
      auto_sync: {
        enabled: true,
        interval_sec: 300,
        last_run_at: '2026-12-21T06:46:13.279Z',
        last_result: { pushed: 0, updated: 0, pulled_completed: 0, errors: [] },
      },
    };
    const degradedHtml = renderToStaticMarkup(
      <SyncPage sync={degraded} section="all" onToast={() => {}} onChanged={() => {}} />,
    );
    expect(degradedHtml).toContain('写入已开启 · 保留原有手写备注');
    expect(degradedHtml).toContain('提醒桥接异常 · 2FA session expired');
    expect(degradedHtml).toContain('2026-12-21 14:46 北京');
    expect(degradedHtml).not.toContain('UTC');

    const healthy: SyncStatusResponse = {
      ...degraded,
      ok: true,
      error: undefined,
      bridge: {
        status: 'ok',
        engine: 'pyicloud-cloudkit',
        authenticated: true,
        trusted: true,
        active_lists_count: 5,
        write_enabled: true,
        cookie_min_remaining_days: 30,
        hsa_trust_remaining_days: 90,
      },
      active_lists: [
        { list_id: 'List/work', title: '工作待办 Work', count: 1, metadata_count: 0, count_source: 'live' },
      ],
    };
    const healthyHtml = renderToStaticMarkup(
      <SyncPage sync={healthy} section="reminders" onToast={() => {}} onChanged={() => {}} />,
    );
    expect(healthyHtml).toContain('已连接 iCloud 提醒事项');
    expect(healthyHtml).toContain('工作待办未完成 1 项');
  });
});
