import {
  faClockRotateLeft,
  faCloudArrowUp,
  faPlus,
  faShareNodes,
} from '@fortawesome/free-solid-svg-icons';
import type {StackScreenProps} from '@react-navigation/stack';
import React, {useCallback, useEffect, useState} from 'react';
import {ActivityIndicator, RefreshControl, ScrollView, Share, Text, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {
  assetsSync,
  getAssetsStatus,
  getConfig,
  getMenu,
  getModels,
  getMcpServers,
  getWorkspaceTree,
  readWorkspaceText,
  saveMenu,
  saveMcpServers,
  setCustomProvider,
  updateConfig,
  createWorkspaceText,
} from '../api/cowApi';
import {CardLabel, ChoiceSheet, Footnote, SettingCard, SettingRow} from '../components/settings';
import {showToast, ToastHost} from '../components/Toast';
import {PageHeader} from '../components/ui';
import {tr, trf, getLang} from '../i18n';
import type {RootStackParamList} from '../navigation/types';
import type {AssetsSync} from '../protocol/assets';
import type {MenuDoc, McpServer, WorkspaceEntry} from '../protocol/resources';
import {activeServer, describeConnectError} from '../store/serverStore';
import {makeStyles, useTheme} from '../theme/theme';

type Props = StackScreenProps<RootStackParamList, 'Backup'>;

/** Where backups live in the agent's workspace; asset sync carries them to the cloud. */
const BACKUP_DIR = 'newbeebot/backups';

interface BackupFile {
  saved_at: string;
  app: string;
  version?: string;
  config?: Record<string, unknown>;
  providers?: {name: string; api_base?: string; model?: string}[];
  mcp?: {servers: McpServer[]};
  menu?: MenuDoc | null;
}

/** The config fields worth keeping: the ones the settings screens can change. */
const BACKUP_CONFIG_KEYS = [
  'agent_max_context_tokens',
  'agent_max_context_turns',
  'agent_max_steps',
  'enable_thinking',
  'reasoning_effort',
  'self_evolution_enabled',
  'subagent_enabled',
  'agent_permission_mode',
  'cow_lang',
] as const;

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function fileName(mtime: Date): string {
  return mtime.toLocaleString(getLang() === 'zh' ? 'zh-CN' : 'en', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function BackupScreen({navigation}: Props) {
  const t = useTheme();
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const [files, setFiles] = useState<WorkspaceEntry[]>([]);
  const [sync, setSync] = useState<AssetsSync | null>(null);
  const [busy, setBusy] = useState<'local' | 'cloud' | 'export' | 'refresh' | null>(null);
  const [restoring, setRestoring] = useState<BackupFile | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    const [tree, status] = await Promise.allSettled([getWorkspaceTree(BACKUP_DIR), getAssetsStatus()]);
    if (tree.status === 'fulfilled') {
      setFiles(tree.value.entries.filter(e => !e.is_dir && e.name.endsWith('.json')));
    }
    if (status.status === 'fulfilled') {
      setSync(status.value.sync);
    }
  }, []);

  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  const refresh = async () => {
    setRefreshing(true);
    await load().catch(() => undefined);
    setRefreshing(false);
  };

  /** Collects everything restorable into one JSON document. */
  const collect = async (): Promise<BackupFile> => {
    const [config, models, mcp, menu] = await Promise.all([
      getConfig().catch(() => null),
      getModels().catch(() => null),
      getMcpServers().catch(() => null),
      getMenu().catch(() => null),
    ]);
    const server = activeServer();
    const file: BackupFile = {saved_at: new Date().toISOString(), app: 'Newbeebot', version: server?.name};
    if (config) {
      const kept: Record<string, unknown> = {};
      for (const key of BACKUP_CONFIG_KEYS) {
        const value = config[key as keyof typeof config];
        if (value !== undefined) {
          kept[key] = value;
        }
      }
      file.config = kept;
    }
    if (models) {
      // Masked API keys cannot come back; names, bases and models can.
      file.providers = models.providers
        .filter(p => p.is_custom)
        .map(p => ({
          name: typeof p.label === 'string' ? p.label : p.custom_name ?? p.id,
          api_base: p.api_base,
          model: p.models[0],
        }));
    }
    if (mcp) {
      file.mcp = {servers: mcp.servers};
    }
    if (menu) {
      file.menu = menu.menu;
    }
    return file;
  };

  const writeBackup = async (file: BackupFile): Promise<WorkspaceEntry> => {
    const path = `${BACKUP_DIR}/backup-${stamp()}.json`;
    const res = await createWorkspaceText(path, JSON.stringify(file, null, 2));
    await load().catch(() => undefined);
    return {name: path.slice(path.lastIndexOf('/') + 1), path: res.path, abs_path: res.path, is_dir: false, kind: 'json', size: res.size, mtime: Math.floor(res.mtime / 1000)};
  };

  const backupLocal = async () => {
    setBusy('local');
    try {
      const file = await collect();
      await writeBackup(file);
      showToast(tr('backup_saved'));
    } catch (e) {
      showToast(describeConnectError(e));
    } finally {
      setBusy(null);
    }
  };

  /** Local write first, then push it up through the sync the device already has. */
  const backupCloud = async () => {
    setBusy('cloud');
    try {
      const file = await collect();
      await writeBackup(file);
      const status = sync ?? (await getAssetsStatus().catch(() => null))?.sync ?? null;
      if (status?.enabled && status.mode && status.mode !== 'local') {
        await assetsSync({action: 'now'});
        showToast(tr('backup_cloud_done'));
      } else {
        showToast(tr('backup_cloud_hint'));
      }
    } catch (e) {
      showToast(describeConnectError(e));
    } finally {
      setBusy(null);
    }
  };

  /**
   * Keeps the backup and hands the same JSON to the system share sheet, so the user can send
   * it to themselves (WeChat, mail, a drive). The one way to get a copy off the phone without
   * connecting any cloud sync.
   */
  const exportBackup = async () => {
    setBusy('export');
    try {
      const file = await collect();
      const text = JSON.stringify(file, null, 2);
      await createWorkspaceText(`${BACKUP_DIR}/backup-${stamp()}.json`, text);
      await load().catch(() => undefined);
      await Share.share(
        {title: `newbeebot-backup-${stamp()}.json`, message: text},
        {dialogTitle: tr('backup_export')},
      );
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') {
        return;
      }
      showToast(describeConnectError(e));
    } finally {
      setBusy(null);
    }
  };

  /** Re-applies one backup: MCP servers, menu, custom vendors and the settings subset. */
  const restore = async (file: BackupFile) => {
    setRestoring(null);
    setBusy('refresh');
    const done: string[] = [];
    const failed: string[] = [];
    const step = async (label: string, run: () => Promise<unknown>) => {
      try {
        await run();
        done.push(label);
      } catch {
        failed.push(label);
      }
    };
    try {
      if (file.mcp?.servers?.length) {
        await step(tr('backup_part_mcp'), () => saveMcpServers(file.mcp!.servers));
      }
      if (file.menu !== undefined) {
        await step(tr('backup_part_menu'), () => saveMenu(file.menu ?? null));
      }
      for (const p of file.providers ?? []) {
        if (!p.name) {
          continue;
        }
        await step(p.name, () => setCustomProvider({name: p.name, api_base: p.api_base ?? 'https://api.example.com/v1', model: p.model}));
      }
      if (file.config) {
        const updates: Record<string, unknown> = {};
        for (const key of BACKUP_CONFIG_KEYS) {
          if (file.config[key] !== undefined) {
            updates[key] = file.config[key];
          }
        }
        if (Object.keys(updates).length) {
          await step(tr('backup_part_config'), () => updateConfig(updates as Partial<Parameters<typeof updateConfig>[0]>));
        }
      }
      const zh = getLang() === 'zh';
      const detail = [...done, ...failed].join(' · ');
      showToast(zh ? `已恢复：${detail}` : `Restored: ${detail}`);
      await load().catch(() => undefined);
    } finally {
      setBusy(null);
    }
  };

  const openRestore = async (entry: WorkspaceEntry) => {
    try {
      const content = await readWorkspaceText(entry.path);
      const parsed = JSON.parse(content.content) as BackupFile;
      if (!parsed.app) {
        throw new Error('not a backup');
      }
      setRestoring(parsed);
    } catch (e) {
      showToast(describeConnectError(e));
    }
  };

  const cloudReady = !!sync?.enabled && !!sync.mode && sync.mode !== 'local';

  return (
    <View style={styles.root}>
      <PageHeader title={tr('backup_title')} onBack={navigation.goBack} background={t.grouped} />
      <ScrollView
        contentContainerStyle={[styles.body, {paddingBottom: insets.bottom + 32}]}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={t.t3} colors={[t.green]} />}>
        <CardLabel>{tr('backup_group_actions')}</CardLabel>
        <SettingCard>
          <SettingRow
            icon={faPlus}
            title={tr('backup_local')}
            detail={tr('backup_local_desc')}
            onPress={backupLocal}
          />
          <SettingRow
            icon={faCloudArrowUp}
            title={tr('backup_cloud')}
            detail={cloudReady ? tr('backup_cloud_desc_on') : tr('backup_cloud_desc_off')}
            onPress={backupCloud}
          />
          <SettingRow
            icon={faShareNodes}
            title={tr('backup_export')}
            detail={tr('backup_export_desc')}
            onPress={exportBackup}
            last
          />
        </SettingCard>

        <CardLabel>{tr('backup_group_files')}</CardLabel>
        <SettingCard>
          {files.length === 0 && !busy && (
            <Text style={styles.empty}>{tr('backup_empty')}</Text>
          )}
          {files.map((f, i) => (
            <SettingRow
              key={f.path}
              icon={faClockRotateLeft}
              title={fileName(new Date(f.mtime * 1000))}
              detail={f.name}
              onPress={() => openRestore(f)}
              last={i === files.length - 1}
            />
          ))}
          {busy === 'refresh' && (
            <View style={styles.busyRow}>
              <ActivityIndicator size="small" color={t.t3} />
            </View>
          )}
        </SettingCard>

        <Footnote>{tr('backup_footnote')}</Footnote>
      </ScrollView>

      <ChoiceSheet<string>
        visible={!!restoring}
        title={tr('backup_restore_confirm_title')}
        options={[
          {key: 'restore', label: tr('backup_restore'), desc: restoring ? trf('backup_restore_confirm_note', {at: restoring.saved_at.slice(0, 10)}) : undefined},
          {key: 'cancel', label: tr('common_cancel')},
        ]}
        onSelect={key => {
          if (key === 'restore' && restoring) {
            restore(restoring);
          } else {
            setRestoring(null);
          }
        }}
        onClose={() => setRestoring(null)}
      />
      <ToastHost bottom={insets.bottom + 28} />
    </View>
  );
}

const useStyles = makeStyles(t => ({
  root: {flex: 1, backgroundColor: t.grouped},
  body: {paddingTop: 8},
  empty: {fontSize: 14, lineHeight: 21, color: t.t3, paddingHorizontal: 14, paddingVertical: 16},
  busyRow: {paddingVertical: 12, alignItems: 'center'},
}));