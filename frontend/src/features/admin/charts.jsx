import React, { useId, useState } from 'react';
import { fmt } from './ui';

const W = 640;
const niceMax = (value) => { if (value <= 0) return 1; const pow = 10 ** Math.floor(Math.log10(value)); const n = value / pow; return (n <= 1 ? 1 : n <= 1.5 ? 1.5 : n <= 2 ? 2 : n <= 3 ? 3 : n <= 5 ? 5 : n <= 7.5 ? 7.5 : 10) * pow; };

/** 1,234 -> 1.2k, 3,400,000 -> 3.4M (for axis labels, where room is short). */
export const compact = (value) => {
  const n = Number(value) || 0;
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${+(n / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${+(n / 1e3).toFixed(1)}k`;
  return fmt(Math.round(n));
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2026-11-27" -> "27 Nov", "2026-11" -> "Nov '26"; anything else is shown as it is. */
export const shortLabel = (value) => {
  const text = String(value ?? '');
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (m) return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]}`;
  m = /^(\d{4})-(\d{2})$/.exec(text);
  if (m) return `${MONTHS[Number(m[2]) - 1]} '${m[1].slice(2)}`;
  return text;
};
const longLabel = (value) => {
  const text = String(value ?? '');
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (m) return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
  m = /^(\d{4})-(\d{2})$/.exec(text);
  if (m) return `${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
  return text;
};

/** A smooth line through the points that never overshoots them (monotone cubic), so a curve never dips below zero. */
function smoothPath(points) {
  const n = points.length;
  if (!n) return '';
  if (n === 1) return `M${points[0][0]},${points[0][1]}`;
  const slopes = [];
  for (let i = 0; i < n - 1; i += 1) slopes.push((points[i + 1][1] - points[i][1]) / ((points[i + 1][0] - points[i][0]) || 1));
  const t = points.map((_, i) => (i === 0 ? slopes[0] : i === n - 1 ? slopes[n - 2] : slopes[i - 1] * slopes[i] <= 0 ? 0 : (slopes[i - 1] + slopes[i]) / 2));
  for (let i = 0; i < n - 1; i += 1) {
    if (slopes[i] === 0) { t[i] = 0; t[i + 1] = 0; continue; }
    const a = t[i] / slopes[i]; const b = t[i + 1] / slopes[i]; const s = a * a + b * b;
    if (s > 9) { const k = 3 / Math.sqrt(s); t[i] = k * a * slopes[i]; t[i + 1] = k * b * slopes[i]; }
  }
  let d = `M${points[0][0]},${points[0][1]}`;
  for (let i = 0; i < n - 1; i += 1) {
    const [x0, y0] = points[i]; const [x1, y1] = points[i + 1]; const dx = (x1 - x0) / 3;
    d += ` C${x0 + dx},${y0 + t[i] * dx} ${x1 - dx},${y1 - t[i + 1] * dx} ${x1},${y1}`;
  }
  return d;
}

const ANIM = `
@keyframes vv-draw { from { stroke-dashoffset: 1; } to { stroke-dashoffset: 0; } }
@keyframes vv-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes vv-grow { from { transform: scaleY(0); } to { transform: scaleY(1); } }
.vv-line { stroke-dasharray: 1; animation: vv-draw 900ms ease-out both; }
.vv-area { animation: vv-fade 900ms ease-out both; }
.vv-bar { transform-box: fill-box; transform-origin: bottom; animation: vv-grow 600ms cubic-bezier(.2,.8,.2,1) both; }
`;

function Tooltip({ left, title, rows }) {
  const flip = left > 60;
  return (
    <div className="pointer-events-none absolute top-2 z-10 min-w-[9rem] rounded-xl border border-[#E2DCCF] bg-white/95 px-3 py-2 text-xs shadow-[0_8px_24px_rgba(43,40,35,0.14)] backdrop-blur"
      style={flip ? { right: `${100 - left}%`, marginRight: 10 } : { left: `${left}%`, marginLeft: 10 }}>
      <p className="mb-1 font-semibold text-[#2B2823]">{title}</p>
      {rows.map((row) => (
        <p key={row.label} className="flex items-center justify-between gap-4 text-[#5B554A]">
          <span className="flex items-center gap-1.5"><span className="inline-block h-2 w-2 rounded-full" style={{ background: row.color }} />{row.label}</span>
          <span className="font-semibold tabular-nums text-[#2B2823]">{row.value}</span>
        </p>
      ))}
    </div>
  );
}

function Legend({ series }) {
  return (
    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-[#5B554A]">
      {series.map((s) => (
        <span key={s.key} className="flex items-center gap-1.5">
          <span className={`inline-block ${s.type === 'bar' ? 'h-2.5 w-2.5 rounded-sm' : 'h-1 w-3.5 rounded-full'}`} style={{ background: s.color }} />{s.label}
        </span>
      ))}
    </div>
  );
}

const Empty = () => (
  <div className="flex h-40 flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-[#E2DCCF] text-center">
    <p className="text-xs font-medium text-[#5B554A]">No data in this period</p>
    <p className="text-[11px] text-[#A39C8C]">Pick a longer period to see more.</p>
  </div>
);

/**
 * Smooth line/area chart with a hover read-out. `series` = [{ key, label, color, type?: 'bar', axis?: 'right' }].
 * A series with `type: 'bar'` is drawn as bars, and `axis: 'right'` gives it its own scale on the right (e.g. new users next to total users).
 */
export function LineChart({ data = [], xKey = 'date', series, height = 220, format = fmt }) {
  const [hover, setHover] = useState(null);
  const uid = useId().replace(/:/g, '');
  if (!data.length) return <Empty />;
  const H = height;
  const hasRight = series.some((s) => s.axis === 'right');
  const pad = { l: 44, r: hasRight ? 44 : 14, t: 14, b: 26 };
  const innerW = W - pad.l - pad.r; const innerH = H - pad.t - pad.b;
  const maxFor = (side) => niceMax(Math.max(0, ...data.flatMap((row) => series.filter((s) => (s.axis === 'right') === (side === 'right')).map((s) => Number(row[s.key]) || 0))));
  const maxL = maxFor('left'); const maxR = hasRight ? maxFor('right') : 1;
  const hasBars = series.some((s) => s.type === 'bar');
  const step = data.length <= 1 ? innerW : innerW / (hasBars ? data.length : data.length - 1);
  const x = (i) => (hasBars ? pad.l + step * i + step / 2 : pad.l + (data.length <= 1 ? innerW / 2 : step * i));
  const y = (value, s) => pad.t + (1 - (Number(value) || 0) / (s?.axis === 'right' ? maxR : maxL)) * innerH;
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const labelEvery = Math.max(1, Math.ceil(data.length / 7));
  const bars = series.filter((s) => s.type === 'bar');
  const lines = series.filter((s) => s.type !== 'bar');
  const barW = Math.max(2, Math.min(22, (step * 0.7) / Math.max(1, bars.length)));
  const onMove = (event) => {
    const box = event.currentTarget.getBoundingClientRect();
    const px = ((event.clientX - box.left) / box.width) * W;
    const i = hasBars ? Math.floor((px - pad.l) / step) : Math.round((px - pad.l) / (step || 1));
    setHover(Math.max(0, Math.min(data.length - 1, i)));
  };
  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full select-none" role="img" aria-label="Chart" onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
        <style>{ANIM}</style>
        <defs>
          {lines.map((s) => (
            <linearGradient key={s.key} id={`${uid}-${s.key}`} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor={s.color} stopOpacity="0.28" />
              <stop offset="100%" stopColor={s.color} stopOpacity="0" />
            </linearGradient>
          ))}
        </defs>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={W - pad.r} y1={pad.t + (1 - t) * innerH} y2={pad.t + (1 - t) * innerH} stroke={t === 0 ? '#E2DCCF' : '#F1EDE4'} strokeDasharray={t === 0 ? '' : '3 4'} />
            <text x={pad.l - 8} y={pad.t + (1 - t) * innerH + 3} textAnchor="end" fontSize="10" fill="#9C9585">{compact(maxL * t)}</text>
            {hasRight ? <text x={W - pad.r + 8} y={pad.t + (1 - t) * innerH + 3} textAnchor="start" fontSize="10" fill="#9C9585">{compact(maxR * t)}</text> : null}
          </g>
        ))}
        {hover !== null ? (hasBars
          ? <rect x={pad.l + step * hover} y={pad.t} width={step} height={innerH} fill="#2B2823" opacity="0.04" rx="4" />
          : <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={pad.t + innerH} stroke="#B9B2A2" strokeDasharray="3 3" />) : null}
        {bars.map((s, b) => data.map((row, i) => {
          const value = Number(row[s.key]) || 0;
          const top = y(value, s);
          const bx = x(i) - (barW * bars.length) / 2 + b * barW;
          return value ? <rect key={`${s.key}-${row[xKey]}`} className="vv-bar" style={{ animationDelay: `${Math.min(i * 12, 400)}ms` }} x={bx + 0.5} y={top} width={barW - 1} height={pad.t + innerH - top} rx={Math.min(3, barW / 3)} fill={s.color} opacity={hover === i ? 0.9 : lines.length ? 0.45 : 0.85} /> : null;
        }))}
        {lines.map((s) => {
          const points = data.map((row, i) => [x(i), y(row[s.key], s)]);
          const path = smoothPath(points);
          const base = pad.t + innerH;
          return (
            <g key={s.key}>
              <path className="vv-area" d={`${path} L${points[points.length - 1][0]},${base} L${points[0][0]},${base} Z`} fill={`url(#${uid}-${s.key})`} />
              <path className="vv-line" pathLength="1" d={path} fill="none" stroke={s.color} strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
            </g>
          );
        })}
        {hover !== null ? lines.map((s) => <circle key={s.key} cx={x(hover)} cy={y(data[hover][s.key], s)} r="4.5" fill="#fff" stroke={s.color} strokeWidth="2.25" />) : null}
        {data.map((row, i) => (i % labelEvery === 0 ? <text key={row[xKey]} x={x(i)} y={H - 7} textAnchor="middle" fontSize="10" fill={hover === i ? '#2B2823' : '#9C9585'}>{shortLabel(row[xKey])}</text> : null))}
      </svg>
      {hover !== null ? (
        <Tooltip left={(x(hover) / W) * 100} title={longLabel(data[hover][xKey])}
          rows={series.map((s) => ({ label: s.label, color: s.color, value: format(Number(data[hover][s.key]) || 0) }))} />
      ) : null}
      {series.length > 1 ? <Legend series={series} /> : null}
    </div>
  );
}

/** Vertical bars with rounded tops, a soft colour fade and a hover read-out. */
export function BarChart({ data = [], xKey, yKey, color = '#5E7B5F', height = 220, format = fmt, label }) {
  const [hover, setHover] = useState(null);
  const uid = useId().replace(/:/g, '');
  if (!data.length) return <Empty />;
  const H = height;
  const pad = { l: 44, r: 14, t: 18, b: 26 };
  const innerH = H - pad.t - pad.b;
  const max = niceMax(Math.max(0, ...data.map((row) => Number(row[yKey]) || 0)));
  const slot = (W - pad.l - pad.r) / data.length;
  const barW = Math.min(40, slot * 0.62);
  const best = data.reduce((m, row, i) => ((Number(row[yKey]) || 0) > (Number(data[m][yKey]) || 0) ? i : m), 0);
  const labelEvery = Math.max(1, Math.ceil(data.length / 12));
  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full select-none" role="img" aria-label="Bar chart" onMouseLeave={() => setHover(null)}>
        <style>{ANIM}</style>
        <defs>
          <linearGradient id={`${uid}-bar`} x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor={color} stopOpacity="1" /><stop offset="100%" stopColor={color} stopOpacity="0.55" /></linearGradient>
        </defs>
        {[0, 0.25, 0.5, 0.75, 1].map((t) => {
          const yy = pad.t + (1 - t) * innerH;
          return <g key={t}><line x1={pad.l} x2={W - pad.r} y1={yy} y2={yy} stroke={t === 0 ? '#E2DCCF' : '#F1EDE4'} strokeDasharray={t === 0 ? '' : '3 4'} /><text x={pad.l - 8} y={yy + 3} textAnchor="end" fontSize="10" fill="#9C9585">{compact(max * t)}</text></g>;
        })}
        {data.map((row, i) => {
          const value = Number(row[yKey]) || 0;
          const h = (value / max) * innerH;
          const bx = pad.l + slot * i + (slot - barW) / 2;
          const active = hover === null || hover === i;
          return (
            <g key={row[xKey]} onMouseEnter={() => setHover(i)}>
              <rect x={pad.l + slot * i} y={pad.t} width={slot} height={innerH} fill={hover === i ? '#2B2823' : 'transparent'} opacity="0.04" rx="4" />
              <rect x={bx} y={pad.t} width={barW} height={innerH} rx="5" fill="#F5F1E8" opacity={hover === i ? 1 : 0.6} />
              {value ? <rect className="vv-bar" style={{ animationDelay: `${i * 35}ms` }} x={bx} y={pad.t + innerH - h} width={barW} height={Math.max(h, 2)} rx="5" fill={`url(#${uid}-bar)`} opacity={active ? 1 : 0.45} /> : null}
              {(i === best && value) || hover === i ? <text x={bx + barW / 2} y={pad.t + innerH - h - 5} textAnchor="middle" fontSize="10" fontWeight="600" fill="#2B2823">{compact(value)}</text> : null}
              {i % labelEvery === 0 ? <text x={bx + barW / 2} y={H - 7} textAnchor="middle" fontSize="10" fill={hover === i ? '#2B2823' : '#9C9585'}>{shortLabel(row[xKey])}</text> : null}
            </g>
          );
        })}
      </svg>
      {hover !== null ? <Tooltip left={((pad.l + slot * hover + slot / 2) / W) * 100} title={longLabel(data[hover][xKey])} rows={[{ label: label || 'Total', color, value: format(Number(data[hover][yKey]) || 0) }]} /> : null}
    </div>
  );
}

/** Horizontal bars for ranked lists (popular templates, plans). */
export function RankedBars({ rows = [], labelKey, valueKey, color = '#5E7B5F', suffix = '' }) {
  if (!rows.length) return <p className="py-8 text-center text-xs text-[#7A7366]">No data yet.</p>;
  const max = Math.max(1, ...rows.map((row) => row[valueKey] || 0));
  const total = rows.reduce((sum, row) => sum + (Number(row[valueKey]) || 0), 0) || 1;
  const medal = ['bg-[#F3D98B] text-[#6B5114]', 'bg-[#E2E2E2] text-[#4A4A4A]', 'bg-[#E9C3A0] text-[#6A3F1C]'];
  return (
    <ul className="space-y-3">
      {rows.map((row, i) => (
        <li key={row[labelKey]} className="group flex items-center gap-3">
          <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${medal[i] || 'bg-[#F3EFE5] text-[#7A7366]'}`}>{i + 1}</span>
          <div className="min-w-0 flex-1">
            <div className="mb-1 flex justify-between gap-2 text-xs">
              <span className="truncate font-medium text-[#2B2823]">{row[labelKey]}</span>
              <span className="shrink-0 tabular-nums text-[#7A7366]"><span className="font-semibold text-[#2B2823]">{fmt(row[valueKey])}</span>{suffix} · {Math.round(((Number(row[valueKey]) || 0) / total) * 100)}%</span>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-[#F1EDE4]">
              <div className="h-full rounded-full transition-all duration-700 group-hover:brightness-110" style={{ width: `${Math.max(3, ((row[valueKey] || 0) / max) * 100)}%`, background: `linear-gradient(90deg, ${color}99, ${color})` }} />
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

const DONUT_COLORS = ['#2F4A35', '#4F79A8', '#C9963D', '#A4493A', '#7B5EA7', '#5E9C94', '#B9B2A2'];

/** A ring split by share, with the total in the middle and a legend with percentages. */
export function DonutChart({ rows = [], labelKey, valueKey, colors = DONUT_COLORS, unit = '', format = compact, valueFormat = fmt, vertical = false }) {
  const [hover, setHover] = useState(null);
  const total = rows.reduce((sum, row) => sum + (Number(row[valueKey]) || 0), 0);
  if (!rows.length || !total) return <p className="py-8 text-center text-xs text-[#7A7366]">No data yet.</p>;
  const R = 52; const C = 2 * Math.PI * R;
  let offset = 0;
  const focus = hover !== null ? rows[hover] : null;
  return (
    <div className={`flex flex-col items-center gap-5 ${vertical ? "" : "sm:flex-row"}`}>
      <div className="relative h-40 w-40 shrink-0">
        <svg viewBox="0 0 140 140" className="h-full w-full -rotate-90">
          <circle cx="70" cy="70" r={R} fill="none" stroke="#F1EDE4" strokeWidth="18" />
          {rows.map((row, i) => {
            const value = Number(row[valueKey]) || 0;
            const len = (value / total) * C;
            const seg = <circle key={row[labelKey]} cx="70" cy="70" r={R} fill="none" stroke={colors[i % colors.length]} strokeWidth={hover === i ? 22 : 18}
              strokeDasharray={`${Math.max(0, len - 1.5)} ${C}`} strokeDashoffset={-offset} className="cursor-pointer transition-all duration-200"
              opacity={hover === null || hover === i ? 1 : 0.35} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} />;
            offset += len;
            return seg;
          })}
        </svg>
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
          <span className="text-2xl font-semibold tabular-nums text-[#2B2823]">{format(focus ? focus[valueKey] : total)}</span>
          <span className="max-w-[6rem] truncate text-[11px] text-[#7A7366]">{focus ? focus[labelKey] : `total${unit ? ` ${unit}` : ''}`}</span>
        </div>
      </div>
      <ul className="w-full min-w-0 flex-1 space-y-1.5">
        {rows.map((row, i) => {
          const value = Number(row[valueKey]) || 0;
          return (
            <li key={row[labelKey]} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}
              className={`flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs transition ${hover === i ? 'bg-[#F5F1E8]' : ''}`}>
              <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: colors[i % colors.length] }} />
              <span className="min-w-0 flex-1 truncate font-medium text-[#2B2823]">{row[labelKey]}</span>
              <span className="tabular-nums text-[#7A7366]">{valueFormat(value)}</span>
              <span className="w-10 text-right font-semibold tabular-nums text-[#2B2823]">{Math.round((value / total) * 100)}%</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** A tiny trend line for a stat card. */
export function Sparkline({ data = [], valueKey, color = '#2F4A35', height = 36 }) {
  const uid = useId().replace(/:/g, '');
  if (data.length < 2) return null;
  const w = 120;
  const max = Math.max(1, ...data.map((row) => Number(row[valueKey]) || 0));
  const points = data.map((row, i) => [(i / (data.length - 1)) * w, 2 + (1 - (Number(row[valueKey]) || 0) / max) * (height - 4)]);
  const path = smoothPath(points);
  return (
    <svg viewBox={`0 0 ${w} ${height}`} preserveAspectRatio="none" className="h-9 w-full" aria-hidden="true">
      <defs><linearGradient id={`${uid}-s`} x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor={color} stopOpacity="0.25" /><stop offset="100%" stopColor={color} stopOpacity="0" /></linearGradient></defs>
      <path d={`${path} L${w},${height} L0,${height} Z`} fill={`url(#${uid}-s)`} />
      <path d={path} fill="none" stroke={color} strokeWidth="1.75" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
