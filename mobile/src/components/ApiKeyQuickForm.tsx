import {faCheckCircle, faEye, faEyeSlash, faKey} from '@fortawesome/free-solid-svg-icons';
import React, {useCallback, useEffect, useState} from 'react';
import {ActivityIndicator, Pressable, ScrollView, Text, TextInput, View} from 'react-native';
import {getModels, setChatModel, setCustomProvider, setProviderCredential} from '../api/cowApi';
import {INFERWAY_SIGNUP_URL} from '../config/links';
import {tr, trf} from '../i18n';
import {openWebPage} from '../navigation/openWeb';
import type {ModelsState} from '../protocol/resources';
import {describeConnectError} from '../store/serverStore';
import {radius} from '../theme/palette';
import {makeStyles, useTheme} from '../theme/theme';
import {Icon} from './Icon';
import {labelText, modelsOf} from './ModelPicker';
import {compactMask} from './ProviderSheet';
import {ActionButton, MONO} from './settings';
import {Sheet} from './Sheet';

/** The model a fresh install chats with before a key of one's own is pasted in. */
const DEFAULT_MODEL = 'DeepSeek V4.1 Flash';

/**
 * Paste your own API key and start chatting, as the desktop client does: the
 * credential field under Settings › Models was the first thing a new user
 * could not find. Sits on the chat home while chat has no usable model, and
 * in the menu's 「填入 API Key」 sheet at any time.
 */
export function ApiKeyQuickForm({
  onSaved,
  onOpenModels,
  onOpenGuide,
}: {
  /** Called once the key was stored and chat runs on it. */
  onSaved?: () => void;
  /** Opens the model page, for another model or more keys. */
  onOpenModels?: () => void;
  /** Opens the first-run guide: the way out when the server names no chat vendor. */
  onOpenGuide?: () => void;
}) {
  const t = useTheme();
  const styles = useStyles();
  const [state, setState] = useState<ModelsState | null>(null);
  const [ready, setReady] = useState(false);
  const [key, setKey] = useState('');
  const [visible, setVisible] = useState(false);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setState(await getModels());
    } catch {
      // Keep what we had; the form still lets the user try, and a save reports its own failure.
    } finally {
      setReady(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const chat = state?.capabilities?.chat;
  const providerId = chat?.current_provider || '';
  const provider = state?.providers.find(p => p.id === providerId);
  const providerName = labelText(provider?.label, providerId);
  const configured = !!provider?.configured;
  const masked = provider?.api_key_masked || '';
  // A user-defined OpenAI-compatible vendor is not in PROVIDER_MODELS, so
  // set_provider answers 「unknown provider: custom:…」. It is edited through
  // set_custom_provider instead — the same call the settings sheet makes.
  const customId = provider?.custom_id || (providerId.startsWith('custom:') ? providerId.slice(7) : '');

  const save = async () => {
    const value = key.trim();
    if (!value || saving || !providerId) {
      return;
    }
    setSaving(true);
    setError('');
    setDone(false);
    try {
      if (customId) {
        // Only the key changes: name, base and the model list stay as they are
        // (an omitted field is kept by the server).
        await setCustomProvider({
          id: customId,
          name: provider?.custom_name || providerName || 'custom',
          api_base: provider?.api_base || '',
          api_key: value,
        });
      } else {
        await setProviderCredential(providerId, value);
      }
      // A fresh install may have no chat model picked yet: point it at this
      // vendor so the key just pasted is the one in use.
      if (!chat?.current_model || chat.current_provider !== providerId) {
        const first =
          (customId ? provider?.model || '' : '') || (provider ? modelsOf(provider)[0]?.name : '') || '';
        if (first) {
          await setChatModel(providerId, first);
        }
      }
      await load();
      setKey('');
      setDone(true);
      onSaved?.();
    } catch (e) {
      setError(describeConnectError(e) || tr('connect_apikey_error'));
    } finally {
      setSaving(false);
    }
  };

  if (!ready) {
    return <ActivityIndicator color={t.t3} style={styles.loading} />;
  }

  const head = (
    <View style={styles.head}>
      <Icon icon={faKey} size={14} color={t.warn} />
      <Text style={styles.title}>{tr('connect_apikey_title')}</Text>
      {configured && <Text style={styles.badge}>{tr('settings_configured')}</Text>}
    </View>
  );

  // No chat vendor named at all: only the guide can set one up.
  if (!providerId) {
    return (
      <View>
        {head}
        <Text style={styles.desc}>{tr('connect_setup_model_desc')}</Text>
        {!!onOpenGuide && (
          <ActionButton label={tr('connect_setup_action')} tone="primary" onPress={onOpenGuide} style={styles.button} />
        )}
      </View>
    );
  }

  return (
    <View>
      {head}
      <Text style={styles.desc}>
        {trf('connect_apikey_desc_before', {model: DEFAULT_MODEL, provider: providerName})}
        <Text style={styles.link} onPress={() => openWebPage(INFERWAY_SIGNUP_URL)}>
          inferway.ai
        </Text>
        {tr('connect_apikey_desc_after')}
      </Text>

      <View style={styles.inputRow}>
        <TextInput
          value={key}
          onChangeText={v => {
            setKey(v.trim());
            setDone(false);
          }}
          placeholder={
            configured && masked
              ? trf('connect_apikey_placeholder_current', {masked: compactMask(masked)})
              : tr('connect_apikey_placeholder')
          }
          placeholderTextColor={t.t4}
          selectionColor={t.accent}
          cursorColor={t.accent}
          secureTextEntry={!visible}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          returnKeyType="done"
          onSubmitEditing={() => void save()}
          accessibilityLabel={tr('connect_guide_apikey')}
          style={styles.input}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={visible ? tr('settings_hide') : tr('settings_show')}
          hitSlop={10}
          onPress={() => setVisible(v => !v)}
          style={styles.eye}>
          <Icon icon={visible ? faEyeSlash : faEye} size={14} color={t.t3} />
        </Pressable>
      </View>

      <ActionButton
        label={tr('connect_apikey_save')}
        tone="primary"
        icon={faKey}
        loading={saving}
        disabled={!key.trim()}
        onPress={() => void save()}
        style={styles.button}
      />

      {done && (
        <View style={styles.doneRow}>
          <Icon icon={faCheckCircle} size={12} color={t.green} />
          <Text style={styles.done}>{tr('connect_apikey_done')}</Text>
        </View>
      )}
      {!!error && <Text style={styles.error}>{error}</Text>}

      {!!onOpenModels && (
        <Pressable
          accessibilityRole="button"
          hitSlop={6}
          onPress={onOpenModels}
          style={({pressed}) => [styles.more, pressed && styles.pressed]}>
          <Text style={styles.moreMuted}>
            {tr('connect_apikey_more')} <Text style={styles.link}>{tr('connect_apikey_models')}</Text>
          </Text>
        </Pressable>
      )}
    </View>
  );
}

/** The same form in a bottom sheet, for the menu's 「填入 API Key」 entry. */
export function ApiKeySheet({
  visible,
  onClose,
  onSaved,
}: {
  visible: boolean;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const styles = useStyles();
  return (
    <Sheet visible={visible} onClose={onClose} title={tr('settings_service_apikey')}>
      <ScrollView style={styles.sheetScroll} keyboardShouldPersistTaps="handled">
        <View style={styles.sheetBody}>
          <ApiKeyQuickForm
            onSaved={() => {
              onSaved?.();
              onClose();
            }}
          />
          <Text style={styles.sheetNote}>{tr('settings_key_local_hint')}</Text>
        </View>
      </ScrollView>
    </Sheet>
  );
}

const useStyles = makeStyles(t => ({
  loading: {paddingVertical: 24},
  head: {flexDirection: 'row', alignItems: 'center', gap: 8},
  title: {flex: 1, fontSize: 15, lineHeight: 21, fontWeight: '600', color: t.t1},
  badge: {
    flexShrink: 0,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
    overflow: 'hidden',
    fontSize: 10,
    fontWeight: '600',
    color: t.accent,
    backgroundColor: t.accentSoft,
  },
  desc: {marginTop: 8, fontSize: 12, lineHeight: 19, color: t.t2},
  link: {fontWeight: '500', color: t.accent},
  inputRow: {marginTop: 12, justifyContent: 'center'},
  input: {
    minHeight: 46,
    paddingLeft: 14,
    paddingRight: 40,
    paddingVertical: 12,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: t.line1,
    backgroundColor: t.bg2,
    fontFamily: MONO,
    fontSize: 13,
    color: t.t1,
  },
  eye: {position: 'absolute', right: 6, padding: 8},
  button: {marginTop: 10},
  doneRow: {flexDirection: 'row', alignItems: 'flex-start', gap: 6, marginTop: 10},
  done: {flex: 1, fontSize: 12, lineHeight: 18, color: t.green},
  error: {marginTop: 10, fontSize: 12, lineHeight: 18, color: t.danger},
  more: {marginTop: 10, paddingVertical: 2},
  moreMuted: {fontSize: 11, lineHeight: 16, color: t.t3},
  pressed: {opacity: 0.6},
  sheetScroll: {flexGrow: 0, flexShrink: 1},
  sheetBody: {paddingHorizontal: 12, paddingBottom: 10},
  sheetNote: {
    marginTop: 12,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: t.line1,
    fontSize: 11,
    lineHeight: 17,
    color: t.t4,
  },
}));
