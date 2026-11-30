/* /design-system — the V2 Retail design system showcase (30-Nov-2026).

   Every design-system component in one page, in the V2 Retail fashion look: Day (ivory, white
   cards, V2 red) and Evening (warm charcoal). The top bar switches the page theme and Performance
   mode; the "Day & Evening" section shows both themes side by side. Sample data below is
   illustrative only (no API calls). */
import React, { useMemo, useState } from 'react';
import {
  Activity, AlertTriangle, BarChart3, Boxes, Gauge, IndianRupee, Inbox, Layers, Moon,
  Palette, Search, ShoppingBag, Sparkles, Store, Sun, Users, Zap,
} from 'lucide-react';
import { useTheme } from '../contexts/useTheme';
import { useMotionPrefs } from '../lib/motionPrefs';
import HudCard from '../components/hud/HudCard';
import NeonButton from '../components/hud/NeonButton';
import Badge, { RankBadge } from '../components/hud/Badge';
import Tooltip from '../components/hud/Tooltip';
import Tabs from '../components/hud/Tabs';
import ProgressRing from '../components/hud/ProgressRing';
import KpiTile from '../components/hud/KpiTile';
import Sparkline from '../components/hud/Sparkline';
import GlassModal from '../components/hud/GlassModal';
import { hudToast } from '../components/hud/HudToaster';
import Skeleton, { SkeletonText, SkeletonTable, SkeletonKpi } from '../components/hud/Skeleton';
import HudLoader from '../components/hud/HudLoader';
import EmptyState from '../components/hud/EmptyState';
import ErrorState from '../components/hud/ErrorState';
import HudTable from '../components/hud/HudTable';
import V2Mark from '../components/brand/V2Mark';

const SWATCHES = [
  ['bg-base', 'Canvas'], ['bg-subtle', 'Subtle'], ['bg-card', 'Card'], ['bg-hover', 'Raised'],
  ['brand', 'Brand · V2 red'], ['cyan', 'Gold accent'], ['violet', 'Blush rose'],
  ['success', 'Success'], ['warning', 'Warning'], ['danger', 'Danger'],
  ['text-primary', 'Text primary'], ['text-body', 'Text body'], ['text-secondary', 'Text secondary'],
  ['text-muted', 'Text muted'], ['border', 'Line'], ['border-strong', 'Line strong'],
];
const GLOWS = ['--glow-1', '--glow-2', '--glow-3', '--glow-cyan', '--glow-violet'];
const RADII = ['--r-sm', '--r-md', '--r-lg', '--r-xl', '--r-2xl'];
const DURATIONS = [['--dur-instant', 90], ['--dur-fast', 160], ['--dur-base', 240], ['--dur-slow', 420], ['--dur-xslow', 700]];

const TREND = [42, 45, 44, 50, 49, 55, 61, 58, 63, 67, 66, 72];
const STORES = ['HA10', 'DM02', 'PT07', 'KL21', 'BR05', 'MU11', 'GZ03', 'LK09'];
function sampleRows(seed) {
  return STORES.map((st, i) => {
    const sale = Math.round(((i * 7919 + seed * 104729) % 900) * 1000 + 250000);
    const stock = Math.round(sale * (2.1 + ((i + seed) % 5) / 10));
    return { st, region: ['North', 'West', 'East', 'South'][i % 4], sale, stock,
             gm: 28 + ((i * 3 + seed) % 12) + 0.5, sellThru: 40 + ((i * 11 + seed * 3) % 50) };
  });
}
const inr = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });

/* One mini storefront of components, rendered inside a theme scope (.fx-day re-declares the Day
   tokens, .dark the Evening ones) so both looks sit side by side whatever the page theme is. */
function ThemePreview({ scope, name, note }) {
  return (
    <div className={`${scope} rounded-xl border border-line bg-base p-4 text-content-body`}>
      <div className="mb-3 flex items-baseline justify-between gap-2">
        <span className="font-display text-[12px] font-semibold uppercase tracking-[0.24em] text-content">{name}</span>
        <span className="fx-editorial text-[13px] text-content-secondary">{note}</span>
      </div>
      <div className="space-y-3">
        <KpiTile label="Net sale · MTD" value={4_86_20_000} format="compact-inr" delta={6.8} deltaLabel="vs LY" sparkline={TREND} />
        <div className="flex flex-wrap items-center gap-2">
          <NeonButton size="sm">Export</NeonButton>
          <NeonButton size="sm" variant="secondary">Filters</NeonButton>
          <Badge tone="success" dot>Feeds live</Badge>
          <Badge tone="cyan">Built 06:10</Badge>
          <RankBadge rank={1} size="sm" />
        </div>
        <div className="overflow-hidden rounded-lg border border-line bg-card">
          <table className="hud-grid">
            <thead><tr><th>Store</th><th className="num">Sale ₹</th><th className="num">Growth</th></tr></thead>
            <tbody>
              <tr><td>HA10</td><td className="num">8,42,100</td><td className="num text-success">+12.4%</td></tr>
              <tr><td>DM02</td><td className="num">6,10,900</td><td className="num text-danger">−4.1%</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function Section({ id, title, icon: Icon, children, note }) {
  return (
    <section id={id} aria-labelledby={`${id}-h`} className="scroll-mt-4">
      <div className="mb-3 flex items-center gap-2">
        {Icon && <Icon size={16} className="text-brand" aria-hidden />}
        <h2 id={`${id}-h`} className="hud-title">{title}</h2>
        {note && <span className="fx-editorial text-[13px] text-content-secondary">{note}</span>}
        <span aria-hidden="true" className="hud-divider h-px min-w-[2rem] flex-1" />
      </div>
      {children}
    </section>
  );
}

export default function DesignSystem() {
  const { theme, toggleTheme } = useTheme();
  const { perf, reducedMotion, togglePerf } = useMotionPrefs();
  const [tab, setTab] = useState('overview');
  const [modalOpen, setModalOpen] = useState(false);
  const [seed, setSeed] = useState(1);
  const [kpiBase, setKpiBase] = useState(12_48_35_000);
  const rows = useMemo(() => sampleRows(seed), [seed]);

  const columns = useMemo(() => [
    { key: 'st', label: 'Store', frozen: true, width: 80 },
    { key: 'region', label: 'Region', width: 90 },
    { key: 'sale', label: 'Sale ₹', align: 'right', format: v => inr.format(v) },
    { key: 'stock', label: 'Stock ₹', align: 'right', format: v => inr.format(v) },
    { key: 'gm', label: 'GM %', align: 'right', format: v => `${v.toFixed(1)}%` },
    { key: 'sellThru', label: 'Sell-thru %', align: 'right', format: v => `${v}%` },
  ], []);
  const totals = useMemo(() => ({
    st: 'TOTAL', sale: inr.format(rows.reduce((a, r) => a + r.sale, 0)),
    stock: inr.format(rows.reduce((a, r) => a + r.stock, 0)),
  }), [rows]);

  const leaderboard = useMemo(() => [...rows].sort((a, b) => b.sale - a.sale).slice(0, 5), [rows]);

  return (
    <div className="mx-auto w-full max-w-[1400px] space-y-8 pb-16">
      {/* ── Hero / controls ─────────────────────────────────────────────────── */}
      <header className="hud-panel fx-silk relative overflow-hidden rounded-xl p-5 md:p-8">
        <span aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-[3px] bg-[#E31E25]" />
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="hud-label mb-2 !tracking-[0.24em]">V2 Retail Ltd. · MIS</p>
            <h1 className="flex items-center gap-4 font-display text-2xl font-semibold tracking-[0.18em] text-content md:text-[34px]">
              <V2Mark size={44} title="V2 Retail" className="shrink-0" />
              <span>V2 RETAIL DESIGN SYSTEM</span>
            </h1>
            <p className="fx-editorial mt-2 text-[18px] text-brand md:text-[20px]">Value &amp; Variety, tailored for the numbers.</p>
            <p className="mt-2 max-w-xl text-sm text-content-secondary">
              Tokens, type and every component in the V2 Retail look: ivory canvas, white cards on
              hairlines, V2 red for action, a thin gold accent. Check Day, Evening and Performance mode.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <NeonButton variant="secondary" size="sm" onClick={toggleTheme}
              leftIcon={theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}>
              {theme === 'dark' ? 'Day theme' : 'Evening theme'}
            </NeonButton>
            <NeonButton variant={perf ? 'primary' : 'ghost'} size="sm" onClick={togglePerf}
              aria-pressed={perf} leftIcon={<Gauge size={14} />}>
              Performance mode {perf ? 'on' : 'off'}
            </NeonButton>
            {reducedMotion && <Badge tone="warning" variant="outline">OS: reduced motion</Badge>}
          </div>
        </div>
        <hr className="hud-divider my-4" />
        <nav aria-label="Sections" className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
          {['themes', 'tokens', 'type', 'buttons', 'cards', 'kpi', 'data', 'nav', 'overlays', 'states'].map(s => (
            <a key={s} href={`#${s}`} className="hud-label transition-colors hover:!text-brand">{s}</a>
          ))}
        </nav>
      </header>

      {/* ── Day & Evening ───────────────────────────────────────────────────── */}
      <Section id="themes" title="Day & Evening" icon={Sun} note="the same components in both themes">
        <div className="grid gap-4 lg:grid-cols-2">
          <ThemePreview scope="fx-day" name="Day" note="ivory, white & V2 red" />
          <ThemePreview scope="dark" name="Evening" note="warm charcoal & gold" />
        </div>
      </Section>

      {/* ── Tokens ──────────────────────────────────────────────────────────── */}
      <Section id="tokens" title="Tokens" icon={Palette} note="CSS variables in styles/hud-theme.css">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
          {SWATCHES.map(([v, label]) => (
            <div key={v} className="hud-panel overflow-hidden p-0">
              <div className="h-12" style={{ background: `rgb(var(--c-${v}))` }} />
              <div className="px-2 py-1.5">
                <div className="text-[11px] font-semibold text-content">{label}</div>
                <code className="text-[10px] text-content-muted">--c-{v}</code>
              </div>
            </div>
          ))}
        </div>
        <div className="mt-4 grid gap-4 md:grid-cols-3">
          <HudCard title="Elevation" subtitle="Soft, diffused shadows - no glow" padding="md">
            <div className="flex flex-wrap gap-4">
              {GLOWS.map(g => (
                <div key={g} className="flex flex-col items-center gap-1">
                  <div className="h-12 w-12 rounded-md bg-card" style={{ boxShadow: `var(${g})` }} />
                  <code className="text-[10px] text-content-muted">{g.slice(2)}</code>
                </div>
              ))}
            </div>
          </HudCard>
          <HudCard title="Radii & corners" padding="md">
            <div className="flex flex-wrap items-end gap-3">
              {RADII.map(r => (
                <div key={r} className="flex flex-col items-center gap-1">
                  <div className="h-10 w-10 border border-line-strong bg-subtle" style={{ borderRadius: `var(${r})` }} />
                  <code className="text-[10px] text-content-muted">{r.slice(2)}</code>
                </div>
              ))}
              <div className="flex flex-col items-center gap-1">
                <div className="h-10 w-14 border border-line-strong bg-brand-soft" style={{ borderRadius: 'var(--r-pill)' }} />
                <code className="text-[10px] text-content-muted">r-pill</code>
              </div>
            </div>
          </HudCard>
          <HudCard title="Motion" padding="md">
            <ul className="space-y-1.5 text-xs">
              {DURATIONS.map(([d, ms]) => (
                <li key={d} className="flex items-center gap-2">
                  <code className="w-24 text-[10px] text-content-muted">{d.slice(2)}</code>
                  <span className="h-1.5 rounded-full" style={{ width: ms / 6, background: 'rgb(var(--c-brand))' }} />
                  <span className="hud-num text-content-secondary">{ms} ms</span>
                </li>
              ))}
              <li className="pt-1 text-[11px] text-content-muted">
                Easing: premium · out-expo · in-out · snap. All motion stops in Performance mode
                and with reduced motion.
              </li>
            </ul>
          </HudCard>
        </div>
      </Section>

      {/* ── Typography ──────────────────────────────────────────────────────── */}
      <Section id="type" title="Typography" icon={Layers} note="Jost · Playfair Display · Inter">
        <HudCard padding="md">
          <div className="grid gap-6 md:grid-cols-3">
            <div>
              <p className="hud-label mb-1">Display · Jost caps</p>
              <p className="font-display text-2xl font-semibold tracking-[0.2em] text-content">NEW SEASON 2026</p>
              <p className="fx-editorial text-xl text-brand">Value &amp; Variety</p>
              <p className="font-display text-sm tracking-[0.2em] text-content-secondary">SECTION TITLE</p>
            </div>
            <div>
              <p className="hud-label mb-1">Numbers · Jost tabular</p>
              <p className="font-hud text-4xl font-medium tracking-tight hud-num text-content">₹ 12,48,35,000</p>
              <p className="font-hud text-lg font-medium text-content-secondary">KPI values &amp; labels</p>
            </div>
            <div>
              <p className="hud-label mb-1">UI · Inter (tables, body)</p>
              <p className="text-sm text-content-body">Readable body copy for dense screens.</p>
              <p className="hud-num text-sm text-content-body">Tabular: 1,111.11 · 8,888.88 · 4,040.40</p>
              <p className="text-xs text-content-muted">Muted caption text, 4.5:1 or better.</p>
            </div>
          </div>
        </HudCard>
      </Section>

      {/* ── Buttons & badges ─────────────────────────────────────────────────── */}
      <Section id="buttons" title="Buttons, badges & tooltips" icon={Zap}>
        <HudCard padding="md">
          <div className="flex flex-wrap items-center gap-3">
            <NeonButton>Primary</NeonButton>
            <NeonButton variant="secondary">Secondary</NeonButton>
            <NeonButton variant="ghost">Ghost</NeonButton>
            <NeonButton variant="danger">Danger</NeonButton>
            <NeonButton loading>Loading</NeonButton>
            <NeonButton disabled>Disabled</NeonButton>
            <NeonButton size="sm" leftIcon={<Search size={13} />}>Small</NeonButton>
            <NeonButton size="lg" rightIcon={<Sparkles size={16} />}>Large</NeonButton>
          </div>
          <hr className="hud-divider my-4" />
          <div className="flex flex-wrap items-center gap-2">
            {['neutral', 'brand', 'cyan', 'violet', 'success', 'warning', 'danger'].map(t => (
              <Badge key={t} tone={t}>{t}</Badge>
            ))}
            <Badge tone="success" variant="solid" dot>Live</Badge>
            <Badge tone="cyan" variant="outline">Outline</Badge>
            <span className="mx-2 h-5 w-px bg-line" aria-hidden />
            {[1, 2, 3, 4].map(r => <RankBadge key={r} rank={r} />)}
          </div>
          <hr className="hud-divider my-4" />
          <div className="flex flex-wrap items-center gap-3">
            {['top', 'bottom', 'left', 'right'].map(p => (
              <Tooltip key={p} content={`Tooltip on the ${p}`} placement={p}>
                <NeonButton variant="ghost" size="sm">Hover / focus: {p}</NeonButton>
              </Tooltip>
            ))}
          </div>
        </HudCard>
      </Section>

      {/* ── Cards ────────────────────────────────────────────────────────────── */}
      <Section id="cards" title="Cards & panels" icon={Boxes}>
        <div className="grid gap-4 md:grid-cols-3">
          <HudCard title="Panel" subtitle="Default surface" icon={<Layers size={14} />} padding="md">
            <SkeletonText lines={3} />
          </HudCard>
          <HudCard title="Frosted" subtitle="Sticky bars & overlays" variant="glass" padding="md">
            <p className="text-sm text-content-body">Frosted white panels for sticky filter bars and overlays. Blur turns off in Performance mode.</p>
          </HudCard>
          <HudCard title="Label" subtitle="Gold hairline corners" brackets glow={2} padding="md"
            actions={<Badge tone="violet">New in</Badge>}>
            <p className="text-sm text-content-body">Stitched-label corners in a thin gold hairline, lifted on a soft level-2 shadow.</p>
          </HudCard>
        </div>
      </Section>

      {/* ── KPI ──────────────────────────────────────────────────────────────── */}
      <Section id="kpi" title="KPI tiles, rings & sparklines" icon={Activity} note="counters animate on change">
        <div className="mb-3">
          <NeonButton size="sm" variant="secondary" onClick={() => setKpiBase(v => Math.round(v * (0.9 + Math.random() * 0.25)))}>
            Randomise values
          </NeonButton>
        </div>
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
          <KpiTile label="Sales" value={kpiBase} format="currency-inr" delta={8.4} sparkline={TREND} icon={<IndianRupee size={16} />} />
          <KpiTile label="Margin" value={31.6} format="percent" delta={-1.2} ring={{ value: 31.6, max: 40 }} icon={<BarChart3 size={16} />} />
          <KpiTile label="Footfall" value={Math.round(kpiBase / 2900)} format="compact" delta={3.1} sparkline={[...TREND].reverse()} icon={<Users size={16} />} />
          <KpiTile label="Conversion" value={18.9} format="percent" delta={0.7} ring={{ value: 18.9, max: 30 }} icon={<ShoppingBag size={16} />} />
          <KpiTile label="Stock days" value={46} format="number" delta={-4.5} invertDelta icon={<Store size={16} />} />
        </div>
        <div className="mt-4 grid gap-4 md:grid-cols-3">
          <HudCard title="Progress rings" padding="md">
            <div className="flex flex-wrap items-center justify-around gap-4">
              <ProgressRing value={92} tone="auto" label="92%" sublabel="Target" />
              <ProgressRing value={67} tone="auto" />
              <ProgressRing value={34} tone="auto" size={72} />
              <ProgressRing value={58} tone="gold" size={56} />
            </div>
          </HudCard>
          <HudCard title="Sparklines" padding="md">
            <div className="space-y-3">
              <Sparkline data={TREND} width={260} height={40} tone="brand" area label="Sales trend" />
              <Sparkline data={[...TREND].reverse()} width={260} height={40} tone="charcoal" area={false} />
              <Sparkline data={TREND.map((v, i) => v + (i % 3) * 6)} width={260} height={40} tone="success" area />
            </div>
          </HudCard>
          <HudCard title="Leaderboard" subtitle="Top stores" padding="md">
            <ol className="space-y-2">
              {leaderboard.map((r, i) => (
                <li key={r.st} className="flex items-center gap-3">
                  <RankBadge rank={i + 1} />
                  <span className="font-hud text-base font-semibold text-content">{r.st}</span>
                  <span className="text-xs text-content-muted">{r.region}</span>
                  <span className="ml-auto hud-num text-sm text-content-body">₹ {inr.format(r.sale)}</span>
                </li>
              ))}
            </ol>
          </HudCard>
        </div>
      </Section>

      {/* ── Data grid ────────────────────────────────────────────────────────── */}
      <Section id="data" title="Data grid skin" icon={BarChart3} note="V2Pulse density; only a highlight flash on change">
        <div className="mb-3 flex flex-wrap gap-2">
          <NeonButton size="sm" variant="secondary" onClick={() => setSeed(s => s + 1)}>Update values (flash)</NeonButton>
        </div>
        <HudCard padding="none">
          <HudTable columns={columns} rows={rows} rowKey="st" totals={totals} maxHeight={320}
            caption="Sample store performance" />
        </HudCard>
      </Section>

      {/* ── Navigation ───────────────────────────────────────────────────────── */}
      <Section id="nav" title="Tabs & command palette" icon={Layers}>
        <HudCard padding="md">
          <Tabs value={tab} onChange={setTab} tabs={[
            { id: 'overview', label: 'Overview' }, { id: 'sales', label: 'Sales', badge: 3 },
            { id: 'stock', label: 'Stock' }, { id: 'alerts', label: 'Alerts', badge: 12 },
          ]}>
            {id => (
              <p className="pt-3 text-sm text-content-body">
                Panel for <strong className="text-content">{id}</strong>. Use ←/→, Home and End to move between tabs.
              </p>
            )}
          </Tabs>
          <hr className="hud-divider my-4" />
          <div className="mb-2"><Tabs variant="pill" value={tab} onChange={setTab} tabs={[
            { id: 'overview', label: 'Overview' }, { id: 'sales', label: 'Sales' }, { id: 'stock', label: 'Stock' },
          ]} /></div>
          <p className="text-sm text-content-body">
            Command palette: press <kbd className="rounded border border-line-strong bg-subtle px-1.5 py-0.5 font-mono text-[11px]">Ctrl</kbd>
            {' + '}
            <kbd className="rounded border border-line-strong bg-subtle px-1.5 py-0.5 font-mono text-[11px]">K</kbd> anywhere.
          </p>
        </HudCard>
      </Section>

      {/* ── Overlays ─────────────────────────────────────────────────────────── */}
      <Section id="overlays" title="Modal & toasts" icon={Sparkles}>
        <HudCard padding="md">
          <div className="flex flex-wrap gap-3">
            <NeonButton onClick={() => setModalOpen(true)}>Open modal</NeonButton>
            <NeonButton variant="secondary" onClick={() => hudToast.success('Report exported')}>Success toast</NeonButton>
            <NeonButton variant="secondary" onClick={() => hudToast.error('Snowflake is busy - try again')}>Error toast</NeonButton>
            <NeonButton variant="secondary" onClick={() => hudToast.info('Dump scheduled for 02:00')}>Info toast</NeonButton>
            <NeonButton variant="ghost" onClick={() => hudToast.promise(new Promise(r => setTimeout(r, 1800)),
              { loading: 'Loading…', success: 'Report ready', error: 'Could not load' })}>Promise toast</NeonButton>
          </div>
        </HudCard>
        <GlassModal open={modalOpen} onClose={() => setModalOpen(false)} title="Confirm export"
          description="Exports the current view with every filter applied." size="md"
          footer={<>
            <NeonButton variant="ghost" onClick={() => setModalOpen(false)}>Cancel</NeonButton>
            <NeonButton onClick={() => { setModalOpen(false); hudToast.success('Export started'); }}>Export</NeonButton>
          </>}>
          <p className="text-sm text-content-body">Focus is trapped inside; Escape closes and focus returns to the button.</p>
        </GlassModal>
      </Section>

      {/* ── States ───────────────────────────────────────────────────────────── */}
      <Section id="states" title="Loading, empty & error states" icon={AlertTriangle} note="never a blank screen">
        <div className="grid gap-4 lg:grid-cols-3">
          <HudCard title="Skeletons" padding="md">
            <div className="space-y-3">
              <SkeletonKpi />
              <Skeleton w="60%" h={12} />
              <SkeletonText lines={2} />
            </div>
          </HudCard>
          <HudCard title="Data loader" padding="md">
            <div className="relative flex h-40 items-center justify-center">
              <HudLoader label="Loading data" />
            </div>
          </HudCard>
          <HudCard title="Grid placeholder" padding="md">
            <SkeletonTable rows={5} cols={4} />
          </HudCard>
          <HudCard title="Empty" padding="md">
            <EmptyState icon={Inbox} title="No reports yet" message="Saved reports appear here."
              action={<NeonButton size="sm">Create report</NeonButton>} compact />
          </HudCard>
          <div className="lg:col-span-2">
            <HudCard title="Error" padding="md">
              <ErrorState message="The report could not be loaded."
                error={new Error('AKS_SF_ACQUIRE_TIMEOUT: Snowflake is busy')}
                onRetry={() => hudToast.info('Retrying…')} />
            </HudCard>
          </div>
        </div>
      </Section>
    </div>
  );
}
