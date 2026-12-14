'use client';

import { useState, useEffect } from 'react';
import { Save, Loader2, Info, RotateCcw } from 'lucide-react';
import TradeScopePicker from '@/components/ui/TradeScopePicker';
import { DEFAULT_TRADE_SCOPE, FULL_PROJECT_SCOPE, normalizeTrades } from '@/lib/trades';
import {
  AI_ROLES,
  CAPABILITY_LABELS,
  DEMO_ECONOMY_AI_MODELS,
  DEFAULT_AI_MODELS,
  DEFAULT_TAKEOFF_SOURCE,
  GEMINI_DEFAULT_MODEL,
  GEMINI_SUGGESTED,
  modelProvider,
  normalizeAiModels,
  normalizeTakeoffSource,
  roleAllowsGemini,
  roleAllowsNous,
  type AiProvider,
  type AiRole,
  type TakeoffSource,
} from '@/lib/ai-models';
import type { CatalogModel } from '@/lib/ai-catalog';

interface ProviderListing {
  configured: boolean;
  models: CatalogModel[];
  roles: Record<AiRole, string[]>;
  error?: string | null;
}

interface ModelCatalog {
  byId: Record<string, CatalogModel>;
  roles: Record<AiRole, string[]>;
  providers: { openrouter: ProviderListing; nous: ProviderListing; gemini: ProviderListing };
}

function modelLabel(id: string, catalog: ModelCatalog | null): string {
  const model = catalog?.byId[id];
  if (!model) return id;
  return `${model.name} — $${model.inputPer1M}/$${model.outputPer1M} per M`;
}

export default function SettingsTabs() {
  const [defaultMarkup, setDefaultMarkup] = useState(10);
  const [defaultMargin, setDefaultMargin] = useState(8);
  const [defaultTrades, setDefaultTrades] = useState<string[]>(DEFAULT_TRADE_SCOPE);
  const [aiModels, setAiModels] = useState<Record<AiRole, string>>(DEFAULT_AI_MODELS);
  const [takeoffSource, setTakeoffSource] = useState<TakeoffSource>(DEFAULT_TAKEOFF_SOURCE);
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [catalogError, setCatalogError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [warning, setWarning] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    fetch('/api/settings')
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        if (data) {
          setDefaultMarkup(data.default_markup_pct);
          setDefaultMargin(data.default_margin_pct);
          setDefaultTrades(normalizeTrades(data.default_trades, DEFAULT_TRADE_SCOPE));
          setAiModels(normalizeAiModels(data.ai_models));
          setTakeoffSource(normalizeTakeoffSource(data.takeoff_source));
        }
      })
      .catch(() => {});

    fetch('/api/ai/models')
      .then(async res => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not load models');
        const openrouter = (data.providers?.openrouter ?? { configured: true, models: data.models, roles: data.roles }) as ProviderListing;
        const nous = (data.providers?.nous ?? { configured: false, models: [], roles: {} }) as ProviderListing;
        const gemini = (data.providers?.gemini ?? { configured: false, models: [], roles: {} }) as ProviderListing;
        const byId: Record<string, CatalogModel> = {};
        for (const model of openrouter.models ?? data.models ?? []) byId[model.id] = model;
        for (const model of nous.models ?? []) byId[`nous:${model.id}`] = model;
        for (const model of gemini.models ?? []) byId[`gemini:${model.id}`] = model;
        setCatalog({
          byId,
          roles: data.roles,
          providers: { openrouter, nous, gemini },
        });
      })
      .catch((err: unknown) => setCatalogError(err instanceof Error ? err.message : 'Could not load models'));
  }, []);

  async function handleSave() {
    setSaving(true);
    setError('');
    setWarning('');
    try {
      const res = await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          default_markup_pct: defaultMarkup,
          default_margin_pct: defaultMargin,
          default_trades: defaultTrades,
          ai_models: aiModels,
          takeoff_source: takeoffSource,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Save failed');
      if (data.warning) setWarning(data.warning);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  async function applyDemoEconomy() {
    setSaving(true);
    setError('');
    try {
      const res = await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ takeoff_source: 'subscription', ai_models: DEMO_ECONOMY_AI_MODELS }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Preset failed');
      setTakeoffSource('subscription');
      setAiModels(DEMO_ECONOMY_AI_MODELS);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Preset failed');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Markup & Margin Defaults */}
      <div className="card p-6">
        <h2 className="card-title mb-1">Markup & Margin Defaults</h2>
        <p className="text-[12px] mb-5" style={{ color: 'var(--text-muted)' }}>
          These percentages are applied as defaults when creating new estimates. They can be adjusted per estimate.
        </p>

        <div className="grid grid-cols-2 gap-6">
          <div>
            <label className="label-mono block mb-2">Default Markup %</label>
            <div className="flex items-center gap-3">
              <div className="flex items-center rounded border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
                <input
                  type="number"
                  min={0} max={100} step={0.5}
                  value={defaultMarkup}
                  onChange={e => setDefaultMarkup(Number(e.target.value))}
                  className="w-20 text-[15px] font-semibold text-center outline-none px-3 py-2"
                  style={{ background: 'var(--surface)', color: 'var(--text)' }}
                />
                <span className="px-3 py-2 text-[13px]" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}>%</span>
              </div>
              <div className="flex-1">
                <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  Applied to subtotal before margin
                </div>
              </div>
            </div>
          </div>

          <div>
            <label className="label-mono block mb-2">Default Margin %</label>
            <div className="flex items-center gap-3">
              <div className="flex items-center rounded border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
                <input
                  type="number"
                  min={0} max={100} step={0.5}
                  value={defaultMargin}
                  onChange={e => setDefaultMargin(Number(e.target.value))}
                  className="w-20 text-[15px] font-semibold text-center outline-none px-3 py-2"
                  style={{ background: 'var(--surface)', color: 'var(--text)' }}
                />
                <span className="px-3 py-2 text-[13px]" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}>%</span>
              </div>
              <div className="flex-1">
                <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  Applied after markup to final total
                </div>
              </div>
            </div>
          </div>
        </div>

        <div
          className="mt-5 rounded p-3 flex items-start gap-2.5 text-[12px]"
          style={{ background: 'var(--info-soft)', color: 'var(--info)' }}
        >
          <Info size={14} className="shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold mb-0.5">How these work</p>
            <p style={{ color: 'var(--text-2)' }}>
              New estimates start with these percentages. Each estimate can override them.
              Example: $100k subtotal with {defaultMarkup}% markup and {defaultMargin}% margin
              = ${((100000 * (1 + defaultMarkup / 100)) * (1 + defaultMargin / 100) / 1000).toFixed(0)}k total.
            </p>
          </div>
        </div>
      </div>

      {/* Trade / Scope Defaults — overflow-visible so the dropdown is not clipped */}
      <div className="card p-6 overflow-visible">
        <h2 className="card-title mb-1">Default Trades &amp; Scope</h2>
        <p className="text-[12px] mb-4" style={{ color: 'var(--text-muted)' }}>
          Your main trades. Every new estimate starts from this list and only prices these trades —
          add scope on top of it inside any estimate to bid a full project.
        </p>

        <TradeScopePicker
          value={defaultTrades}
          onChange={setDefaultTrades}
          buttonLabel="Add Trade / Scope"
        />

        <div
          className="mt-5 rounded p-3 flex items-start gap-2.5 text-[12px]"
          style={{ background: 'var(--info-soft)', color: 'var(--info)' }}
        >
          <Info size={14} className="shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold mb-0.5">
              {defaultTrades.length} default {defaultTrades.length === 1 ? 'trade' : 'trades'}
            </p>
            <p style={{ color: 'var(--text-2)' }}>
              {defaultTrades.length >= FULL_PROJECT_SCOPE.length
                ? 'Every new estimate defaults to a full-project takeoff across all trades.'
                : 'Work outside these trades is excluded from AI takeoffs rather than priced. Use the “Full project” preset to estimate whole projects by default.'}
            </p>
          </div>
        </div>
      </div>

      {/* AI Models */}
      <div className="card p-6">
        <div className="flex items-start justify-between gap-4 mb-5">
          <div>
            <h2 className="card-title mb-1">AI Cost &amp; Quality</h2>
            <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
              OpenRouter is the default. Google Gemini and Nous Portal can run bid extraction, narration, and proposal drafts. Gemini can also run AI Takeoff for plan sets up to 6 MB and Plan Search when Search grounding is available. Nous cannot read drawings or search the web. When a provider has no credit, use Upload Project.
            </p>
          </div>
          <button type="button" onClick={applyDemoEconomy} disabled={saving} className="btn btn-ghost btn-sm shrink-0">
            Demo Economy
          </button>
        </div>

        <div className="rounded p-3.5 mb-4" style={{ background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
          <label className="text-[13px] font-semibold block mb-1" style={{ color: 'var(--text)' }}>Takeoff source</label>
          <p className="text-[12px] mb-2.5" style={{ color: 'var(--text-muted)' }}>
            Subscription upload costs nothing per run. Upload Project accepts a CSV, spreadsheet, JSON, or pasted takeoff from another system. Automatic runs on the AI Takeoff model below (OpenRouter, or Gemini for sets up to 6 MB).
          </p>
          <select
            value={takeoffSource}
            onChange={e => setTakeoffSource(e.target.value as TakeoffSource)}
            className="w-full rounded px-2 py-2 text-[12px]"
            style={{ background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--text)' }}
          >
            <option value="subscription">Claude Code Subscription + Upload — no API charge</option>
            <option value="api">Automatic — runs on the AI Takeoff model below</option>
          </select>
        </div>

        <div className="space-y-4">
          {AI_ROLES.map(spec => {
            const selected = aiModels[spec.role] ?? spec.defaultModel;
            const provider: AiProvider = modelProvider(selected);
            const model = catalog?.byId[selected];
            const isDefault = selected === spec.defaultModel;
            const providerChoices: { value: AiProvider; label: string }[] = [
              { value: 'openrouter', label: 'OpenRouter' },
            ];
            if (roleAllowsGemini(spec.role)) providerChoices.push({ value: 'gemini', label: 'Google Gemini' });
            if (roleAllowsNous(spec.role)) providerChoices.push({ value: 'nous', label: 'Nous Portal' });
            const eligible = provider === 'nous'
              ? (catalog?.providers.nous.roles[spec.role] ?? []).map(id => `nous:${id}`)
              : provider === 'gemini'
                ? (catalog?.providers.gemini.roles[spec.role] ?? []).map(id => `gemini:${id}`)
                : (catalog?.roles[spec.role] ?? []);
            const suggested = (provider === 'nous'
              ? (catalog?.providers.nous.roles[spec.role] ?? []).slice(0, 1).map(id => `nous:${id}`)
              : provider === 'gemini'
                ? (GEMINI_SUGGESTED as readonly string[]).map(id => `gemini:${id}`)
                : spec.suggested
            ).filter(id => !catalog || eligible.includes(id));
            const others = eligible
              .filter(id => !suggested.includes(id))
              .sort((a, b) => a.localeCompare(b));
            const listed = new Set([...suggested, ...others]);
            return (
              <div
                key={spec.role}
                className="rounded p-3.5"
                style={{ background: 'var(--surface-2)', border: '1px solid var(--border)' }}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-[220px] flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-semibold" style={{ color: 'var(--text)' }}>
                        {spec.label}
                      </span>
                      {isDefault && (
                        <span
                          className="rounded px-1.5 py-0.5 text-[10px] font-mono uppercase"
                          style={{ background: 'var(--surface-3)', color: 'var(--text-muted)' }}
                        >
                          Default
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                      {spec.description}
                      {providerChoices.length > 1
                        ? ''
                        : spec.role === 'plan_finder'
                          ? ' Web search stays on OpenRouter.'
                          : ' Plan files stay on OpenRouter.'}
                    </p>
                  </div>

                  <div className="flex items-center gap-2">
                    {providerChoices.length > 1 && (
                      <select
                        value={provider}
                        onChange={e => {
                          const next = e.target.value as AiProvider;
                          const modelId = next === 'nous'
                            ? `nous:${catalog?.providers.nous.roles[spec.role]?.[0] ?? 'hermes-4-70b'}`
                            : next === 'gemini'
                              ? `gemini:${GEMINI_DEFAULT_MODEL}`
                              : spec.defaultModel;
                          setAiModels(prev => ({ ...prev, [spec.role]: modelId }));
                        }}
                        className="rounded px-2 py-1.5 text-[12px]"
                        style={{ background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--text)' }}
                        aria-label={`Provider for ${spec.label}`}
                      >
                        <option value="openrouter">OpenRouter</option>
                        {roleAllowsGemini(spec.role) && <option value="gemini">Google Gemini</option>}
                        {roleAllowsNous(spec.role) && <option value="nous">Nous Portal</option>}
                      </select>
                    )}
                    <select
                      value={selected}
                      onChange={e => setAiModels(prev => ({ ...prev, [spec.role]: e.target.value }))}
                      className="max-w-[320px] rounded px-2 py-1.5 text-[12px]"
                      style={{ background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--text)' }}
                      aria-label={`Model for ${spec.label}`}
                    >
                      {!listed.has(selected) && (
                        <option value={selected}>{modelLabel(selected, catalog)}</option>
                      )}
                      <optgroup label="Suggested">
                        {suggested.map(id => (
                          <option key={id} value={id}>
                            {modelLabel(id, catalog)}
                            {id === spec.defaultModel ? ' (default)' : ''}
                          </option>
                        ))}
                      </optgroup>
                      {others.length > 0 && (
                        <optgroup label="All compatible models">
                          {others.map(id => (
                            <option key={id} value={id}>
                              {modelLabel(id, catalog)}
                              {id === spec.defaultModel ? ' (default)' : ''}
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </select>
                    <button
                      type="button"
                      onClick={() => setAiModels(prev => ({ ...prev, [spec.role]: spec.defaultModel }))}
                      disabled={isDefault}
                      title="Reset to the default model"
                      className="rounded p-1.5 disabled:opacity-30"
                      style={{ border: '1px solid var(--border)', color: 'var(--text-muted)' }}
                    >
                      <RotateCcw size={13} />
                    </button>
                  </div>
                </div>

                <p className="mt-2 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                  {model
                    ? `${model.name}: $${model.inputPer1M}/M in · $${model.outputPer1M}/M out.`
                    : catalog ? 'Not in the current catalog.' : selected}{' '}
                  {spec.requires.length
                    ? `Needs ${spec.requires.map(cap => CAPABILITY_LABELS[cap]).join(', ')}.`
                    : 'Any model works.'}
                  {provider === 'nous' && catalog && !catalog.providers.nous.configured
                    ? ' NOUS_API_KEY is not set on this deployment — calls fail until it is.'
                    : ''}
                  {provider === 'gemini' && catalog && !catalog.providers.gemini.configured
                    ? ' GEMINI_API_KEY is not set on this deployment — calls fail until it is.'
                    : ''}
                  {provider === 'gemini' && catalog?.providers.gemini.error
                    ? ` Model list unavailable: ${catalog.providers.gemini.error}.`
                    : ''}
                </p>
              </div>
            );
          })}
        </div>

        <div
          className="mt-5 rounded p-3 flex items-start gap-2.5 text-[12px]"
          style={{ background: 'var(--info-soft)', color: 'var(--info)' }}
        >
          <Info size={14} className="shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold mb-0.5">Switching a model has a cost</p>
            <p style={{ color: 'var(--text-2)' }}>
              The takeoff model is the one that shows up in the bid — it reads the plan sheets and
              derives the quantities. The others narrate or extract from work already done in code,
              so a cheaper model there mostly costs polish. Changing the takeoff model also starts a
              fresh prompt cache, so the first estimate after a switch re-reads the whole plan set at
              full price.
              {catalogError && ` (Model list unavailable: ${catalogError}.)`}
            </p>
          </div>
        </div>
      </div>

      {/* Unit Defaults */}
      <div className="card p-6">
        <h2 className="card-title mb-1">Default Units</h2>
        <p className="text-[12px] mb-4" style={{ color: 'var(--text-muted)' }}>
          Common units for estimate line items
        </p>
        <div className="flex flex-wrap gap-2">
          {['SF', 'SY', 'CY', 'LF', 'EA', 'TON', 'GAL', 'HR', 'LS'].map(u => (
            <span
              key={u}
              className="inline-flex items-center rounded px-2.5 py-1 text-[12px] font-mono font-medium"
              style={{ background: 'var(--surface-3)', color: 'var(--text-2)' }}
            >
              {u}
            </span>
          ))}
        </div>
      </div>

      {/* Save button */}
      {warning && (
        <div
          className="rounded px-3 py-2 text-[12px]"
          style={{ background: 'var(--warn-soft)', color: 'var(--warn)' }}
        >
          {warning}
        </div>
      )}
      <div className="flex items-center gap-3 justify-end">
        {error && <span className="text-[12px]" style={{ color: 'var(--bad)' }}>{error}</span>}
        {saved && <span className="text-[12px] font-semibold" style={{ color: 'var(--ok)' }}>Settings saved</span>}
        <button
          onClick={handleSave}
          disabled={saving}
          className="btn btn-primary flex items-center gap-1.5"
        >
          {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
          {saving ? 'Saving…' : 'Save Settings'}
        </button>
      </div>
    </div>
  );
}
