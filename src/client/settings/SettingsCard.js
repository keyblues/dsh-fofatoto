/**
 * Plugins Manager Control Center (`plugins.bundle.config` slot).
 * Multi-profile switcher, API Key show/hide, relay capability controls,
 * structured connection receipt card, inline confirmation (no window.confirm),
 * and collapsible Advanced Policy settings.
 */

import React from 'react';
import { FIELD_PRESETS, PROJECT_URL } from '../../shared/constants.js';
import { asText, requestJson, ROUTE_POLICY, ROUTE_PROFILE, ROUTE_STATE, ROUTE_TEST } from '../api.js';
import { metricStripView } from '../components/CopyButton.js';
import { makeTranslator } from '../i18n.js';

const h = React.createElement;

function accessErrorKey(error) {
  if (error?.status === 401) return 'settings.sessionExpired';
  if (error?.status === 403) return 'settings.accessDenied';
  return null;
}

function isValidBaseUrl(value) {
  const text = asText(value);
  if (text === '') return false;
  try {
    const url = new URL(text);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

function renderStatusChip(t, phase, profile) {
  if (phase === 'error') return h('span', { className: 'fft_chip', 'data-tone': 'error' }, t('status.error'));
  if (phase === 'loading') return h('span', { className: 'fft_chip' }, t('status.loading'));
  if (profile?.configured !== true) return h('span', { className: 'fft_chip' }, t('status.missing'));
  const source = [t(`source.${profile.source ?? 'none'}`), asText(profile.hint)].filter(Boolean).join(' ');
  return h('span', { className: 'fft_chip', 'data-tone': 'ok' }, `${t('status.configured')} · ${source}`);
}

export function SettingsCard(props) {
  const t = React.useMemo(() => makeTranslator(props?.t), [props?.t]);
  const [phase, setPhase] = React.useState('loading');
  const [state, setState] = React.useState(null);
  const [selectedId, setSelectedId] = React.useState('');
  const [creatingNew, setCreatingNew] = React.useState(false);

  // Profile form drafts
  const [nameDraft, setNameDraft] = React.useState('');
  const [keyDraft, setKeyDraft] = React.useState('');
  const [showKey, setShowKey] = React.useState(false);
  const [baseUrlDraft, setBaseUrlDraft] = React.useState('');
  const [accountEndpointDraft, setAccountEndpointDraft] = React.useState('');
  const [hostCapDraft, setHostCapDraft] = React.useState('auto');
  const [statsCapDraft, setStatsCapDraft] = React.useState('auto');

  // Policy drafts + collapsible advanced section
  const [showAdvanced, setShowAdvanced] = React.useState(false);
  const [policyDraft, setPolicyDraft] = React.useState(null);

  // Action state + inline confirmation + test receipt
  const [busy, setBusy] = React.useState('');
  const [confirmKind, setConfirmKind] = React.useState('');
  const [notice, setNotice] = React.useState(null);
  const [testResult, setTestResult] = React.useState(null);

  const mounted = React.useRef(true);
  const pending = React.useRef(false);

  const resetKeyDraft = React.useCallback(() => {
    setKeyDraft('');
    setShowKey(false);
  }, []);

  const syncFormFromState = React.useCallback((nextState, targetId) => {
    // A credential draft must never survive rebinding the form to a saved endpoint.
    resetKeyDraft();
    setConfirmKind('');
    setTestResult(null);
    const profiles = Array.isArray(nextState?.profiles) ? nextState.profiles : [];
    const pick = profiles.find((p) => p.id === targetId)
      ?? profiles.find((p) => p.id === nextState?.activeProfile)
      ?? profiles[0];
    if (pick) {
      setSelectedId(pick.id);
      setCreatingNew(false);
      setNameDraft(pick.name || pick.id);
      setBaseUrlDraft(pick.baseUrl || 'https://fofa.info');
      setAccountEndpointDraft(pick.accountEndpoint || '');
      setHostCapDraft(pick.capabilities?.host || 'auto');
      setStatsCapDraft(pick.capabilities?.stats || 'auto');
    }
    if (nextState?.policy) {
      setPolicyDraft({ ...nextState.policy });
    }
  }, [resetKeyDraft]);

  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    mounted.current = true;
    void requestJson(ROUTE_STATE, undefined, signal).then(
      (payload) => {
        if (signal.aborted) return;
        setState(payload);
        syncFormFromState(payload, payload.activeProfile);
        setPhase('ready');
      },
      (error) => {
        if (!signal.aborted) setPhase(accessErrorKey(error) ?? 'error');
      },
    );
    return () => {
      mounted.current = false;
      controller.abort();
    };
  }, [syncFormFromState]);

  const runAction = React.useCallback(
    async (kind, path, body, onSuccess) => {
      if (!mounted.current || pending.current) return;
      pending.current = true;
      setBusy(kind);
      setNotice(null);
      try {
        const result = await requestJson(path, body);
        if (!mounted.current) return;
        if (Array.isArray(result.profiles)) {
          setState(result);
        }
        const message = onSuccess(result);
        if (message) setNotice({ tone: 'ok', text: message });
      } catch (err) {
        if (!mounted.current) return;
        const accessError = accessErrorKey(err);
        if (accessError) {
          resetKeyDraft();
          setTestResult(null);
          setState(null);
          setPhase(accessError);
          return;
        }
        setNotice({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
      } finally {
        pending.current = false;
        if (mounted.current) setBusy('');
      }
    },
    [resetKeyDraft],
  );

  if (phase === 'settings.sessionExpired' || phase === 'settings.accessDenied') {
    return h('span', { className: 'fft_notice', 'data-tone': 'error', role: 'alert' }, t(phase));
  }

  const profiles = Array.isArray(state?.profiles) ? state.profiles : [];
  const activeProfileObj = profiles.find((p) => p.id === state?.activeProfile) ?? profiles[0] ?? null;
  const viewedProfile = creatingNew ? null : profiles.find((p) => p.id === selectedId) ?? activeProfileObj;

  if (props?.view === 'summary') {
    return h('span', { className: 'fft_summary' }, renderStatusChip(t, phase, activeProfileObj));
  }

  const ready = phase === 'ready';
  const idle = ready && busy === '';
  const baseUrlClean = asText(baseUrlDraft);
  const baseUrlValid = isValidBaseUrl(baseUrlClean);
  const isOfficialUrl = /^https?:\/\/(?:[a-z0-9-]+\.)*fofa\.info(?:[:/]|$)/iu.test(baseUrlClean);
  const keyClean = asText(keyDraft);
  const canSaveProfile = idle && baseUrlValid && (creatingNew ? keyClean !== '' || asText(nameDraft) !== '' : true);
  const canTest = idle && baseUrlValid && (keyClean !== '' || viewedProfile?.configured === true);
  const canClearKey = idle && !creatingNew && viewedProfile?.configured === true && viewedProfile?.source === 'credential';
  const canDeleteProfile = idle && !creatingNew && profiles.length > 1 && viewedProfile !== null;

  function selectProfile(profile) {
    setCreatingNew(false);
    setConfirmKind('');
    setNotice(null);
    setTestResult(null);
    resetKeyDraft();
    setSelectedId(profile.id);
    setNameDraft(profile.name || profile.id);
    setBaseUrlDraft(profile.baseUrl || 'https://fofa.info');
    setAccountEndpointDraft(profile.accountEndpoint || '');
    setHostCapDraft(profile.capabilities?.host || 'auto');
    setStatsCapDraft(profile.capabilities?.stats || 'auto');
  }

  function startNewProfile() {
    setCreatingNew(true);
    setConfirmKind('');
    setNotice(null);
    setTestResult(null);
    resetKeyDraft();
    setNameDraft('');
    setBaseUrlDraft('https://fofa.info');
    setAccountEndpointDraft('');
    setHostCapDraft('auto');
    setStatsCapDraft('auto');
  }

  function handleSaveProfile() {
    if (!canSaveProfile) return;
    setConfirmKind('');
    const body = {
      action: 'save',
      id: creatingNew ? '' : viewedProfile?.id || '',
      name: asText(nameDraft),
      baseUrl: baseUrlClean,
      accountEndpoint: asText(accountEndpointDraft),
      capabilities: { host: hostCapDraft, stats: statsCapDraft },
      activate: creatingNew ? true : undefined,
    };
    if (keyClean !== '') body.apiKey = keyClean;
    void runAction('save', ROUTE_PROFILE, body, (res) => {
      const targetId = creatingNew ? res.activeProfile : viewedProfile?.id || res.activeProfile;
      syncFormFromState(res, targetId);
      return res.reconfigApplied === false ? t('settings.endpointSavedRestart') : t('settings.saved');
    });
  }

  function handleActivate() {
    if (!idle || !viewedProfile || viewedProfile.active) return;
    void runAction('activate', ROUTE_PROFILE, { action: 'activate', id: viewedProfile.id }, (res) => {
      syncFormFromState(res, viewedProfile.id);
      return t('settings.saved');
    });
  }

  function handleTest() {
    if (!canTest) return;
    setConfirmKind('');
    setTestResult(null);
    const body = {
      id: creatingNew ? '' : viewedProfile?.id || '',
      creatingNew,
      baseUrl: baseUrlClean,
      accountEndpoint: asText(accountEndpointDraft),
      capabilities: { host: hostCapDraft, stats: statsCapDraft },
    };
    if (keyClean !== '') body.apiKey = keyClean;
    void runAction('test', ROUTE_TEST, body, (res) => {
      setTestResult(res);
      return t('settings.testOk');
    });
  }

  function handleClearKey() {
    if (!canClearKey) return;
    setConfirmKind('');
    void runAction('clear', ROUTE_PROFILE, { action: 'clearKey', id: viewedProfile.id }, (res) => {
      syncFormFromState(res, viewedProfile.id);
      return t('settings.cleared');
    });
  }

  function handleDeleteProfile() {
    if (!canDeleteProfile) return;
    setConfirmKind('');
    void runAction('delete', ROUTE_PROFILE, { action: 'delete', id: viewedProfile.id }, (res) => {
      syncFormFromState(res, res.activeProfile);
      return t('settings.deleted');
    });
  }

  function numOrFallback(draftVal, fallbackVal) {
    if (draftVal === '' || draftVal === null || draftVal === undefined) return fallbackVal;
    const n = Number(draftVal);
    return Number.isFinite(n) ? n : fallbackVal;
  }

  function handleSavePolicy() {
    if (!idle || !policyDraft) return;
    const basePolicy = state?.policy ?? {};
    const payload = {
      ...policyDraft,
      cacheTtlSeconds: numOrFallback(policyDraft.cacheTtlSeconds, basePolicy.cacheTtlSeconds ?? 120),
      maxCollectRows: numOrFallback(policyDraft.maxCollectRows, basePolicy.maxCollectRows ?? 50000),
      maxCollectSeconds: numOrFallback(policyDraft.maxCollectSeconds, basePolicy.maxCollectSeconds ?? 240),
      rateLimitSeconds: numOrFallback(policyDraft.rateLimitSeconds, basePolicy.rateLimitSeconds ?? 5),
    };
    void runAction('policy', ROUTE_POLICY, payload, (res) => {
      // Policy and connection drafts are independent. Only rebind if the
      // selected profile disappeared while this settings page was open.
      if (!creatingNew && Array.isArray(res.profiles) && !res.profiles.some((p) => p.id === selectedId)) {
        syncFormFromState(res, res.activeProfile);
      } else {
        setShowKey(false);
        if (res.policy) setPolicyDraft({ ...res.policy });
      }
      return res.reconfigApplied === false ? t('settings.endpointSavedRestart') : t('settings.saved');
    });
  }

  const feedback = phase === 'error' ? { tone: 'error', text: t('settings.reloadHint') } : notice;

  return h(
    'div',
    { className: 'fft_card' },
    h(
      'div',
      { className: 'fft_cardHeader' },
      h('span', { className: 'fft_cardTitle' }, t('settings.title')),
      h('span', { className: 'fft_badgePill', 'data-tone': 'accent' }, t('settings.zeroFpoint')),
    ),
    profiles.length > 0
      ? h(
          'div',
          { className: 'fft_profileBar', role: 'tablist' },
          ...profiles.map((p) =>
            h(
              'button',
              {
                key: p.id,
                type: 'button',
                className: 'fft_profileTab',
                'data-selected': !creatingNew && viewedProfile?.id === p.id ? 'true' : undefined,
                'data-active': p.active ? 'true' : undefined,
                disabled: !idle,
                onClick: () => selectProfile(p),
              },
              p.active ? h('span', { className: 'fft_activeDot', 'aria-hidden': 'true' }) : null,
              p.name || p.id,
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fft_profileTab fft_addProfileTab',
              'data-selected': creatingNew ? 'true' : undefined,
              disabled: !idle,
              onClick: startNewProfile,
            },
            t('settings.addProfile'),
          ),
        )
      : null,
    !creatingNew
      ? h(
          'div',
          { className: 'fft_statusRow' },
          renderStatusChip(t, phase, viewedProfile),
          viewedProfile && !viewedProfile.active
            ? h(
                'button',
                { type: 'button', className: 'fft_linkBtn', disabled: !idle, onClick: handleActivate },
                t('settings.setActive'),
              )
            : viewedProfile?.active
              ? h('span', { className: 'fft_activeLabel' }, t('settings.active'))
              : null,
        )
      : null,
    viewedProfile?.overriddenBy
      ? h('p', { className: 'fft_warnText' }, t('settings.overriddenHint'))
      : null,
    h(
      'div',
      { className: 'fft_formGrid' },
      h(
        'label',
        { className: 'fft_field' },
        h('span', { className: 'fft_fieldLabel' }, t('settings.profileName')),
        h('input', {
          className: 'fft_input',
          type: 'text',
          value: nameDraft,
          placeholder: t('settings.newProfile'),
          disabled: !idle,
          onChange: (e) => setNameDraft(e.target.value),
        }),
      ),
      h(
        'div',
        { className: 'fft_field' },
        h('span', { className: 'fft_fieldLabel' }, t('settings.keyLabel')),
        h(
          'div',
          { className: 'fft_inputWrap' },
          h('input', {
            className: 'fft_input fft_inputWithBtn',
            type: showKey ? 'text' : 'password',
            value: keyDraft,
            autoComplete: 'off',
            spellCheck: false,
            placeholder: t('settings.keyPlaceholder'),
            disabled: !idle,
            onChange: (e) => {
              setKeyDraft(e.target.value);
              if (notice?.tone === 'error') setNotice(null);
            },
            onKeyDown: (e) => {
              if (e.key === 'Enter') handleSaveProfile();
            },
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'fft_inlineToggle',
              onClick: () => setShowKey((prev) => !prev),
            },
            showKey ? t('settings.hideKey') : t('settings.showKey'),
          ),
        ),
      ),
      h(
        'div',
        { className: 'fft_field' },
        h(
          'div',
          { className: 'fft_fieldLabelRow' },
          h('span', { className: 'fft_fieldLabel' }, t('settings.baseUrlLabel')),
          h(
            'button',
            {
              type: 'button',
              className: 'fft_presetChip',
              disabled: !idle,
              onClick: () => setBaseUrlDraft('https://fofa.info'),
            },
            t('settings.presetOfficial'),
          ),
        ),
        h('input', {
          className: 'fft_input',
          type: 'text',
          inputMode: 'url',
          value: baseUrlDraft,
          autoComplete: 'off',
          spellCheck: false,
          placeholder: 'https://fofa.info',
          disabled: !idle,
          onChange: (e) => {
            setBaseUrlDraft(e.target.value);
            if (notice?.tone === 'error') setNotice(null);
          },
          onBlur: () => {
            if (baseUrlClean !== '' && !baseUrlValid) {
              setNotice({ tone: 'error', text: t('settings.invalidBaseUrl') });
            }
          },
          onKeyDown: (e) => {
            if (e.key === 'Enter') handleSaveProfile();
          },
        }),
      ),
      !isOfficialUrl
        ? h(
            'div',
            { className: 'fft_relayBox' },
            h('span', { className: 'fft_fieldLabel' }, t('settings.capabilities')),
            h(
              'div',
              { className: 'fft_twoCol' },
              h(
                'label',
                { className: 'fft_field' },
                h('span', { className: 'fft_subLabel' }, t('settings.capHost')),
                h(
                  'select',
                  {
                    className: 'fft_select',
                    value: hostCapDraft,
                    disabled: !idle,
                    onChange: (e) => setHostCapDraft(e.target.value),
                  },
                  h('option', { value: 'auto' }, t('settings.capAuto')),
                  h('option', { value: 'enabled' }, t('settings.capEnabled')),
                  h('option', { value: 'disabled' }, t('settings.capDisabled')),
                ),
              ),
              h(
                'label',
                { className: 'fft_field' },
                h('span', { className: 'fft_subLabel' }, t('settings.capStats')),
                h(
                  'select',
                  {
                    className: 'fft_select',
                    value: statsCapDraft,
                    disabled: !idle,
                    onChange: (e) => setStatsCapDraft(e.target.value),
                  },
                  h('option', { value: 'auto' }, t('settings.capAuto')),
                  h('option', { value: 'enabled' }, t('settings.capEnabled')),
                  h('option', { value: 'disabled' }, t('settings.capDisabled')),
                ),
              ),
            ),
            h(
              'label',
              { className: 'fft_field' },
              h('span', { className: 'fft_subLabel' }, t('settings.accountEndpoint')),
              h('input', {
                className: 'fft_input',
                type: 'text',
                value: accountEndpointDraft,
                spellCheck: false,
                placeholder: '{base_url}/api/v1/info/my?key={key}',
                disabled: !idle,
                onChange: (e) => setAccountEndpointDraft(e.target.value),
              }),
            ),
          )
        : null,
    ),
    h(
      'div',
      { className: 'fft_actions' },
      h(
        'button',
        { type: 'button', className: 'fft_button fft_primary', disabled: !canSaveProfile, onClick: handleSaveProfile },
        busy === 'save' ? t('settings.saving') : t('settings.save'),
      ),
      h(
        'button',
        { type: 'button', className: 'fft_button', disabled: !canTest, onClick: handleTest },
        busy === 'test' ? t('settings.testing') : t('settings.test'),
      ),
      confirmKind === 'clear'
        ? h(
            'div',
            { className: 'fft_confirmGroup' },
            h('button', { type: 'button', className: 'fft_button fft_danger', disabled: !idle, onClick: handleClearKey }, t('settings.confirmAction')),
            h('button', { type: 'button', className: 'fft_button', onClick: () => setConfirmKind('') }, t('settings.cancel')),
          )
        : canClearKey
          ? h('button', { type: 'button', className: 'fft_button fft_danger', onClick: () => setConfirmKind('clear') }, t('settings.clearKey'))
          : null,
      confirmKind === 'delete'
        ? h(
            'div',
            { className: 'fft_confirmGroup' },
            h('button', { type: 'button', className: 'fft_button fft_danger', disabled: !idle, onClick: handleDeleteProfile }, t('settings.confirmAction')),
            h('button', { type: 'button', className: 'fft_button', onClick: () => setConfirmKind('') }, t('settings.cancel')),
          )
        : canDeleteProfile
          ? h('button', { type: 'button', className: 'fft_button fft_danger', onClick: () => setConfirmKind('delete') }, t('settings.deleteProfile'))
          : null,
    ),
    feedback ? h('div', { className: 'fft_notice', 'data-tone': feedback.tone, role: 'status' }, feedback.text) : null,
    testResult
      ? h(
          'div',
          { className: 'fft_receiptCard' },
          h(
            'div',
            { className: 'fft_receiptHead' },
            h(
              'span',
              { className: 'fft_detailsBadge', 'data-tone': testResult.ok ? 'success' : 'error' },
              testResult.ok ? t('tool.validBadge') : t('tool.invalidBadge'),
            ),
            h('span', { className: 'fft_mono fft_receiptLatency' }, `${testResult.latencyMs ?? 0} ms`),
          ),
          metricStripView([
            { label: t('receipt.type'), value: testResult.account?.type === 'relay' ? t('tool.relay') : t('tool.standard') },
            { label: t('receipt.membership'), value: testResult.account?.membershipName || (testResult.account?.vipLevel != null ? `VIP ${testResult.account.vipLevel}` : null) },
            { label: t('receipt.today'), value: testResult.account?.todayRemaining },
            { label: t('receipt.remain'), value: testResult.account?.remainApiQuery === -1 ? '∞' : testResult.account?.remainApiQuery },
            { label: t('receipt.expiration'), value: testResult.account?.expiration },
            {
              label: t('receipt.caps'),
              value: testResult.capabilities ? `host:${testResult.capabilities.host} · stats:${testResult.capabilities.stats}` : null,
              mono: true,
            },
          ]),
        )
      : null,
    policyDraft
      ? h(
          'div',
          { className: 'fft_advancedWrap' },
          h(
            'button',
            {
              type: 'button',
              className: 'fft_advancedToggle',
              onClick: () => setShowAdvanced((v) => !v),
            },
            `${t('settings.advanced')} ${showAdvanced ? '▾' : '▸'}`,
          ),
          showAdvanced
            ? h(
                'div',
                { className: 'fft_advancedBody' },
                h(
                  'div',
                  { className: 'fft_twoCol' },
                  h(
                    'label',
                    { className: 'fft_field' },
                    h('span', { className: 'fft_subLabel' }, t('settings.defaultPreset')),
                    h(
                      'select',
                      {
                        className: 'fft_select',
                        value: policyDraft.defaultPreset,
                        disabled: !idle,
                        onChange: (e) => setPolicyDraft((p) => ({ ...p, defaultPreset: e.target.value })),
                      },
                      ...Object.keys(FIELD_PRESETS).map((preset) => h('option', { key: preset, value: preset }, preset)),
                    ),
                  ),
                  h(
                    'label',
                    { className: 'fft_field' },
                    h('span', { className: 'fft_subLabel' }, t('settings.defaultFields')),
                    h('input', {
                      className: 'fft_input',
                      type: 'text',
                      spellCheck: false,
                      value: policyDraft.defaultFields ?? '',
                      placeholder: 'host,ip,port,protocol,title',
                      disabled: !idle,
                      onChange: (e) => setPolicyDraft((p) => ({ ...p, defaultFields: e.target.value })),
                    }),
                  ),
                ),
                h(
                  'div',
                  { className: 'fft_twoCol' },
                  h(
                    'label',
                    { className: 'fft_field' },
                    h('span', { className: 'fft_subLabel' }, t('settings.maxCollectRows')),
                    h('input', {
                      className: 'fft_input',
                      type: 'number',
                      min: 1,
                      max: 200000,
                      value: policyDraft.maxCollectRows,
                      disabled: !idle,
                      onChange: (e) => setPolicyDraft((p) => ({ ...p, maxCollectRows: e.target.value === '' ? '' : Number(e.target.value) })),
                    }),
                  ),
                  h(
                    'label',
                    { className: 'fft_field' },
                    h('span', { className: 'fft_subLabel' }, t('settings.maxCollectSeconds')),
                    h('input', {
                      className: 'fft_input',
                      type: 'number',
                      min: 5,
                      max: 540,
                      value: policyDraft.maxCollectSeconds,
                      disabled: !idle,
                      onChange: (e) => setPolicyDraft((p) => ({ ...p, maxCollectSeconds: e.target.value === '' ? '' : Number(e.target.value) })),
                    }),
                  ),
                ),
                h(
                  'div',
                  { className: 'fft_twoCol' },
                  h(
                    'label',
                    { className: 'fft_field' },
                    h('span', { className: 'fft_subLabel' }, t('settings.rateLimitSeconds')),
                    h('input', {
                      className: 'fft_input',
                      type: 'number',
                      min: 0,
                      max: 60,
                      value: policyDraft.rateLimitSeconds,
                      disabled: !idle,
                      onChange: (e) => setPolicyDraft((p) => ({ ...p, rateLimitSeconds: e.target.value === '' ? '' : Number(e.target.value) })),
                    }),
                  ),
                  h(
                    'label',
                    { className: 'fft_field' },
                    h('span', { className: 'fft_subLabel' }, t('settings.cacheTtlSeconds')),
                    h('input', {
                      className: 'fft_input',
                      type: 'number',
                      min: 0,
                      max: 3600,
                      value: policyDraft.cacheTtlSeconds,
                      disabled: !idle,
                      onChange: (e) => setPolicyDraft((p) => ({ ...p, cacheTtlSeconds: e.target.value === '' ? '' : Number(e.target.value) })),
                    }),
                  ),
                ),
                h(
                  'label',
                  { className: 'fft_field' },
                  h('span', { className: 'fft_subLabel' }, t('settings.outputDir')),
                  h('input', {
                    className: 'fft_input',
                    type: 'text',
                    value: policyDraft.outputDir,
                    placeholder: 'fofa-output/',
                    disabled: !idle,
                    onChange: (e) => setPolicyDraft((p) => ({ ...p, outputDir: e.target.value })),
                  }),
                ),
                h(
                  'label',
                  { className: 'fft_checkRow' },
                  h('input', {
                    type: 'checkbox',
                    checked: policyDraft.allowFullHistory === true,
                    disabled: !idle,
                    onChange: (e) => setPolicyDraft((p) => ({ ...p, allowFullHistory: e.target.checked })),
                  }),
                  h('span', null, t('settings.allowFullHistory')),
                ),
                h(
                  'label',
                  { className: 'fft_checkRow' },
                  h('input', {
                    type: 'checkbox',
                    checked: policyDraft.allowHighTierFields === true,
                    disabled: !idle,
                    onChange: (e) => setPolicyDraft((p) => ({ ...p, allowHighTierFields: e.target.checked })),
                  }),
                  h('span', null, t('settings.allowHighTierFields')),
                ),
                h(
                  'button',
                  { type: 'button', className: 'fft_button fft_primary', disabled: !idle, onClick: handleSavePolicy },
                  t('settings.savePolicy'),
                ),
              )
            : null,
        )
      : null,
    h('p', { className: 'fft_hint' }, t('settings.hintStorage')),
    h('p', { className: 'fft_hint' }, t('settings.hintGenerate')),
    h(
      'a',
      { className: 'fft_hint fft_link', href: PROJECT_URL, target: '_blank', rel: 'noopener noreferrer' },
      t('settings.project'),
    ),
  );
}
