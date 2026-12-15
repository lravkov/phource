// locchartdraw.js — draws the total-LOC history chart onto a 2D context.
// Pure rendering: the caller (phource.js) owns canvas sizing/DPR and passes
// in everything needed via the options object:
//   { cssW, cssH, series, maxLoc, minTs, maxTs,
//     currentTotal, cursorTs, hasCursor, hover }
// The ctx transform (DPR scale) must already be set by the caller.

import { formatLoc, formatLocAxis } from './locseries.js';

export function drawLocChartTo(ctx, o) {
    const { cssW, cssH } = o;
    const padL = 6, padR = 6;
    const plotTop = 26, plotBottom = cssH - 16;
    const plotW = cssW - padL - padR;
    const plotH = Math.max(plotBottom - plotTop, 10);
    const yMax = o.maxLoc > 0 ? o.maxLoc : 1;
    const tsRange = (o.maxTs - o.minTs) || 1;
    const xFor = (ts) => padL + ((ts - o.minTs) / tsRange) * plotW;
    const yFor = (total) => plotBottom - (total / yMax) * plotH;

    ctx.font = '11px "Courier New", monospace';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = 'rgba(255,255,255,0.75)';
    ctx.textAlign = 'left';
    ctx.fillText('TOTAL LOC', padL, 14);
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'right';
    ctx.fillText(formatLoc(o.currentTotal), cssW - padR, 14);

    if (!o.series || o.series.length === 0) {
        ctx.fillStyle = 'rgba(255,255,255,0.4)';
        ctx.textAlign = 'left';
        ctx.fillText('no data', padL, plotTop + 12);
        return;
    }

    // Max-value axis label (top of plot, muted)
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.textAlign = 'left';
    ctx.fillText(formatLocAxis(yMax), padL, plotTop - 4);

    // Downsample long histories to ~2 points per pixel column; the yMax
    // above is computed over the full series, so peaks stay honest.
    const series = o.series;
    const stride = Math.max(1, Math.ceil(series.length / (plotW * 2)));
    const sampled = [];
    for (let i = 0; i < series.length; i += stride) sampled.push(series[i]);
    if (sampled[sampled.length - 1] !== series[series.length - 1]) {
        sampled.push(series[series.length - 1]);
    }

    const cursorTs = o.cursorTs;

    // Future (not yet reached) portion — faint
    ctx.strokeStyle = 'rgba(255,255,255,0.25)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    let started = false;
    for (const p of sampled) {
        if (p.ts < cursorTs) continue;
        const x = xFor(p.ts), y = yFor(p.total);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Elapsed portion — solid, with a faint area fill under it
    ctx.beginPath();
    started = false;
    let lastX = padL;
    for (const p of sampled) {
        if (p.ts > cursorTs) break;
        const x = xFor(p.ts), y = yFor(p.total);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
        lastX = x;
    }
    if (started) {
        ctx.strokeStyle = 'rgba(255,255,255,0.95)';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.lineTo(lastX, plotBottom);
        ctx.lineTo(padL, plotBottom);
        ctx.closePath();
        ctx.fillStyle = 'rgba(255,255,255,0.08)';
        ctx.fill();
    }

    // Cursor: vertical line + marker at the current commit
    const cx = xFor(cursorTs);
    const cy = o.hasCursor ? yFor(o.currentTotal) : yFor(0);
    ctx.strokeStyle = 'rgba(255,255,255,0.2)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx, plotTop);
    ctx.lineTo(cx, plotBottom);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, 3, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.strokeStyle = '#000000';
    ctx.stroke();

    // Hover crosshair (mouse over chart): line, dot, date + total readout
    if (o.hover) {
        const hx = xFor(o.hover.ts);
        const hy = yFor(o.hover.total);
        ctx.strokeStyle = 'rgba(255,255,255,0.55)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(hx, plotTop);
        ctx.lineTo(hx, plotBottom);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(hx, hy, 2.5, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        const hoverDate = new Date(o.hover.ts * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
        const hoverText = `${hoverDate} · ${formatLoc(o.hover.total)}`;
        ctx.font = '11px "Courier New", monospace';
        if (hx < cssW * 0.55) {
            ctx.textAlign = 'left';
            ctx.fillText(hoverText, hx + 6, Math.max(hy - 6, plotTop + 8));
        } else {
            ctx.textAlign = 'right';
            ctx.fillText(hoverText, hx - 6, Math.max(hy - 6, plotTop + 8));
        }
        ctx.font = '11px "Courier New", monospace';
    }

    // Baseline + first/last year labels
    ctx.strokeStyle = 'rgba(255,255,255,0.25)';
    ctx.beginPath();
    ctx.moveTo(padL, plotBottom);
    ctx.lineTo(cssW - padR, plotBottom);
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.textAlign = 'left';
    ctx.fillText(String(new Date(o.minTs * 1000).getFullYear()), padL, cssH - 4);
    ctx.textAlign = 'right';
    ctx.fillText(String(new Date(o.maxTs * 1000).getFullYear()), cssW - padR, cssH - 4);
}
