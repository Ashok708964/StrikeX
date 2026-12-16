import React, { useEffect, useMemo, useState } from 'react';
import { Check, PlusCircle, X } from 'lucide-react';
import type { ProductType } from '../../shared/types.ts';

export interface ScalperOrderPresets {
  productType: ProductType;
  slTargetUnit: 'POINTS' | 'PERCENTAGE';
  slEnabled: boolean;
  slValue: string;
  trailingSlEnabled: boolean;
  trailingSlValue: string;
  targetEnabled: boolean;
  targetValue: string;
  defaultLots: number;
}

export const DEFAULT_SCALPER_PRESETS: ScalperOrderPresets = {
  productType: 'MARGIN',
  slTargetUnit: 'PERCENTAGE',
  slEnabled: false,
  slValue: '',
  trailingSlEnabled: false,
  trailingSlValue: '',
  targetEnabled: false,
  targetValue: '',
  defaultLots: 1,
};

type PresetTab = 'PRODUCT' | 'SL_TARGET' | 'DEFAULT_LOTS';

interface OrderPresetsModalProps {
  open: boolean;
  presets: ScalperOrderPresets;
  onClose: () => void;
  onSave: (next: ScalperOrderPresets) => void;
}

export function OrderPresetsModal({
  open,
  presets,
  onClose,
  onSave,
}: OrderPresetsModalProps) {
  const [activeTab, setActiveTab] = useState<PresetTab>('SL_TARGET');
  const [draft, setDraft] = useState<ScalperOrderPresets>(presets);

  useEffect(() => {
    if (open) {
      setDraft(presets);
      setActiveTab('SL_TARGET');
    }
  }, [open, presets]);

  const isDirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(presets),
    [draft, presets],
  );

  const isValid = useMemo(() => {
    if (draft.defaultLots < 1 || !Number.isFinite(draft.defaultLots)) return false;
    if (draft.slEnabled) {
      const slNum = Number(draft.slValue);
      if (!draft.slValue.trim() || !Number.isFinite(slNum) || slNum <= 0) return false;
      if (draft.trailingSlEnabled) {
        const trailNum = Number(draft.trailingSlValue);
        if (!draft.trailingSlValue.trim() || !Number.isFinite(trailNum) || trailNum <= 0) {
          return false;
        }
      }
    }
    if (draft.targetEnabled) {
      const tgtNum = Number(draft.targetValue);
      if (!draft.targetValue.trim() || !Number.isFinite(tgtNum) || tgtNum <= 0) return false;
    }
    return true;
  }, [draft]);

  if (!open) return null;

  const unitLabel = draft.slTargetUnit === 'PERCENTAGE' ? 'percentage' : 'points';
  const canSave = isDirty && isValid;

  const handleSave = () => {
    if (!canSave) return;
    onSave({
      ...draft,
      defaultLots: Math.max(1, Math.round(draft.defaultLots)),
      trailingSlEnabled: draft.slEnabled ? draft.trailingSlEnabled : false,
      trailingSlValue: draft.slEnabled && draft.trailingSlEnabled ? draft.trailingSlValue.trim() : '',
      slValue: draft.slEnabled ? draft.slValue.trim() : '',
      targetValue: draft.targetEnabled ? draft.targetValue.trim() : '',
    });
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 backdrop-blur-[1px] p-4 select-none"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="order-presets-title"
        className="w-full max-w-[460px] rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden text-slate-800 dark:text-slate-100"
      >
        {/* Header */}
        <div className="px-5 pt-4 pb-3 flex items-center justify-between">
          <h2 id="order-presets-title" className="text-[15px] font-semibold text-slate-900 dark:text-white">
            Order Presets
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Order Presets"
            className="p-1 rounded text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 3 Underline Tabs: Product Type | SL/Target | Default Lots */}
        <div className="grid grid-cols-3 border-b border-slate-200 dark:border-slate-800 px-3">
          {(
            [
              ['PRODUCT', 'Product Type'],
              ['SL_TARGET', 'SL/Target'],
              ['DEFAULT_LOTS', 'Default Lots'],
            ] as Array<[PresetTab, string]>
          ).map(([id, label]) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className={`pb-2.5 pt-1 text-[13px] font-medium transition-colors border-b-2 -mb-px cursor-pointer ${
                  active
                    ? 'border-[#2563EB] text-[#2563EB] dark:border-blue-400 dark:text-blue-400 font-semibold'
                    : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>

        {/* Tab Body */}
        <div className="px-5 pt-5 pb-4 space-y-4">
          {activeTab === 'PRODUCT' && (
            <div className="space-y-3">
              <div className="text-[13px] font-medium text-slate-700 dark:text-slate-200">
                Select default product type for Scalper orders
              </div>
              <div className="grid grid-cols-2 gap-3">
                {(
                  [
                    {
                      value: 'INTRADAY' as ProductType,
                      title: 'Intraday (MIS)',
                      desc: 'Auto square-off before market close',
                    },
                    {
                      value: 'MARGIN' as ProductType,
                      title: 'Carryforward (NRML)',
                      desc: 'Hold option positions overnight',
                    },
                  ] as const
                ).map((item) => {
                  const selected = draft.productType === item.value;
                  return (
                    <button
                      key={item.value}
                      type="button"
                      onClick={() => setDraft((prev) => ({ ...prev, productType: item.value }))}
                      className={`p-3 rounded-lg border text-left transition-colors cursor-pointer ${
                        selected
                          ? 'border-[#2563EB] bg-blue-50/60 dark:bg-blue-950/35 dark:border-blue-500'
                          : 'border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`text-[13px] font-semibold ${
                            selected
                              ? 'text-[#2563EB] dark:text-blue-400'
                              : 'text-slate-800 dark:text-slate-200'
                          }`}
                        >
                          {item.title}
                        </span>
                        <span
                          className={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${
                            selected
                              ? 'border-[#2563EB] dark:border-blue-400'
                              : 'border-slate-400 dark:border-slate-600'
                          }`}
                        >
                          {selected && (
                            <span className="w-2 h-2 rounded-full bg-[#2563EB] dark:bg-blue-400" />
                          )}
                        </span>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                        {item.desc}
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {activeTab === 'SL_TARGET' && (
            <div className="space-y-4">
              {/* Unit Toggle Row */}
              <div className="flex items-center justify-between gap-3">
                <span className="text-[13px] text-slate-700 dark:text-slate-200">
                  Set SL / Target in
                </span>
                <div className="flex items-center gap-5">
                  {(
                    [
                      ['POINTS', 'Points'],
                      ['PERCENTAGE', 'Percentage'],
                    ] as const
                  ).map(([unit, label]) => {
                    const selected = draft.slTargetUnit === unit;
                    return (
                      <button
                        key={unit}
                        type="button"
                        onClick={() => setDraft((prev) => ({ ...prev, slTargetUnit: unit }))}
                        className="flex items-center gap-2 text-[13px] cursor-pointer"
                      >
                        <span
                          className={`w-4 h-4 rounded-full border flex items-center justify-center transition-colors ${
                            selected
                              ? 'border-[#2563EB] dark:border-blue-400'
                              : 'border-slate-400 dark:border-slate-500'
                          }`}
                        >
                          {selected && (
                            <span className="w-2 h-2 rounded-full bg-[#2563EB] dark:bg-blue-400" />
                          )}
                        </span>
                        <span
                          className={
                            selected
                              ? 'text-[#2563EB] dark:text-blue-400 font-medium'
                              : 'text-slate-700 dark:text-slate-300'
                          }
                        >
                          {label}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Set Stop-Loss + Add Trailing SL */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      setDraft((prev) => ({
                        ...prev,
                        slEnabled: !prev.slEnabled,
                        trailingSlEnabled: !prev.slEnabled ? prev.trailingSlEnabled : false,
                      }))
                    }
                    className="flex items-center gap-2 text-[13px] font-medium text-[#2563EB] dark:text-blue-400 cursor-pointer"
                  >
                    <span
                      className={`w-4 h-4 rounded-[4px] border flex items-center justify-center transition-colors ${
                        draft.slEnabled
                          ? 'bg-[#2563EB] border-[#2563EB] text-white'
                          : 'border-[#2563EB] dark:border-blue-400 bg-white dark:bg-slate-900'
                      }`}
                    >
                      {draft.slEnabled && <Check className="w-3 h-3 stroke-[3]" />}
                    </span>
                    <span>Set Stop-Loss</span>
                  </button>

                  {draft.slEnabled && (
                    <button
                      type="button"
                      onClick={() =>
                        setDraft((prev) => ({
                          ...prev,
                          trailingSlEnabled: !prev.trailingSlEnabled,
                          trailingSlValue: prev.trailingSlEnabled ? '' : prev.trailingSlValue,
                        }))
                      }
                      className="flex items-center gap-1 text-[12px] font-medium text-[#2563EB] dark:text-blue-400 hover:underline cursor-pointer"
                    >
                      <PlusCircle className="w-3.5 h-3.5" />
                      <span>{draft.trailingSlEnabled ? 'Remove Trailing SL' : 'Add Trailing SL'}</span>
                    </button>
                  )}
                </div>

                <input
                  type="number"
                  min={0}
                  step={draft.slTargetUnit === 'PERCENTAGE' ? 0.5 : 0.05}
                  disabled={!draft.slEnabled}
                  value={draft.slValue}
                  onChange={(e) => setDraft((prev) => ({ ...prev, slValue: e.target.value }))}
                  placeholder={`Enter value in ${unitLabel}`}
                  className={`w-full px-3.5 py-2.5 rounded-md border text-[13px] focus:outline-none transition-colors ${
                    draft.slEnabled
                      ? 'bg-white dark:bg-slate-950 border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white focus:border-[#2563EB]'
                      : 'bg-[#F1F3F6] dark:bg-slate-800/70 border-slate-200 dark:border-slate-800 text-slate-400 dark:text-slate-500 cursor-not-allowed'
                  }`}
                />

                {draft.slEnabled && draft.trailingSlEnabled && (
                  <div className="pt-1 space-y-1.5">
                    <label className="block text-[12px] font-medium text-slate-600 dark:text-slate-300">
                      Trailing SL ({draft.slTargetUnit === 'PERCENTAGE' ? '%' : 'pts'})
                    </label>
                    <input
                      type="number"
                      min={0}
                      step={draft.slTargetUnit === 'PERCENTAGE' ? 0.5 : 0.05}
                      value={draft.trailingSlValue}
                      onChange={(e) =>
                        setDraft((prev) => ({ ...prev, trailingSlValue: e.target.value }))
                      }
                      placeholder={`Enter trailing SL in ${unitLabel}`}
                      className="w-full px-3.5 py-2.5 rounded-md border bg-white dark:bg-slate-950 border-slate-300 dark:border-slate-700 text-[13px] text-slate-900 dark:text-white focus:outline-none focus:border-[#2563EB]"
                    />
                  </div>
                )}
              </div>

              {/* Set Target */}
              <div className="space-y-2">
                <button
                  type="button"
                  onClick={() =>
                    setDraft((prev) => ({
                      ...prev,
                      targetEnabled: !prev.targetEnabled,
                    }))
                  }
                  className="flex items-center gap-2 text-[13px] font-medium text-[#2563EB] dark:text-blue-400 cursor-pointer"
                >
                  <span
                    className={`w-4 h-4 rounded-[4px] border flex items-center justify-center transition-colors ${
                      draft.targetEnabled
                        ? 'bg-[#2563EB] border-[#2563EB] text-white'
                        : 'border-[#2563EB] dark:border-blue-400 bg-white dark:bg-slate-900'
                    }`}
                  >
                    {draft.targetEnabled && <Check className="w-3 h-3 stroke-[3]" />}
                  </span>
                  <span>Set Target</span>
                </button>

                <input
                  type="number"
                  min={0}
                  step={draft.slTargetUnit === 'PERCENTAGE' ? 0.5 : 0.05}
                  disabled={!draft.targetEnabled}
                  value={draft.targetValue}
                  onChange={(e) => setDraft((prev) => ({ ...prev, targetValue: e.target.value }))}
                  placeholder={`Enter value in ${unitLabel}`}
                  className={`w-full px-3.5 py-2.5 rounded-md border text-[13px] focus:outline-none transition-colors ${
                    draft.targetEnabled
                      ? 'bg-white dark:bg-slate-950 border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white focus:border-[#2563EB]'
                      : 'bg-[#F1F3F6] dark:bg-slate-800/70 border-slate-200 dark:border-slate-800 text-slate-400 dark:text-slate-500 cursor-not-allowed'
                  }`}
                />
              </div>
            </div>
          )}

          {activeTab === 'DEFAULT_LOTS' && (
            <div className="space-y-4">
              <div className="space-y-2">
                <label
                  htmlFor="scalper-default-lots"
                  className="block text-[13px] font-medium text-slate-700 dark:text-slate-200"
                >
                  Default Number of Lots
                </label>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      setDraft((prev) => ({
                        ...prev,
                        defaultLots: Math.max(1, prev.defaultLots - 1),
                      }))
                    }
                    className="w-10 h-10 rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-base font-semibold hover:border-[#2563EB] cursor-pointer"
                  >
                    −
                  </button>
                  <input
                    id="scalper-default-lots"
                    type="number"
                    min={1}
                    max={500}
                    step={1}
                    value={draft.defaultLots}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        defaultLots: Math.max(1, Math.round(Number(e.target.value) || 1)),
                      }))
                    }
                    className="flex-1 px-3.5 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-center font-mono text-sm font-semibold focus:outline-none focus:border-[#2563EB]"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setDraft((prev) => ({
                        ...prev,
                        defaultLots: Math.min(500, prev.defaultLots + 1),
                      }))
                    }
                    className="w-10 h-10 rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-base font-semibold hover:border-[#2563EB] cursor-pointer"
                  >
                    +
                  </button>
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  Quick Select Lots
                </div>
                <div className="grid grid-cols-5 gap-2">
                  {[1, 2, 5, 10, 20].map((lots) => {
                    const selected = draft.defaultLots === lots;
                    return (
                      <button
                        key={lots}
                        type="button"
                        onClick={() => setDraft((prev) => ({ ...prev, defaultLots: lots }))}
                        className={`py-1.5 rounded-md border text-xs font-mono font-semibold cursor-pointer transition-colors ${
                          selected
                            ? 'bg-[#2563EB] border-[#2563EB] text-white'
                            : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:border-[#2563EB]'
                        }`}
                      >
                        {lots}L
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* Warm Amber Notice Box */}
          <div className="rounded-md border border-[#F3D9A4] dark:border-amber-700/50 bg-[#FFF8EB] dark:bg-amber-950/35 px-3.5 py-2.5 text-[12px] leading-relaxed text-slate-700 dark:text-amber-100">
            This will apply to all your future orders in Scalper Mode only. You can change these
            settings anytime.
          </div>

          {/* Footer Buttons */}
          <div className="pt-1 flex items-center justify-end gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="px-5 py-2 rounded-md border border-[#2563EB] text-[#2563EB] dark:border-blue-500 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/40 text-xs font-semibold tracking-wide cursor-pointer"
            >
              CANCEL
            </button>
            <button
              type="button"
              disabled={!canSave}
              onClick={handleSave}
              className={`px-6 py-2 rounded-md text-xs font-semibold tracking-wide transition-colors ${
                canSave
                  ? 'bg-[#2563EB] hover:bg-blue-700 text-white cursor-pointer shadow-xs'
                  : 'bg-[#F1F3F6] dark:bg-slate-800 text-slate-400 dark:text-slate-500 cursor-not-allowed'
              }`}
            >
              SAVE
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
