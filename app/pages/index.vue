<script setup lang="ts">
import type { Settings } from "../../server/utils/indicators";
import type { PreparedScan, SymbolOutcome } from "../utils/scan-types";
import { runSequentialBatches, scanStatus } from "../utils/batch-runner";
import { DEFAULT_SETTINGS, restoreStoredSettings, serializeStoredSettings } from "../utils/strategy-settings";
import {
  formatSymbolIssues,
  inspectManifestSymbols,
} from "#shared/symbol-validation";
// TEST PUSH
type Result = {
  symbol: string;
  baseCoin: string;
  price: number;
  turnover: number;
  qualified: boolean;
  reasons: string[];
  ema100: number | null;
  ema200: number | null;
  haOpen: number | null;
  haClose: number | null;
  haIncreasePercent: number | null;
  previousHaOpen: number | null;
  previousHaClose: number | null;
  previousHaColor: "red" | "doji" | "green" | null;
  volume: number | null;
  volumeSma: number | null;
  rsi14: number | null;
  rsiSma14: number | null;
  candleAt: string | null;
  error: string | null;
};
type ScanState = {
  prepared: PreparedScan;
  status: "PREPARING" | "RUNNING" | "INCOMPLETE" | "COMPLETE";
  outcomes: Record<string, SymbolOutcome>;
  currentBatch: number;
  plannedBatches: number;
  currentSymbols: string[];
  error: string;
};
type CompletedScan = {
  prepared: PreparedScan;
  outcomes: SymbolOutcome[];
  completedAt: string;
};
const defaults: Settings = DEFAULT_SETTINGS;
const settings = reactive({ ...defaults });
const active = ref<ScanState | null>(null),
  previousCompleted = ref<CompletedScan | null>(null),
  busy = ref(false),
  error = ref(""),
  filter = ref<"all" | "qualified" | "rejected">("all");
const storageKey = "bybit-scanner-settings-v2";
const legacyStorageKey = "bybit-scanner-settings-v1";
const saveDefaultsAvailable = import.meta.dev;
const savingDefaults = ref(false);
const defaultsSaveMessage = ref("");
const suppressSettingsPersistence = ref(false);
onMounted(() => {
  try {
    const persisted = localStorage.getItem(storageKey) ?? localStorage.getItem(legacyStorageKey);
    Object.assign(settings, restoreStoredSettings(JSON.parse(persisted || "{}")));
  } catch {
    Object.assign(settings, defaults);
  }
});
watch(
  settings,
  (value) => {
    if (import.meta.client && !suppressSettingsPersistence.value)
      localStorage.setItem(storageKey, JSON.stringify(serializeStoredSettings(value)));
  },
  { deep: true },
);
const visibleOutcomes = computed(() =>
  active.value
    ? Object.values(active.value.outcomes)
    : (previousCompleted.value?.outcomes ?? []),
);
const results = computed(() =>
  visibleOutcomes.value.flatMap((outcome) => {
    const candidate = (
      active.value?.prepared ?? previousCompleted.value?.prepared
    )?.manifest.find((item) => item.symbol === outcome.symbol);
    if (outcome.status === "EVALUATED")
      return [{ ...outcome.result, candleAt: null, error: null } as Result];
    return [
      {
        symbol: outcome.symbol,
        baseCoin: candidate?.baseCoin ?? outcome.symbol.replace(/USDT$/, ""),
        price: candidate?.price ?? 0,
        turnover: candidate?.turnover ?? 0,
        qualified: false,
        reasons: [
          outcome.status === "INSUFFICIENT_HISTORY"
            ? "insufficient_history"
            : outcome.reason,
        ],
        ema100: null,
        ema200: null,
        haOpen: null,
        haClose: null,
        haIncreasePercent: null,
        previousHaOpen: null,
        previousHaClose: null,
        previousHaColor: null,
        volume: null,
        volumeSma: null,
        rsi14: null,
        rsiSma14: null,
        candleAt: null,
        error:
          outcome.status === "INSUFFICIENT_HISTORY"
            ? "Insufficient closed candle history"
            : outcome.reason,
      } as Result,
    ];
  }),
);
const filtered = computed(() =>
  results.value.filter(
    (row) =>
      filter.value === "all" ||
      (filter.value === "qualified" ? row.qualified : !row.qualified),
  ),
);
const currentCounts = computed(() => {
  const outcomes = active.value ? Object.values(active.value.outcomes) : [];
  const evaluated = outcomes.filter(
    (item) => item.status === "EVALUATED",
  ).length;
  const insufficient = outcomes.filter(
    (item) => item.status === "INSUFFICIENT_HISTORY",
  ).length;
  const failed = outcomes.filter((item) => item.status === "FAILED").length;
  return {
    evaluated,
    insufficient,
    failed,
    completed: evaluated + insufficient,
    qualified: outcomes.filter(
      (item) => item.status === "EVALUATED" && item.result.qualified,
    ).length,
  };
});
const marketTime = computed(() =>
  active.value
    ? new Date(active.value.prepared.asOfMs).toLocaleString()
    : previousCompleted.value
      ? new Date(previousCompleted.value.completedAt).toLocaleString()
      : "No scan yet",
);
function resetSettings() {
  Object.assign(settings, defaults);
}
async function saveAsDefaultStrategy() {
  if (!saveDefaultsAvailable || savingDefaults.value) return;
  const confirmed = window.confirm(
    "Save these settings as the shared strategy defaults? After you commit and push the change to main and it deploys successfully, the automated scanner will use these defaults. Existing scans keep their starting settings.",
  );
  if (!confirmed) return;
  savingDefaults.value = true;
  defaultsSaveMessage.value = "";
  try {
    const saved = await $fetch<{ settings: Settings; version: number; changed: boolean }>(
      "/api/dev/strategy-defaults",
      { method: "POST", body: { ...settings } },
    );
    suppressSettingsPersistence.value = true;
    Object.assign(settings, saved.settings);
    localStorage.removeItem(storageKey);
    localStorage.removeItem(legacyStorageKey);
    defaultsSaveMessage.value = saved.changed
      ? `Shared defaults saved (version ${saved.version}). Reloading with the new defaults…`
      : "These values already match the shared defaults. Reloading…";
    window.setTimeout(() => window.location.reload(), 500);
  } catch (saveError) {
    defaultsSaveMessage.value = saveError instanceof Error
      ? `Could not save defaults: ${saveError.message}`
      : "Could not save shared defaults.";
  } finally {
    savingDefaults.value = false;
  }
}
function validatePrepared(scan: PreparedScan, settingsSnapshot: Settings) {
  if (
    !scan ||
    typeof scan !== "object" ||
    typeof scan.scanId !== "string" ||
    typeof scan.manifestHash !== "string" ||
    !Number.isSafeInteger(scan.asOfMs) ||
    !Array.isArray(scan.manifest)
  )
    throw new Error("Preparation response was incomplete or invalid.");
  if (scan.expectedSymbolCount !== scan.manifest.length)
    throw new Error(
      `Preparation manifest count mismatch: expected ${scan.expectedSymbolCount}, received ${scan.manifest.length}.`,
    );
  if (
    JSON.stringify(scan.settingsSnapshot) !== JSON.stringify(settingsSnapshot)
  )
    throw new Error(
      "Prepared settings did not match the settings submitted for this scan.",
    );
  const symbols = scan.manifest.map((item) => item?.symbol);
  const issues = inspectManifestSymbols(symbols);
  if (issues.length)
    throw new Error(
      formatSymbolIssues(
        "Prepared manifest contains invalid or duplicate symbols",
        issues,
      ),
    );
}
function mergeOutcomes(items: SymbolOutcome[]) {
  if (!active.value) return;
  const next = { ...active.value.outcomes };
  for (const outcome of items) next[outcome.symbol] = outcome;
  active.value.outcomes = next;
}
async function processSymbols(symbols: string[], automaticRetries = 1) {
  if (!active.value) return;
  let requestNumber = active.value.currentBatch;
  const scan = active.value.prepared;
  const outcomes = await runSequentialBatches(
    scan,
    symbols,
    async (prepared, batchSymbols) => {
      requestNumber++;
      if (active.value) {
        active.value.currentBatch = requestNumber;
        active.value.currentSymbols = [...batchSymbols];
      }
      return $fetch("/api/scan/batch", {
        method: "POST",
        body: { scan: prepared, symbols: batchSymbols },
        timeout: 270000,
      });
    },
    (progress) => mergeOutcomes(progress.outcomes),
    automaticRetries,
  );
  mergeOutcomes(outcomes);
}
function settleStatus(): "INCOMPLETE" | "COMPLETE" | null {
  if (!active.value) return null;
  const symbols = active.value.prepared.manifest.map((item) => item.symbol);
  const status = scanStatus(symbols, Object.values(active.value.outcomes));
  active.value.status = status;
  if (status === "COMPLETE")
    previousCompleted.value = {
      prepared: active.value.prepared,
      outcomes: Object.values(active.value.outcomes),
      completedAt: new Date().toISOString(),
    };
  return status;
}
async function runScan() {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  active.value = null;
  const snapshot = { ...settings };
  try {
    const prepared = await $fetch<PreparedScan>("/api/scan/prepare", {
      method: "POST",
      body: snapshot,
      timeout: 60000,
    });
    validatePrepared(prepared, snapshot);
    active.value = {
      prepared,
      status: "RUNNING",
      outcomes: {},
      currentBatch: 0,
      plannedBatches: Math.ceil(prepared.expectedSymbolCount / 8),
      currentSymbols: [],
      error: "",
    };
    await processSymbols(prepared.manifest.map((item) => item.symbol));
    const finalStatus = settleStatus();
    if (finalStatus === "INCOMPLETE")
      error.value =
        "Some symbols remain unresolved. Retry unresolved symbols to complete market coverage.";
  } catch (cause) {
    error.value =
      cause instanceof Error ? cause.message : "Scan failed. Please try again.";
    if (active.value) {
      active.value.error = error.value;
      active.value.status = "INCOMPLETE";
      for (const item of active.value.prepared.manifest)
        if (!active.value.outcomes[item.symbol])
          active.value.outcomes[item.symbol] = {
            symbol: item.symbol,
            status: "FAILED",
            retryable: true,
            reason: "No valid outcome was received.",
          };
    }
  } finally {
    busy.value = false;
  }
}
async function retryUnresolved() {
  if (busy.value || !active.value) return;
  const unresolved = active.value.prepared.manifest
    .map((item) => item.symbol)
    .filter((symbol) => active.value!.outcomes[symbol]?.status === "FAILED");
  if (!unresolved.length) return;
  busy.value = true;
  error.value = "";
  active.value.status = "RUNNING";
  try {
    await processSymbols(unresolved);
    const finalStatus = settleStatus();
    if (finalStatus === "INCOMPLETE")
      error.value =
        "Some symbols are still unresolved. You can retry them again.";
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "Retry failed.";
    active.value.status = "INCOMPLETE";
  } finally {
    busy.value = false;
  }
}
const money = (value: number | null | undefined) =>
  value == null
    ? "—"
    : new Intl.NumberFormat("en-US", {
        maximumFractionDigits: value < 1 ? 8 : 2,
      }).format(value);
const shortReason = (reason: string) =>
  (
    ({
      ema_100_not_above_ema_200: "EMA 100 below EMA 200",
      latest_heikin_ashi_not_green: "Heikin Ashi candle red",
      previous_heikin_ashi_not_red_or_doji: "Previous HA candle green",
      volume_not_above_sma: "Volume below SMA 20",
      heikin_ashi_increase_below_minimum: "HA increase below minimum",
      rsi_above_maximum: "RSI above maximum",
      rsi_not_above_sma: "RSI below its SMA",
      insufficient_rsi_history: "Insufficient RSI history",
      insufficient_rsi_sma_history: "Insufficient RSI SMA history",
    }) as Record<string, string>
  )[reason] ?? reason.replaceAll("_", " ");
const displayEmaFilter = computed(
  () =>
    (
      active.value?.prepared.settingsSnapshot ??
      previousCompleted.value?.prepared.settingsSnapshot
    )?.emaFilterEnabled ?? settings.emaFilterEnabled,
);
const activeSettings = computed(
  () =>
    active.value?.prepared.settingsSnapshot ??
    previousCompleted.value?.prepared.settingsSnapshot ??
    settings,
);
</script>

<template>
  <main class="min-h-screen bg-[#080b11] text-[#e6e9ef]">
    <header class="border-b border-white/[.07] bg-[#0a0d14]">
      <div
        class="mx-auto flex max-w-[1440px] items-center justify-between px-5 py-5 md:px-9"
      >
        <div class="flex items-center gap-3">
          <div
            class="grid h-10 w-10 place-items-center rounded-xl border border-emerald-400/20 bg-emerald-400/[.08] text-emerald-300"
          >
            ⌁
          </div>
          <div>
            <div class="text-[15px] font-semibold tracking-tight">
              MARKET<span class="text-emerald-300">/</span>SCAN
            </div>
            <div
              class="mt-0.5 text-[10px] uppercase tracking-[.22em] text-slate-500"
            >
              Bybit derivatives terminal
            </div>
          </div>
        </div>
        <div
          class="hidden items-center gap-2 rounded-full border border-white/[.08] px-3 py-1.5 text-[11px] text-slate-400 sm:flex"
        >
          <span class="h-1.5 w-1.5 rounded-full bg-emerald-400"></span> Public
          market data · Mainnet
        </div>
      </div>
    </header>
    <div
      class="mx-auto grid max-w-[1440px] gap-6 px-5 py-8 md:px-9 lg:grid-cols-[300px_minmax(0,1fr)]"
    >
      <aside
        class="h-fit rounded-2xl border border-white/[.08] bg-[#0d1119] p-5"
      >
        <div class="mb-5 flex items-center justify-between">
          <div>
            <p
              class="text-[10px] font-semibold uppercase tracking-[.2em] text-emerald-300"
            >
              Configuration
            </p>
            <h2 class="mt-1 text-lg font-semibold">Strategy settings</h2>
          </div>
          <span
            class="rounded-md border border-white/[.08] px-2 py-1 text-[9px] uppercase tracking-wider text-slate-500"
            >Local</span
          >
        </div>
        <div class="space-y-5">
          <label class="block"
            ><span class="mb-2 flex justify-between text-xs text-slate-300"
              >Minimum 24H turnover
              <span class="text-slate-600">USDT</span></span
            ><input
              v-model.number="settings.minimumTurnover"
              type="number"
              min="0"
              step="50000"
              class="setting-input"
            /><span class="mt-1.5 block text-[10px] text-slate-600"
              >Filter out low-liquidity markets</span
            ></label
          >
          <label class="block"
            ><span class="mb-2 flex justify-between text-xs text-slate-300"
              >Maximum coin price <span class="text-slate-600">USDT</span></span
            ><input
              v-model.number="settings.maximumCoinPrice"
              type="number"
              min="0.00000001"
              step="0.1"
              class="setting-input"
            /><span class="mt-1.5 block text-[10px] text-slate-600"
              >Maximum ticker last price</span
            ></label
          >
          <div
            class="flex items-center justify-between border-t border-white/[.06] pt-4"
          >
            <div>
              <div class="text-xs text-slate-300">EMA 100 / EMA 200 filter</div>
              <div class="mt-1 text-[10px] text-slate-600">
                4H · EMA 100 above EMA 200
              </div>
            </div>
            <button
              type="button"
              role="switch"
              :aria-checked="settings.emaFilterEnabled"
              @click="settings.emaFilterEnabled = !settings.emaFilterEnabled"
              class="relative h-6 w-11 rounded-full transition"
              :class="
                settings.emaFilterEnabled ? 'bg-emerald-500' : 'bg-slate-700'
              "
            >
              <span
                class="absolute top-1 h-4 w-4 rounded-full bg-white transition"
                :class="settings.emaFilterEnabled ? 'left-6' : 'left-1'"
              ></span>
            </button>
          </div>
          <label class="block border-t border-white/[.06] pt-4"
            ><span class="mb-2 flex justify-between text-xs text-slate-300"
              >Minimum Heikin Ashi Increase (%)
              <span class="text-slate-600">4H</span></span
            ><input
              v-model.number="settings.minimumHeikinAshiIncrease"
              type="number"
              min="0"
              max="1000000"
              step="0.01"
              class="setting-input"
            /><span class="mt-1.5 block text-[10px] text-slate-600"
              >Latest closed green Heikin Ashi candle</span
            ></label
          >
          <div
            class="flex items-center justify-between border-t border-white/[.06] pt-4"
          >
            <div>
              <div class="text-xs text-slate-300">Require Previous Heikin Ashi Candle to be Red or Doji</div>
              <div class="mt-1 text-[10px] text-slate-600">Previous closed 4H candle confirms the latest green candle</div>
            </div>
            <button
              type="button"
              role="switch"
              :aria-checked="settings.requirePreviousHeikinAshiRedOrDoji"
              @click="settings.requirePreviousHeikinAshiRedOrDoji = !settings.requirePreviousHeikinAshiRedOrDoji"
              class="relative h-6 w-11 rounded-full transition"
              :class="settings.requirePreviousHeikinAshiRedOrDoji ? 'bg-emerald-500' : 'bg-slate-700'"
            >
              <span
                class="absolute top-1 h-4 w-4 rounded-full bg-white transition"
                :class="settings.requirePreviousHeikinAshiRedOrDoji ? 'left-6' : 'left-1'"
              ></span>
            </button>
          </div>
          <label class="block border-t border-white/[.06] pt-4"
            ><span class="mb-2 flex justify-between text-xs text-slate-300"
              >RSI (14) Maximum · 4H
              <span class="text-slate-600">0 – 100</span></span
            ><input
              v-model.number="settings.rsiMaximum"
              type="number"
              min="0"
              max="100"
              step="1"
              class="setting-input"
            /><span class="mt-1.5 block text-[10px] text-slate-600"
              >Requires RSI above RSI SMA 14</span
            ></label
          >
          <button
           style="display: none;"
            type="button"
            @click="resetSettings"
            class="w-full rounded-lg border border-white/[.09] py-2.5 text-xs text-slate-400 transition hover:border-white/20 hover:text-white"
          >
            Reset to defaults
          </button>
          <template v-if="saveDefaultsAvailable">
            <button
              type="button"
              :disabled="savingDefaults"
              @click="saveAsDefaultStrategy"
              class="w-full rounded-lg border border-emerald-500/30 py-2.5 text-xs text-emerald-200 transition hover:border-emerald-400/60 hover:text-white disabled:cursor-wait disabled:opacity-60"
            >
              {{ savingDefaults ? "Saving shared defaults…" : "Save as Default Strategy" }}
            </button>
            <p v-if="defaultsSaveMessage" role="status" class="text-[10px] leading-relaxed text-slate-400">
              {{ defaultsSaveMessage }}
            </p>
          </template>
        </div>
        <div
          class="mt-5 rounded-lg bg-black/20 px-3 py-2.5 text-[10px] leading-relaxed text-slate-600"
        >
          Settings save in this browser and apply to the next scan. An active
          scan keeps its starting settings.
        </div>
      </aside>

      <section class="min-w-0">
        <div
          class="mb-6 flex flex-col justify-between gap-5 sm:flex-row sm:items-end"
        >
          <div>
            <p
              class="mb-2 text-[10px] font-semibold uppercase tracking-[.22em] text-emerald-300"
            >
              4H momentum strategy
            </p>
            <h1 class="text-3xl font-semibold tracking-tight md:text-[38px]">
              Altcoin scanner<span class="text-emerald-300">.</span>
            </h1>
            <p class="mt-2 max-w-lg text-sm text-slate-500">
              Find bullish USDT perpetual setups using closed-candle
              confirmation.
            </p>
          </div>
          <button
            :disabled="
              busy ||
              settings.minimumTurnover < 0 ||
              settings.maximumCoinPrice <= 0 ||
              !Number.isFinite(settings.minimumHeikinAshiIncrease) ||
              settings.minimumHeikinAshiIncrease < 0 ||
              settings.minimumHeikinAshiIncrease > 1000000 ||
              settings.rsiMaximum < 0 ||
              settings.rsiMaximum > 100
            "
            @click="runScan"
            class="disabled:opacity-55 flex shrink-0 items-center justify-center gap-2 rounded-xl bg-emerald-400 px-5 py-3 text-sm font-semibold text-[#07120d] transition hover:bg-emerald-300 disabled:cursor-not-allowed"
          >
            <span
              v-if="busy"
              class="h-4 w-4 animate-spin rounded-full border-2 border-[#07120d]/30 border-t-[#07120d]"
            ></span
            ><span v-else>▶</span
            >{{ busy ? "Scanning markets…" : "Run scan now" }}
          </button>
        </div>
        <div class="mb-6 grid grid-cols-2 gap-3 xl:grid-cols-4">
          <div class="stat-card">
            <div class="stat-label">Completed symbols</div>
            <div class="stat-value">
              {{
                active
                  ? `${currentCounts.completed} / ${active.prepared.expectedSymbolCount}`
                  : previousCompleted
                    ? `${previousCompleted.outcomes.length} / ${previousCompleted.prepared.expectedSymbolCount}`
                    : "—"
              }}
            </div>
            <div class="stat-foot">Evaluated or insufficient history</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Successful evaluations</div>
            <div class="stat-value text-emerald-300">
              {{
                active
                  ? currentCounts.evaluated
                  : (previousCompleted?.outcomes.filter(
                      (item) => item.status === "EVALUATED",
                    ).length ?? "—")
              }}
            </div>
            <div class="stat-foot">
              {{
                active
                  ? `${currentCounts.qualified} qualified`
                  : "Previous completed scan"
              }}
            </div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Scan status</div>
            <div class="mt-2 text-lg font-semibold">
              {{
                busy
                  ? "RUNNING"
                  : (active?.status ??
                    (error
                      ? "INCOMPLETE"
                      : previousCompleted
                        ? "PREVIOUS ONLY"
                        : "READY"))
              }}
            </div>
            <div class="stat-foot">
              {{
                active
                  ? `${currentCounts.insufficient} insufficient history · ${currentCounts.failed} failed / unresolved`
                  : error
                    ? "Latest scan attempt did not complete"
                    : "Manual scan · on demand"
              }}
            </div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Shared 4H cutoff</div>
            <div class="mt-2 text-sm font-medium">{{ marketTime }}</div>
            <div class="stat-foot">Same cutoff for each batch</div>
          </div>
        </div>
        <div
          v-if="active"
          class="mb-5 rounded-xl border border-white/[.06] bg-[#0d1119] px-4 py-3 text-[10px] text-slate-400"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span>Current scan · {{ active.prepared.scanId }}</span
            ><span
              >Batch request {{ active.currentBatch }} /
              {{ active.plannedBatches }} ·
              {{
                active.currentSymbols.length
                  ? active.currentSymbols.join(", ")
                  : "Waiting"
              }}</span
            >
          </div>
          <div class="mt-2 h-1.5 overflow-hidden rounded bg-black/40">
            <div
              class="h-full bg-emerald-400 transition-all"
              :style="{
                width: `${active.prepared.expectedSymbolCount ? (currentCounts.completed / active.prepared.expectedSymbolCount) * 100 : 100}%`,
              }"
            ></div>
          </div>
          <div class="mt-2 flex flex-wrap gap-x-5 gap-y-1">
            <span
              >Completed {{ currentCounts.completed }} /
              {{ active.prepared.expectedSymbolCount }}</span
            ><span>Evaluated {{ currentCounts.evaluated }}</span
            ><span>Insufficient history {{ currentCounts.insufficient }}</span
            ><span>Failed / unresolved {{ currentCounts.failed }}</span
            ><b
              :class="
                active.status === 'COMPLETE'
                  ? 'text-emerald-300'
                  : 'text-amber-200'
              "
              >{{ active.status }}</b
            ><button
              v-if="active.status === 'INCOMPLETE' && currentCounts.failed"
              :disabled="busy"
              @click="retryUnresolved"
              class="rounded border border-amber-200/20 px-2 py-1 text-amber-100 disabled:opacity-50"
            >
              Retry unresolved symbols
            </button>
          </div>
        </div>
        <div
          v-if="active"
          class="mb-5 flex flex-wrap gap-x-5 gap-y-2 rounded-xl border border-white/[.06] bg-[#0d1119] px-4 py-3 text-[10px] text-slate-500"
        >
          <span>Active settings snapshot</span
          ><span
            >Turnover ≥
            <b class="font-mono font-medium text-slate-300"
              >{{ money(activeSettings.minimumTurnover) }} USDT</b
            ></span
          ><span
            >Price ≤
            <b class="font-mono font-medium text-slate-300"
              >{{ money(activeSettings.maximumCoinPrice) }} USDT</b
            ></span
          ><span
            >EMA filter
            <b class="font-medium text-slate-300">{{
              activeSettings.emaFilterEnabled ? "ON" : "OFF"
            }}</b></span
          ><span
            >HA increase ≥
            <b class="font-mono font-medium text-slate-300"
              >{{ activeSettings.minimumHeikinAshiIncrease }}%</b
            ></span
          ><span
            >Previous HA
            <b class="font-medium text-slate-300">{{ activeSettings.requirePreviousHeikinAshiRedOrDoji ? "RED / DOJI" : "Any color" }}</b></span
          ><span
            >RSI max
            <b class="font-mono font-medium text-slate-300">{{
              activeSettings.rsiMaximum
            }}</b></span
          ><span>Eligible manifest {{ active.prepared.manifest.length }}</span>
        </div>
        <details
          v-if="active"
          class="mb-5 rounded-xl border border-white/[.06] bg-[#0d1119] px-4 py-3"
        >
          <summary class="cursor-pointer text-xs font-medium text-slate-300">
            Current market coverage audit ·
            {{ active.prepared.marketCoverage.totalInstrumentRecordsRetrieved }}
            instrument records
          </summary>
          <div
            class="mt-3 grid gap-2 text-[10px] text-slate-500 sm:grid-cols-2 xl:grid-cols-3"
          >
            <div
              v-for="[label, count] in [
                [
                  'Active linear USDT perpetuals',
                  active.prepared.marketCoverage
                    .activeLinearUsdtPerpetualInstruments,
                ],
                [
                  'Excluded symbols',
                  active.prepared.marketCoverage.excludedSymbols,
                ],
                [
                  'Invalid / over-price',
                  active.prepared.marketCoverage.invalidOrOverLimitPrices,
                ],
                [
                  'Passed price filter',
                  active.prepared.marketCoverage.pairsPassingPriceFilter,
                ],
                [
                  'Failed / missing turnover',
                  active.prepared.marketCoverage.pairsFailingOrMissingTurnover,
                ],
                [
                  'Passed both filters',
                  active.prepared.marketCoverage.pairsPassingPriceAndTurnover,
                ],
              ]"
              :key="label"
              class="flex justify-between rounded-md bg-black/20 px-3 py-2"
            >
              <span>{{ label }}</span
              ><b class="font-mono font-medium text-slate-300">{{ count }}</b>
            </div>
          </div>
          <p class="mt-3 text-[10px] text-amber-200/70">
            {{ active.prepared.marketCoverage.exclusionParityNote }}
          </p>
        </details>
        <div
          v-if="active && previousCompleted"
          class="mb-5 rounded-xl border border-sky-400/10 bg-sky-400/[.03] px-4 py-3 text-[10px] text-sky-100/70"
        >
          Previous completed scan from
          {{ new Date(previousCompleted.completedAt).toLocaleString() }} ·
          {{
            previousCompleted.outcomes.filter(
              (item) => item.status === "EVALUATED" && item.result.qualified,
            ).length
          }}
          qualified. Current rows below belong only to the active scan.
        </div>
        <div
          v-if="error"
          class="mb-5 rounded-xl border border-rose-400/20 bg-rose-400/[.06] px-4 py-3 text-sm text-rose-200"
        >
          {{ error }}
        </div>
        <div
          v-if="busy"
          class="border-emerald-400/15 mb-5 rounded-xl border bg-emerald-400/[.04] px-4 py-3 text-xs text-emerald-200"
        >
          The browser is processing small sequential batches against the same
          closed-candle cutoff. No partial scan is marked complete.
        </div>
        <div
          class="overflow-hidden rounded-2xl border border-white/[.08] bg-[#0d1119]"
        >
          <div
            class="flex flex-col gap-3 border-b border-white/[.07] px-5 py-4 sm:flex-row sm:items-center sm:justify-between"
          >
            <div>
              <h2 class="text-sm font-semibold">
                {{
                  active
                    ? "Current scan results"
                    : "Previous completed scan results"
                }}
              </h2>
              <p class="mt-1 text-[10px] text-slate-600">
                {{
                  results.length
                    ? `${filtered.length} of ${results.length} returned outcomes`
                    : "Run a scan to load current market data"
                }}
              </p>
            </div>
            <div class="flex gap-1 rounded-lg bg-black/25 p-1">
              <button
                v-for="item in [
                  { key: 'all', label: 'All' },
                  { key: 'qualified', label: 'Qualified' },
                  { key: 'rejected', label: 'Filtered' },
                ] as const"
                :key="item.key"
                @click="filter = item.key"
                class="rounded-md px-3 py-1.5 text-[10px] transition"
                :class="
                  filter === item.key
                    ? 'bg-white/[.09] text-white'
                    : 'text-slate-500 hover:text-slate-300'
                "
              >
                {{ item.label }}
              </button>
            </div>
          </div>
          <div
            v-if="!results.length && !busy"
            class="min-h-64 grid place-items-center px-6 text-center"
          >
            <div>
              <div
                class="mx-auto mb-3 grid h-11 w-11 place-items-center rounded-xl border border-white/[.08] text-slate-500"
              >
                ⌕
              </div>
              <div class="text-sm text-slate-300">No scan results yet</div>
              <div class="mt-1 text-xs text-slate-600">
                Start a scan to evaluate the current 4H candle.
              </div>
            </div>
          </div>
          <div v-else class="overflow-x-auto">
            <table class="w-full min-w-[820px] text-left">
              <thead>
                <tr
                  class="border-b border-white/[.06] text-[9px] uppercase tracking-[.14em] text-slate-600"
                >
                  <th class="px-5 py-3 font-medium">Market</th>
                  <th class="px-3 py-3 font-medium">Last price</th>
                  <th class="px-3 py-3 font-medium">24H turnover</th>
                  <th class="px-3 py-3 font-medium">EMA 100 / 200</th>
                  <th class="px-3 py-3 font-medium">HA increase</th>
                  <th class="px-3 py-3 font-medium">Volume / SMA20</th>
                  <th class="px-3 py-3 font-medium">RSI / SMA14</th>
                  <th class="px-5 py-3 font-medium">Signal</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="row in filtered"
                  :key="row.symbol"
                  class="border-b border-white/[.045] transition hover:bg-white/[.018]"
                >
                  <td class="px-5 py-3.5">
                    <div class="font-mono text-xs font-medium">
                      {{ row.symbol }}
                    </div>
                    <div class="mt-1 text-[9px] text-slate-600">
                      {{ row.baseCoin }} · Linear perpetual
                    </div>
                  </td>
                  <td class="px-3 py-3.5 font-mono text-[11px]">
                    {{ money(row.price) }}
                  </td>
                  <td class="px-3 py-3.5 font-mono text-[11px]">
                    {{ money(row.turnover) }}
                  </td>
                  <td class="px-3 py-3.5 font-mono text-[10px] text-slate-400">
                    <template v-if="!displayEmaFilter">Not required</template
                    ><template v-else
                      >{{ money(row.ema100) }} /
                      {{ money(row.ema200) }}</template
                    >
                  </td>
                  <td class="px-3 py-3.5 font-mono text-[10px] text-slate-400">
                    {{ row.haIncreasePercent?.toFixed(2) ?? "—" }}%
                  </td>
                  <td class="px-3 py-3.5 font-mono text-[10px] text-slate-400">
                    {{ money(row.volume) }} / {{ money(row.volumeSma) }}
                  </td>
                  <td class="px-3 py-3.5 font-mono text-[10px] text-slate-400">
                    {{ row.rsi14?.toFixed(2) ?? "—" }} /
                    {{ row.rsiSma14?.toFixed(2) ?? "—" }}
                  </td>
                  <td class="px-5 py-3.5">
                    <span
                      class="rounded-md px-2 py-1 text-[9px] font-semibold"
                      :class="
                        row.qualified
                          ? 'bg-emerald-400/10 text-emerald-300'
                          : 'bg-slate-700/35 text-slate-400'
                      "
                      >{{
                        row.qualified
                          ? "Qualified"
                          : row.error
                            ? "Data error"
                            : "Filtered"
                      }}</span
                    >
                    <div
                      v-if="!row.qualified"
                      class="max-w-44 mt-1.5 text-[9px] leading-relaxed text-slate-600"
                    >
                      {{ row.reasons.map(shortReason).join(" · ") }}
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
        <p class="mt-4 text-[10px] leading-relaxed text-slate-600">
          For research and informational use. Signals evaluate historical closed
          4H candles and do not predict future performance.
        </p>
      </section>
    </div>
  </main>
</template>

<style scoped>
.setting-input {
  @apply w-full rounded-lg border border-white/[.09] bg-[#090c12] px-3 py-2.5 font-mono text-xs text-slate-200 outline-none transition focus:border-emerald-400/50;
}
.stat-card {
  @apply min-h-[98px] rounded-xl border border-white/[.07] bg-[#0d1119] px-4 py-3.5;
}
.stat-label {
  @apply text-[9px] font-semibold uppercase tracking-[.15em] text-slate-600;
}
.stat-value {
  @apply mt-2 text-2xl font-semibold tracking-tight;
}
.stat-foot {
  @apply mt-1 text-[9px] text-slate-600;
}
</style>
