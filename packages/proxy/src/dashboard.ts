/**
 * Self-contained single-page metrics dashboard served at GET /__loom/dashboard.
 * Zero external runtime dependencies, zero CDN assets, zero third-party fonts, zero innerHTML.
 * Default language: Chinese (zh) with one-click zh/en toggle persisted in localStorage.
 * Default currency: CNY (¥) with CNY / USD / Both toggle persisted in localStorage.
 */
export function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Context Loom 效果看板</title>
  <style>
    :root {
      --bg: #f5f7fa;
      --bg-elevated: rgba(255, 255, 255, 0.82);
      --surface: #ffffff;
      --surface-2: #f1f5f9;
      --surface-3: #e8edf4;
      --border: rgba(15, 23, 42, 0.08);
      --border-strong: rgba(15, 23, 42, 0.14);
      --text: #0f172a;
      --text-secondary: #475569;
      --muted: #64748b;
      --good: #059669;
      --good-solid: #10b981;
      --good-soft: rgba(16, 185, 129, 0.11);
      --blue: #2563eb;
      --blue-soft: rgba(37, 99, 235, 0.10);
      --amber: #b45309;
      --amber-solid: #f59e0b;
      --amber-soft: rgba(245, 158, 11, 0.12);
      --rose: #e11d48;
      --rose-solid: #f43f5e;
      --rose-soft: rgba(244, 63, 94, 0.11);
      --slate-bar: #cbd5e1;
      --grid-line: rgba(15, 23, 42, 0.06);
      --shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.04);
      --shadow-card: 0 1px 3px rgba(15, 23, 42, 0.04), 0 8px 24px -16px rgba(15, 23, 42, 0.12);
      --shadow-pop: 0 10px 30px -10px rgba(15, 23, 42, 0.18);
      --radius: 16px;
      --radius-sm: 10px;
      --font-sans: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }

    @media (prefers-color-scheme: dark) {
      :root:not([data-theme="light"]) {
        --bg: #0b0e14;
        --bg-elevated: rgba(19, 25, 36, 0.80);
        --surface: #131924;
        --surface-2: #1a2232;
        --surface-3: #222c40;
        --border: rgba(148, 163, 184, 0.14);
        --border-strong: rgba(148, 163, 184, 0.24);
        --text: #f1f5f9;
        --text-secondary: #cbd5e1;
        --muted: #94a3b8;
        --good: #34d399;
        --good-solid: #10b981;
        --good-soft: rgba(52, 211, 153, 0.14);
        --blue: #60a5fa;
        --blue-soft: rgba(96, 165, 250, 0.14);
        --amber: #fbbf24;
        --amber-solid: #f59e0b;
        --amber-soft: rgba(251, 191, 36, 0.14);
        --rose: #fb7185;
        --rose-solid: #f43f5e;
        --rose-soft: rgba(251, 113, 133, 0.15);
        --slate-bar: #334155;
        --grid-line: rgba(148, 163, 184, 0.09);
        --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.3);
        --shadow-card: 0 1px 2px rgba(0, 0, 0, 0.35), 0 12px 32px -18px rgba(0, 0, 0, 0.65);
        --shadow-pop: 0 12px 32px -8px rgba(0, 0, 0, 0.7);
      }
    }

    :root[data-theme="dark"] {
      --bg: #0b0e14;
      --bg-elevated: rgba(19, 25, 36, 0.80);
      --surface: #131924;
      --surface-2: #1a2232;
      --surface-3: #222c40;
      --border: rgba(148, 163, 184, 0.14);
      --border-strong: rgba(148, 163, 184, 0.24);
      --text: #f1f5f9;
      --text-secondary: #cbd5e1;
      --muted: #94a3b8;
      --good: #34d399;
      --good-solid: #10b981;
      --good-soft: rgba(52, 211, 153, 0.14);
      --blue: #60a5fa;
      --blue-soft: rgba(96, 165, 250, 0.14);
      --amber: #fbbf24;
      --amber-solid: #f59e0b;
      --amber-soft: rgba(251, 191, 36, 0.14);
      --rose: #fb7185;
      --rose-solid: #f43f5e;
      --rose-soft: rgba(251, 113, 133, 0.15);
      --slate-bar: #334155;
      --grid-line: rgba(148, 163, 184, 0.09);
      --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.3);
      --shadow-card: 0 1px 2px rgba(0, 0, 0, 0.35), 0 12px 32px -18px rgba(0, 0, 0, 0.65);
      --shadow-pop: 0 12px 32px -8px rgba(0, 0, 0, 0.7);
    }

    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; }
    body {
      font-family: var(--font-sans);
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
      font-variant-numeric: tabular-nums;
    }

    .topbar-wrap {
      position: sticky;
      top: 0;
      z-index: 40;
      padding: 12px 20px 0;
      pointer-events: none;
    }
    .topbar {
      pointer-events: auto;
      max-width: 1240px;
      margin: 0 auto;
      background: var(--bg-elevated);
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 10px 14px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      box-shadow: var(--shadow-card);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }
    .brand-icon {
      width: 30px;
      height: 30px;
      border-radius: 9px;
      background: var(--blue-soft);
      border: 1px solid var(--border);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--blue);
      flex-shrink: 0;
    }
    .brand-title-group {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .brand h1 {
      margin: 0;
      font-size: 15px;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: var(--text);
      white-space: nowrap;
    }
    .controls {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .seg {
      display: inline-flex;
      align-items: center;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 2px;
      gap: 1px;
    }
    .seg button {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--muted);
      font-family: inherit;
      font-size: 12px;
      font-weight: 600;
      padding: 5px 10px;
      border-radius: 999px;
      cursor: pointer;
      transition: background 0.15s ease, color 0.15s ease, box-shadow 0.15s ease;
      white-space: nowrap;
    }
    .seg button:hover { color: var(--text); }
    .seg button.active {
      background: var(--surface);
      color: var(--text);
      box-shadow: var(--shadow-sm);
    }
    .icon-btn {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text-secondary);
      width: 30px;
      height: 30px;
      border-radius: 999px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
      padding: 0;
    }
    .icon-btn:hover {
      background: var(--surface-2);
      color: var(--text);
      border-color: var(--border-strong);
    }
    .icon-btn.spinning svg { animation: spin 0.7s linear infinite; }
    @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }

    .container {
      max-width: 1240px;
      margin: 0 auto;
      padding: 18px 20px 56px;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11px;
      font-weight: 600;
      padding: 3px 9px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--text-secondary);
      white-space: nowrap;
    }
    .pill.good { background: var(--good-soft); color: var(--good); border-color: transparent; }
    .pill.blue { background: var(--blue-soft); color: var(--blue); border-color: transparent; }
    .pill.amber { background: var(--amber-soft); color: var(--amber); border-color: transparent; }
    .pill.rose { background: var(--rose-soft); color: var(--rose); border-color: transparent; }
    .dot {
      width: 6px;
      height: 6px;
      border-radius: 999px;
      background: currentColor;
      flex-shrink: 0;
    }

    .notice {
      background: var(--amber-soft);
      color: var(--amber);
      border: 1px solid rgba(245, 158, 11, 0.25);
      border-radius: 12px;
      padding: 9px 14px;
      font-size: 12px;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .notice.blue {
      background: var(--blue-soft);
      color: var(--blue);
      border-color: rgba(37, 99, 235, 0.20);
    }

    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 20px 22px;
      box-shadow: var(--shadow-card);
      min-width: 0;
    }
    .card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 14px;
      flex-wrap: wrap;
    }
    .card-title {
      margin: 0;
      font-size: 14px;
      font-weight: 700;
      letter-spacing: -0.01em;
      color: var(--text);
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .card-sub {
      font-size: 12px;
      color: var(--muted);
    }

    /* Hero asymmetric 62% : 38% */
    .hero-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.62fr) minmax(0, 1fr);
      gap: 16px;
    }
    @media (max-width: 980px) {
      .hero-grid { grid-template-columns: 1fr; }
    }

    .hero-primary {
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 18px;
    }
    .hero-kicker {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }
    .hero-label {
      font-size: 13px;
      font-weight: 600;
      color: var(--text-secondary);
    }
    .hero-number-row {
      display: flex;
      align-items: baseline;
      gap: 12px;
      flex-wrap: wrap;
      margin-top: 6px;
    }
    .hero-number {
      font-size: 42px;
      font-weight: 800;
      line-height: 1.05;
      letter-spacing: -0.03em;
      color: var(--text);
    }
    .hero-number.good { color: var(--good); }
    .hero-number.rose { color: var(--rose); }
    .hero-subline {
      margin-top: 8px;
      font-size: 13px;
      color: var(--muted);
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .hero-subline strong { color: var(--text-secondary); font-weight: 600; }

    .compare-wrap {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .compare-legend {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 12px;
      color: var(--muted);
      gap: 12px;
      flex-wrap: wrap;
    }
    .legend-dot {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .legend-swatch {
      width: 9px;
      height: 9px;
      border-radius: 3px;
      display: inline-block;
    }
    .stack-bar {
      width: 100%;
      height: 14px;
      border-radius: 999px;
      background: var(--surface-2);
      overflow: hidden;
      display: flex;
      border: 1px solid var(--border);
    }
    .stack-seg {
      height: 100%;
      transition: width 0.35s ease;
    }

    .mini-stats {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 10px;
    }
    @media (max-width: 720px) {
      .mini-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    .mini-stat {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 11px 12px;
      min-width: 0;
    }
    .mini-stat .m-label {
      font-size: 11px;
      color: var(--muted);
      font-weight: 600;
      margin-bottom: 4px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .mini-stat .m-val {
      font-size: 17px;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: var(--text);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .mini-stat .m-val.good { color: var(--good); }
    .mini-stat .m-val.blue { color: var(--blue); }
    .mini-stat .m-val.amber { color: var(--amber); }
    .mini-stat .m-val.rose { color: var(--rose); }
    .mini-stat .m-note {
      font-size: 11px;
      color: var(--muted);
      margin-top: 2px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* Right Hero Card */
    .hero-side {
      display: flex;
      flex-direction: column;
      gap: 14px;
      justify-content: space-between;
    }
    .side-block {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 13px;
      padding: 14px 15px;
    }
    .cache-headline {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 10px;
      margin-top: 4px;
      flex-wrap: wrap;
    }
    .cache-big {
      font-size: 32px;
      font-weight: 800;
      letter-spacing: -0.03em;
      line-height: 1.05;
    }
    .cache-big.good { color: var(--good); }
    .cache-big.amber { color: var(--amber); }
    .cache-big.rose { color: var(--rose); }
    .cache-pair {
      font-size: 12px;
      color: var(--muted);
    }
    .cache-pair strong { color: var(--text-secondary); font-weight: 700; }
    .thin-track {
      height: 8px;
      border-radius: 999px;
      background: var(--surface-3);
      overflow: hidden;
      margin: 10px 0 8px;
      position: relative;
    }
    .thin-fill {
      height: 100%;
      border-radius: 999px;
      transition: width 0.35s ease;
    }
    .cache-breakdown {
      font-size: 11.5px;
      color: var(--muted);
      line-height: 1.5;
    }
    .cache-breakdown strong { color: var(--text-secondary); font-weight: 600; }

    .rescue-pair {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
      margin-top: 8px;
    }
    .rescue-box {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
    }
    .rescue-box.highlight {
      background: var(--blue-soft);
      border-color: rgba(37, 99, 235, 0.22);
    }
    .rescue-box .r-label { font-size: 11px; color: var(--muted); font-weight: 600; }
    .rescue-box .r-val { font-size: 22px; font-weight: 800; letter-spacing: -0.02em; margin-top: 2px; }
    .rescue-box .r-sub { font-size: 11px; color: var(--muted); margin-top: 1px; }
    .health-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-top: 10px;
      flex-wrap: wrap;
    }

    /* Row 2 Charts */
    .charts-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 16px;
    }
    @media (max-width: 980px) {
      .charts-grid { grid-template-columns: 1fr; }
    }

    .model-bars { display: flex; flex-direction: column; gap: 13px; }
    .mbar-item { display: flex; flex-direction: column; gap: 5px; }
    .mbar-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 12px;
    }
    .mbar-name-wrap {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      overflow: hidden;
    }
    .mbar-name {
      font-family: var(--font-mono);
      font-size: 12px;
      font-weight: 600;
      color: var(--text);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .mbar-right {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }
    .mbar-track {
      height: 10px;
      border-radius: 999px;
      background: var(--surface-2);
      display: flex;
      overflow: hidden;
      gap: 1px;
    }
    .mbar-seg { height: 100%; border-radius: 3px; }
    .mbar-meta {
      display: flex;
      justify-content: space-between;
      font-size: 11px;
      color: var(--muted);
    }

    /* SVG combo chart */
    .chart-box {
      position: relative;
      width: 100%;
      min-height: 210px;
    }
    .chart-svg {
      width: 100%;
      height: 210px;
      display: block;
      overflow: visible;
    }
    .chart-tooltip {
      position: absolute;
      pointer-events: none;
      background: var(--surface);
      border: 1px solid var(--border-strong);
      box-shadow: var(--shadow-pop);
      border-radius: 10px;
      padding: 8px 10px;
      font-size: 11.5px;
      color: var(--text);
      z-index: 20;
      min-width: 165px;
      opacity: 0;
      transform: translate(-50%, -105%);
      transition: opacity 0.12s ease;
    }
    .chart-tooltip.visible { opacity: 1; }
    .chart-tooltip .tt-date { font-weight: 700; margin-bottom: 4px; color: var(--text); }
    .chart-tooltip .tt-row { display: flex; justify-content: space-between; gap: 12px; color: var(--muted); }
    .chart-tooltip .tt-row strong { color: var(--text); font-weight: 600; }

    .ops-strip {
      display: grid;
      grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
      gap: 16px;
      align-items: center;
      margin-top: 16px;
      padding-top: 14px;
      border-top: 1px solid var(--border);
    }
    @media (max-width: 600px) {
      .ops-strip { grid-template-columns: 1fr; }
    }
    .ops-box {
      display: flex;
      flex-direction: column;
      gap: 8px;
      min-width: 0;
    }
    .pnl-track {
      height: 10px;
      border-radius: 999px;
      background: var(--surface-2);
      overflow: hidden;
      display: flex;
      gap: 1px;
    }
    .gauge-row {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }
    .gauge-meta {
      display: flex;
      flex-direction: column;
      gap: 3px;
      font-size: 12px;
      min-width: 0;
    }
    .gauge-meta .g-title { font-weight: 700; color: var(--text); white-space: nowrap; }
    .gauge-meta .g-sub { font-size: 11px; color: var(--muted); white-space: nowrap; }
    .ops-latency {
      grid-column: 1 / -1;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding-top: 10px;
      border-top: 1px dashed var(--border);
      font-size: 11.5px;
      color: var(--muted);
    }
    .ops-latency strong { color: var(--text-secondary); font-weight: 600; }

    /* Tables */
    .table-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 12px;
      flex-wrap: wrap;
    }
    .filter-pills {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .fpill {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--text-secondary);
      font-family: inherit;
      font-size: 12px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 999px;
      cursor: pointer;
      transition: all 0.14s ease;
    }
    .fpill:hover { border-color: var(--border-strong); color: var(--text); }
    .fpill.active {
      background: var(--text);
      color: var(--surface);
      border-color: var(--text);
    }
    .search-input {
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--text);
      font-family: inherit;
      font-size: 12px;
      padding: 6px 12px;
      border-radius: 999px;
      outline: none;
      min-width: 210px;
      transition: border-color 0.15s ease, background 0.15s ease;
    }
    .search-input:focus {
      border-color: var(--blue);
      background: var(--surface);
    }
    .table-wrap { overflow-x: auto; }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.5px;
    }
    th, td {
      padding: 10px 10px;
      border-bottom: 1px solid var(--border);
      text-align: left;
      white-space: nowrap;
      vertical-align: middle;
    }
    th {
      font-size: 11px;
      font-weight: 700;
      color: var(--muted);
      letter-spacing: 0.02em;
      background: var(--surface-2);
      user-select: none;
    }
    th:first-child { border-top-left-radius: 8px; }
    th:last-child { border-top-right-radius: 8px; }
    th.sortable { cursor: pointer; }
    th.sortable:hover { color: var(--text); }
    th.num, td.num { text-align: right; }
    tbody tr:hover td { background: var(--surface-2); }
    tbody tr:last-child td { border-bottom: 0; }
    .good-text { color: var(--good); }
    .blue-text { color: var(--blue); }
    .amber-text { color: var(--amber); }
    .rose-text { color: var(--rose); }
    .muted-text { color: var(--muted); }
    .mono { font-family: var(--font-mono); font-size: 11.5px; }

    .sid-cell {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .copy-btn {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--muted);
      font-family: inherit;
      font-size: 10.5px;
      padding: 2px 6px;
      border-radius: 6px;
      cursor: pointer;
      transition: all 0.14s ease;
    }
    .copy-btn:hover { color: var(--text); border-color: var(--border-strong); }
    .copy-btn.copied { color: var(--good); border-color: var(--good-solid); background: var(--good-soft); }

    .empty {
      padding: 24px 12px;
      text-align: center;
      color: var(--muted);
      font-size: 12.5px;
    }
    .footer {
      max-width: 1240px;
      margin: 0 auto;
      padding: 0 20px 32px;
      font-size: 11.5px;
      color: var(--muted);
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
    }
  </style>
</head>
<body>
  <div class="topbar-wrap">
    <header class="topbar">
      <div class="brand">
        <span class="brand-icon" aria-hidden="true">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 2L2 7l10 5 10-5-10-5z" />
            <path d="M2 12l10 5 10-5" />
            <path d="M2 17l10 5 10-5" />
          </svg>
        </span>
        <div class="brand-title-group">
          <h1 id="brandTitle">Context Loom 效果看板</h1>
          <span id="qualityPill" class="pill"><span class="dot"></span><span id="qualityText">加载中</span></span>
          <span id="fxPill" class="pill muted-text mono" style="display:none"></span>
        </div>
      </div>

      <div class="controls">
        <div class="seg" id="windowTabs" aria-label="时间范围">
          <button data-since="24h">24小时</button>
          <button data-since="7d" class="active">7天</button>
          <button data-since="30d">30天</button>
          <button data-since="all">全部</button>
        </div>
        <div class="seg" id="currencyTabs" aria-label="币种">
          <button data-currency="cny" class="active">¥</button>
          <button data-currency="usd">$</button>
          <button data-currency="both">双币</button>
        </div>
        <div class="seg" id="langTabs" aria-label="语言">
          <button data-lang="zh" class="active">中文</button>
          <button data-lang="en">EN</button>
        </div>
        <button class="icon-btn" id="themeBtn" title="切换浅色/深色主题" aria-label="切换主题"></button>
        <button class="icon-btn" id="refreshBtn" title="刷新数据" aria-label="刷新数据">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 12a9 9 0 1 1-2.64-6.36" />
            <path d="M21 3v6h-6" />
          </svg>
        </button>
      </div>
    </header>
  </div>

  <main class="container">
    <div id="notesBox"></div>

    <!-- Hero asymmetric 62% : 38% -->
    <section class="hero-grid">
      <div class="card hero-primary" id="heroLeft"></div>
      <div class="card hero-side" id="heroRight"></div>
    </section>

    <!-- Row 2: Visual Charts -->
    <section class="charts-grid">
      <div class="card">
        <div class="card-head">
          <h2 class="card-title" id="modelChartTitle">各模型省钱与缓存对比</h2>
          <span class="card-sub" id="modelChartSub"></span>
        </div>
        <div class="model-bars" id="modelChartBody"></div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2 class="card-title" id="trendChartTitle">每日缓存命中率 &amp; 净省趋势</h2>
          <div class="card-sub" id="trendLegend" style="display:flex;gap:12px;align-items:center;flex-wrap:wrap"></div>
        </div>
        <div class="chart-box" id="trendChartWrap"></div>
        <div class="ops-strip" id="opsStrip"></div>
      </div>
    </section>

    <!-- Row 3: By-Model Detailed Table -->
    <section class="card">
      <div class="card-head">
        <h2 class="card-title" id="modelTableTitle">按模型费用与缓存明细</h2>
        <span class="card-sub mono" id="pricingMeta"></span>
      </div>
      <div class="table-wrap" id="modelTableWrap"></div>
    </section>

    <!-- Row 4: Interactive Sessions Table -->
    <section class="card">
      <div class="card-head">
        <h2 class="card-title" id="sessionTableTitle">会话明细排行</h2>
        <span class="card-sub" id="sessionCountMeta"></span>
      </div>
      <div class="table-toolbar">
        <div class="filter-pills" id="sessionFilters"></div>
        <input type="search" class="search-input" id="sessionSearch" placeholder="搜索会话 ID 或模型..." />
      </div>
      <div class="table-wrap" id="sessionTableWrap"></div>
    </section>
  </main>

  <footer class="footer">
    <span id="footerFormula"></span>
    <span id="footerTime"></span>
  </footer>

  <script>
    (function () {
      const SVG_NS = ['http:', '', 'www.w3.org', '2000', 'svg'].join('/');

      const I18N = {
        zh: {
          pageTitle: 'Context Loom 效果看板',
          brandTitle: 'Context Loom 效果看板',
          w24h: '24小时', w7d: '7天', w30d: '30天', wall: '全部',
          currCny: '¥', currUsd: '$', currBoth: '双币',
          exact: '实时精确采集',
          legacy: '历史数据估算',
          mixed: '混合数据口径',
          loading: '加载中',
          themeTip: '切换浅色 / 深色主题',
          refreshTip: '刷新数据',
          legacyNote: '当前窗口暂无新版逐轮实测记录，净省与缓存指标按历史缓存事件与归档账本估算（已自动去除重叠双算）。',
          mixedNote: '当前窗口混合了实时精确采集与历史数据估算，新会话已按新版逐轮口径记录。',
          netSavedTitle: '真实净省金额',
          netSavedPill: (pct) => '净省 ' + pct,
          baselineLabel: '裸奔预计花费',
          actualLabel: '实际花费',
          grossSaved: '压缩毛省',
          tierAvoid: '避开超长翻倍',
          repayPenalty: '破缓存罚金',
          equivNote: (tok) => tok + ' 等价 tok',
          cachedNote: (tok) => tok + ' 命中 tok',
          archivedNote: (n) => Number(n || 0).toLocaleString('en-US') + ' 条已归档',
          cachePairLabel: '总命中 / 热命中',
          cacheHealthTitle: '缓存健康',
          warmHitLabel: '热缓存命中率（去冷启动）',
          globalHitLabel: '缓存命中率',
          hitReqLabel: '热请求命中',
          cacheMissBreak: (p, u, c) => '主动破缓存 ' + p + ' 次 · 上游过期 ' + u + ' 次 · 冷启动 ' + c + ' 次',
          rescueTitle: '防失忆与原生大压缩拯救',
          avoidedBadge: (n) => '挡掉原生大压缩 ' + n + ' 次',
          rescuedLabel: '越过原生大压缩捞回',
          inWindowLabel: '窗口内普通回溯',
          rereadHealthy: '卸载后重复重读 0 次（健康）',
          rereadAlert: (n) => '卸载后重复重读 ' + n + ' 次',
          hostSumBadge: (n) => '原生大压缩 ' + n + ' 次',
          collectingHint: '新版代理实时采集中，历史估算期暂无逐次回溯标记',
          modelChartTitle: '各模型省钱与缓存对比',
          modelChartSub: (n) => n + ' 个模型 · 悬停查看比例',
          trendChartTitle: '每日缓存命中率 & 净省趋势',
          trendBarLegend: '每日净省',
          trendLineLegend: '热缓存命中率',
          sessionPnlTitle: '会话盈亏分布',
          pnlProfit: (n) => '盈利 ' + n,
          pnlNeg: (n) => '破缓存倒亏 ' + n,
          pnlInactive: (n) => '未触发 ' + n,
          nudgeTitle: '提醒采纳率',
          nudgeSub: (h, t, lag) => h + '/' + t + ' 次 · 平均 ' + lag + ' 轮',
          directClean: '直达清理率',
          latencyLabel: '代理耗时 P50 / P95',
          ftoLabel: (n, tok) => '首次直存 ' + n + ' 条（省 ' + tok + ' tok · 零破前缀）',
          modelTableTitle: '按模型费用与缓存明细',
          colModel: '模型',
          colPrice: '单价 ($/1M)',
          colSessReq: '会话 / 请求',
          colHitWarm: '缓存命中 / 热命中',
          colActual: '实际花费',
          colGross: '压缩毛省',
          colTier: '避开超长翻倍',
          colRepay: '破缓存罚金',
          colNet: '真实净省',
          colNetRate: '净省率',
          tierBadge: '>272K 翻倍',
          unpriced: '未定价',
          sessionTableTitle: '会话明细排行',
          sessionSearchPlaceholder: '搜索会话 ID 或模型...',
          fAll: '全部',
          fProfit: '盈利',
          fNeg: '破缓存倒亏',
          fLowCache: '低缓存命中(<75%)',
          fAmnesia: '疑似失忆',
          colSession: '会话 ID',
          colAgentModel: '客户端 / 模型',
          colStatus: '状态',
          colReqs: '请求数',
          colHit: '总命中 / 热命中',
          colRecentWarm: '近5轮热命中',
          colRecall: '捞回 / 普通',
          colReread: '重复重读',
          colUpdated: '最近活跃',
          stProfit: '盈利',
          stNeg: '破缓存倒亏',
          stNeutral: '持平',
          stInactive: '未压缩',
          copy: '复制',
          copied: '已复制',
          noData: '当前时间窗口暂无数据',
          noMatch: '没有符合筛选条件的会话',
          reqsSuffix: ' 次请求',
          sessSuffix: ' 个会话',
          tokUnit: 'tok',
          pricingMeta: (p, t) => '已定价 ' + p + '/' + t + ' 会话',
          footerFormula: '真实净省金额 = 压缩毛省 + 避开超长翻倍 − 主动破缓存罚金（上游 TTL 过期不计罚金）',
          footerUpdated: (t) => '更新于 ' + t,
          loadError: (msg) => '加载报告失败：' + msg,
          ttReqs: '请求数',
          ttWarm: '热缓存命中率',
          ttHit: '总缓存命中率',
          ttNet: '净省金额',
          ttActual: '实际花费',
          ttRecalls: '越界捞回 / 重读',
          singleDayNote: '当前仅有 1 天数据，多日积累后自动展开折线',
        },
        en: {
          pageTitle: 'Context Loom Dashboard',
          brandTitle: 'Context Loom Dashboard',
          w24h: '24h', w7d: '7d', w30d: '30d', wall: 'All',
          currCny: '¥', currUsd: '$', currBoth: 'Both',
          exact: 'Exact live capture',
          legacy: 'Legacy estimate',
          mixed: 'Mixed sources',
          loading: 'Loading',
          themeTip: 'Toggle light / dark theme',
          refreshTip: 'Refresh',
          legacyNote: 'No turn_metrics rows in this window; savings and cache metrics are estimated from legacy cache events and archived observations/blocks (overlap deduplicated).',
          mixedNote: 'Mixed data sources: new sessions use exact turn_metrics while older sessions fall back to legacy estimates.',
          netSavedTitle: 'Net Money Saved',
          netSavedPill: (pct) => 'Net ' + pct,
          baselineLabel: 'Baseline bill',
          actualLabel: 'Actual bill',
          grossSaved: 'Gross savings',
          tierAvoid: 'Tier avoidance',
          repayPenalty: 'Repay penalty',
          equivNote: (tok) => tok + ' equiv',
          cachedNote: (tok) => tok + ' cached',
          archivedNote: (n) => Number(n || 0).toLocaleString('en-US') + ' archived',
          cachePairLabel: 'Global / Warm hit',
          cacheHealthTitle: 'Cache Health',
          warmHitLabel: 'Warm Cache Hit Rate (excl. cold)',
          globalHitLabel: 'Cache Hit Rate',
          hitReqLabel: 'Warm req hits',
          cacheMissBreak: (p, u, c) => 'Proactive ' + p + ' · Upstream TTL ' + u + ' · Cold start ' + c,
          rescueTitle: 'Memory & Compaction Rescue',
          avoidedBadge: (n) => n + ' native compactions avoided',
          rescuedLabel: 'Rescued Past Compaction',
          inWindowLabel: 'In-Window Recalls',
          rereadHealthy: '0 redundant rereads (healthy)',
          rereadAlert: (n) => n + ' redundant rereads',
          hostSumBadge: (n) => n + ' host summaries',
          collectingHint: 'Live capture active; legacy rows have no per-restore recall markers',
          modelChartTitle: 'Savings & Cache by Model',
          modelChartSub: (n) => n + ' models · proportional split',
          trendChartTitle: 'Daily Warm Cache Hit & Net Savings',
          trendBarLegend: 'Net saved',
          trendLineLegend: 'Warm hit %',
          sessionPnlTitle: 'Session ROI Mix',
          pnlProfit: (n) => 'Profitable ' + n,
          pnlNeg: (n) => 'Negative ' + n,
          pnlInactive: (n) => 'Inactive ' + n,
          nudgeTitle: 'Nudge Harvest',
          nudgeSub: (h, t, lag) => h + '/' + t + ' · avg ' + lag + 't',
          directClean: 'Direct cleanup',
          latencyLabel: 'Proxy P50 / P95',
          ftoLabel: (n, tok) => 'First-time offload ' + n + ' (' + tok + ' tok · 0 repay)',
          modelTableTitle: 'By-Model Cost & Cache Breakdown',
          colModel: 'Model',
          colPrice: 'Unit Price ($/1M)',
          colSessReq: 'Sessions / Reqs',
          colHitWarm: 'Hit / Warm %',
          colActual: 'Actual',
          colGross: 'Gross',
          colTier: 'Tier Avoid',
          colRepay: 'Repay',
          colNet: 'Net Saved',
          colNetRate: 'Net %',
          tierBadge: '>272K 2x',
          unpriced: 'Unpriced',
          sessionTableTitle: 'Session Leaderboard',
          sessionSearchPlaceholder: 'Search session ID or model...',
          fAll: 'All',
          fProfit: 'Profitable',
          fNeg: 'Negative ROI',
          fLowCache: 'Low Cache (<75%)',
          fAmnesia: 'Amnesia',
          colSession: 'Session ID',
          colAgentModel: 'Agent / Model',
          colStatus: 'Status',
          colReqs: 'Reqs',
          colHit: 'Hit / Warm %',
          colRecentWarm: 'Last 5 Warm',
          colRecall: 'Rescued / In-Win',
          colReread: 'Rereads',
          colUpdated: 'Last Active',
          stProfit: 'Profitable',
          stNeg: 'Negative ROI',
          stNeutral: 'Neutral',
          stInactive: 'Inactive',
          copy: 'Copy',
          copied: 'Copied',
          noData: 'No data in selected window.',
          noMatch: 'No sessions match the current filter.',
          reqsSuffix: ' reqs',
          sessSuffix: ' sessions',
          tokUnit: 'tok',
          pricingMeta: (p, t) => 'Priced ' + p + '/' + t + ' sessions',
          footerFormula: 'Net saved = Gross savings + Tier avoidance − Proactive prefix-repay penalty (upstream TTL misses = $0 penalty).',
          footerUpdated: (t) => 'Updated ' + t,
          loadError: (msg) => 'Failed to load report: ' + msg,
          ttReqs: 'Requests',
          ttWarm: 'Warm Hit %',
          ttHit: 'Global Hit %',
          ttNet: 'Net Saved',
          ttActual: 'Actual',
          ttRecalls: 'Rescued / Reread',
          singleDayNote: 'Only 1 day in window; trend line expands automatically over multiple days',
        },
      };

      const lsGet = (k, fb) => {
        try { return localStorage.getItem(k) || fb; } catch { return fb; }
      };
      const lsSet = (k, v) => {
        try { localStorage.setItem(k, v); } catch {}
      };

      let lang = lsGet('loom_dash_lang', 'zh') === 'en' ? 'en' : 'zh';
      let currency = lsGet('loom_dash_currency', 'cny');
      if (currency !== 'cny' && currency !== 'usd' && currency !== 'both') currency = 'cny';
      let since = '7d';
      let sessionFilter = 'all';
      let sessionQuery = '';
      let sortKey = 'netSavedUsd';
      let sortDir = 'desc';
      let lastReport = null;

      function applyStoredTheme() {
        const saved = lsGet('loom_dash_theme', '');
        if (saved === 'dark' || saved === 'light') {
          document.documentElement.setAttribute('data-theme', saved);
        } else {
          document.documentElement.removeAttribute('data-theme');
        }
        renderThemeIcon();
      }

      function isDarkMode() {
        const t = document.documentElement.getAttribute('data-theme');
        if (t === 'dark') return true;
        if (t === 'light') return false;
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
      }

      function renderThemeIcon() {
        const btn = document.getElementById('themeBtn');
        if (!btn) return;
        clear(btn);
        const dark = isDarkMode();
        const svg = svgEl('svg', { width: '15', height: '15', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
        if (dark) {
          svg.appendChild(svgEl('circle', { cx: '12', cy: '12', r: '4' }));
          ['M12 2v2', 'M12 20v2', 'M4.93 4.93l1.41 1.41', 'M17.66 17.66l1.41 1.41', 'M2 12h2', 'M20 12h2', 'M6.34 17.66l-1.41 1.41', 'M19.07 4.93l-1.41 1.41'].forEach((d) => {
            svg.appendChild(svgEl('path', { d }));
          });
        } else {
          svg.appendChild(svgEl('path', { d: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z' }));
        }
        btn.appendChild(svg);
      }

      function t() { return I18N[lang]; }

      function el(tag, attrs, children) {
        const node = document.createElement(tag);
        if (attrs) {
          for (const [k, v] of Object.entries(attrs)) {
            if (v === undefined || v === null || v === false) continue;
            if (k === 'className') node.className = v;
            else if (k === 'text') node.textContent = String(v);
            else if (k === 'style' && typeof v === 'string') node.setAttribute('style', v);
            else node.setAttribute(k, String(v));
          }
        }
        if (Array.isArray(children)) {
          for (const c of children) if (c) node.appendChild(c);
        }
        return node;
      }

      function svgEl(tag, attrs, children) {
        const node = document.createElementNS(SVG_NS, tag);
        if (attrs) {
          for (const [k, v] of Object.entries(attrs)) {
            if (v === undefined || v === null) continue;
            node.setAttribute(k, String(v));
          }
        }
        if (Array.isArray(children)) {
          for (const c of children) if (c) node.appendChild(c);
        }
        return node;
      }

      function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

      function fmtNum(n, maxFrac) {
        const v = Number(n || 0);
        return v.toLocaleString('en-US', { minimumFractionDigits: maxFrac, maximumFractionDigits: maxFrac });
      }

      function fmtTok(n) {
        const v = Number(n || 0);
        const abs = Math.abs(v);
        if (abs >= 1e6) return (v / 1e6).toFixed(2) + 'M';
        if (abs >= 1e3) return (v / 1e3).toFixed(1) + 'K';
        return String(Math.round(v));
      }

      function fmtSignedTok(n) {
        const v = Number(n || 0);
        if (v > 0) return '+' + fmtTok(v);
        if (v < 0) return '-' + fmtTok(Math.abs(v));
        return '0';
      }

      function fmtPct(v) { return (Number(v || 0) * 100).toFixed(1) + '%'; }

      function formatSingleCurrency(absVal, sym) {
        if (absVal >= 100) return sym + fmtNum(absVal, 2);
        if (absVal >= 1) return sym + fmtNum(absVal, 2);
        if (absVal >= 0.01) return sym + absVal.toFixed(3);
        if (absVal === 0) return sym + '0.00';
        return sym + absVal.toFixed(4);
      }

      function fmtMoney(usd, fxRate, signed, forceMode) {
        const mode = forceMode || currency;
        const val = Number(usd || 0);
        const sign = signed ? (val > 0 ? '+' : val < 0 ? '-' : '') : (val < 0 ? '-' : '');
        const absUsd = Math.abs(val);
        const absCny = absUsd * Number(fxRate || 7);
        const u = sign + formatSingleCurrency(absUsd, '$');
        const c = sign + formatSingleCurrency(absCny, '¥');
        if (mode === 'usd') return u;
        if (mode === 'cny') return c;
        return c + ' (' + u + ')';
      }

      function fmtAltMoney(usd, fxRate, signed) {
        if (currency === 'cny') return fmtMoney(usd, fxRate, signed, 'usd');
        if (currency === 'usd') return fmtMoney(usd, fxRate, signed, 'cny');
        return '';
      }

      function hitColorClass(rate) {
        if (rate >= 0.85) return 'good';
        if (rate >= 0.70) return 'amber';
        return 'rose';
      }

      function hitColorVar(rate) {
        if (rate >= 0.85) return '--good-solid';
        if (rate >= 0.70) return '--amber-solid';
        return '--rose-solid';
      }

      function fmtRelativeTime(ts) {
        if (!ts) return '—';
        const diff = Math.max(0, Date.now() - ts);
        const mins = Math.floor(diff / 60000);
        if (mins < 1) return lang === 'zh' ? '刚刚' : 'just now';
        if (mins < 60) return lang === 'zh' ? mins + '分钟前' : mins + 'm ago';
        const hrs = Math.floor(mins / 60);
        if (hrs < 24) return lang === 'zh' ? hrs + '小时前' : hrs + 'h ago';
        const days = Math.floor(hrs / 24);
        return lang === 'zh' ? days + '天前' : days + 'd ago';
      }

      function syncControlLabels() {
        const tr = t();
        document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
        document.title = tr.pageTitle;
        document.getElementById('brandTitle').textContent = tr.brandTitle;
        document.getElementById('themeBtn').setAttribute('title', tr.themeTip);
        document.getElementById('refreshBtn').setAttribute('title', tr.refreshTip);
        document.getElementById('modelChartTitle').textContent = tr.modelChartTitle;
        document.getElementById('trendChartTitle').textContent = tr.trendChartTitle;
        document.getElementById('modelTableTitle').textContent = tr.modelTableTitle;
        document.getElementById('sessionTableTitle').textContent = tr.sessionTableTitle;
        document.getElementById('sessionSearch').setAttribute('placeholder', tr.sessionSearchPlaceholder);
        document.getElementById('footerFormula').textContent = tr.footerFormula;

        const wMap = { '24h': tr.w24h, '7d': tr.w7d, '30d': tr.w30d, 'all': tr.wall };
        document.querySelectorAll('#windowTabs button').forEach((b) => {
          const k = b.getAttribute('data-since');
          if (wMap[k]) b.textContent = wMap[k];
          b.classList.toggle('active', k === since);
        });
        const cMap = { cny: tr.currCny, usd: tr.currUsd, both: tr.currBoth };
        document.querySelectorAll('#currencyTabs button').forEach((b) => {
          const k = b.getAttribute('data-currency');
          if (cMap[k]) b.textContent = cMap[k];
          b.classList.toggle('active', k === currency);
        });
        document.querySelectorAll('#langTabs button').forEach((b) => {
          b.classList.toggle('active', b.getAttribute('data-lang') === lang);
        });
      }

      function renderHero(report) {
        const tr = t();
        const e = report.economics;
        const c = report.cost || {};
        const m = report.memory;
        const ch = report.cacheHealth || {
          cacheHitRate: e.hitRate || 0,
          warmCacheHitRate: e.warmCacheHitRate || e.hitRate || 0,
          cacheHitRequestRate: e.cacheHitRequestRate || 0,
          warmRequestCount: e.warmRequestCount || 0,
          hitRequestCount: e.hitRequestCount || 0,
          coldStartCount: e.coldStartCount || 0,
          coldStartTokens: e.coldStartTokens || 0,
          proactiveRepayCount: e.proactiveRepayCount || 0,
          proactiveRepayTokens: e.proactiveRepayTokens || 0,
          upstreamMissCount: e.upstreamMissCount || 0,
          upstreamRepayTokens: e.upstreamRepayTokens || 0,
        };
        const fxRate = (report.pricing && report.pricing.fx && report.pricing.fx.usdToCny) || 7;

        // Left hero card
        const left = document.getElementById('heroLeft');
        clear(left);

        const netUsd = Number(c.netSavedUsd || 0);
        const actualUsd = Number(c.actualTotalUsd || 0);
        const baselineUsd = Number(c.baselineTotalUsd || 0);
        const grossUsd = Number(c.grossSavedUsd || 0);
        const tierUsd = Number(c.tierAvoidanceUsd || 0);
        const repayUsd = Number(c.repayPenaltyUsd || 0);
        const netCls = netUsd > 0 ? 'good' : netUsd < 0 ? 'rose' : '';

        const topWrap = el('div');
        topWrap.appendChild(el('div', { className: 'hero-kicker' }, [
          el('span', { className: 'hero-label', text: tr.netSavedTitle }),
          el('span', { className: 'pill ' + (netUsd >= 0 ? 'good' : 'rose') }, [
            el('span', { className: 'dot' }),
            el('span', { text: tr.netSavedPill(fmtPct(c.netSavingsRate || 0)) }),
          ]),
        ]));
        topWrap.appendChild(el('div', { className: 'hero-number-row' }, [
          el('div', { className: 'hero-number ' + netCls, text: fmtMoney(netUsd, fxRate, true) }),
          currency !== 'both' ? el('span', { className: 'pill muted-text', text: fmtAltMoney(netUsd, fxRate, true) }) : null,
        ]));
        topWrap.appendChild(el('div', { className: 'hero-subline' }, [
          el('span', { text: tr.baselineLabel + ' ' }),
          el('strong', { text: fmtMoney(baselineUsd, fxRate, false) }),
          el('span', { text: '→' }),
          el('span', { text: tr.actualLabel + ' ' }),
          el('strong', { text: fmtMoney(actualUsd, fxRate, false) }),
          el('span', { className: 'muted-text', text: '· ' + report.sessionCount + tr.sessSuffix + ' / ' + e.totalRequests + tr.reqsSuffix }),
        ]));
        left.appendChild(topWrap);

        // Stacked horizontal bar
        const denom = Math.max(0.0001, actualUsd + Math.max(0, netUsd));
        const actualPct = Math.max(0, Math.min(100, (actualUsd / denom) * 100));
        const savedPct = Math.max(0, 100 - actualPct);
        const compare = el('div', { className: 'compare-wrap' });
        const bar = el('div', { className: 'stack-bar' });
        const segActual = el('div', { className: 'stack-seg' });
        segActual.style.width = actualPct.toFixed(1) + '%';
        segActual.style.background = 'var(--slate-bar)';
        const segSaved = el('div', { className: 'stack-seg' });
        segSaved.style.width = savedPct.toFixed(1) + '%';
        segSaved.style.background = netUsd >= 0 ? 'var(--good-solid)' : 'var(--rose-solid)';
        bar.appendChild(segActual);
        bar.appendChild(segSaved);
        compare.appendChild(bar);
        compare.appendChild(el('div', { className: 'compare-legend' }, [
          el('span', { className: 'legend-dot' }, [
            el('span', { className: 'legend-swatch', style: 'background:var(--slate-bar)' }),
            el('span', { text: tr.actualLabel + ' ' + fmtMoney(actualUsd, fxRate, false) + ' (' + actualPct.toFixed(1) + '%)' }),
          ]),
          el('span', { className: 'legend-dot' }, [
            el('span', { className: 'legend-swatch', style: 'background:var(--good-solid)' }),
            el('span', { text: tr.netSavedTitle + ' ' + fmtMoney(netUsd, fxRate, true) + ' (' + savedPct.toFixed(1) + '%)' }),
          ]),
        ]));
        left.appendChild(compare);

        // 4 mini stats
        const minis = el('div', { className: 'mini-stats' });
        minis.appendChild(el('div', { className: 'mini-stat' }, [
          el('div', { className: 'm-label', text: tr.grossSaved }),
          el('div', { className: 'm-val good', text: fmtMoney(grossUsd, fxRate, true) }),
          el('div', { className: 'm-note', text: tr.equivNote(fmtTok(e.grossSavedEquivTokens)) }),
        ]));
        minis.appendChild(el('div', { className: 'mini-stat' }, [
          el('div', { className: 'm-label', text: tr.tierAvoid }),
          el('div', { className: 'm-val blue', text: tierUsd > 0 ? fmtMoney(tierUsd, fxRate, true) : fmtMoney(0, fxRate, false) }),
          el('div', { className: 'm-note', text: tr.tierBadge }),
        ]));
        minis.appendChild(el('div', { className: 'mini-stat' }, [
          el('div', { className: 'm-label', text: tr.repayPenalty }),
          el('div', { className: 'm-val ' + (repayUsd > 0 ? 'amber' : ''), text: repayUsd > 0 ? '-' + fmtMoney(repayUsd, fxRate, false) : fmtMoney(0, fxRate, false) }),
          el('div', { className: 'm-note', text: fmtTok(e.proactiveRepayTokens) + ' tok' }),
        ]));
        minis.appendChild(el('div', { className: 'mini-stat' }, [
          el('div', { className: 'm-label', text: tr.cachePairLabel }),
          el('div', { className: 'm-val ' + hitColorClass(ch.warmCacheHitRate), text: fmtPct(ch.cacheHitRate) + ' / ' + fmtPct(ch.warmCacheHitRate) }),
          el('div', { className: 'm-note', text: tr.cachedNote(fmtTok(e.totalCachedTokens)) }),
        ]));
        left.appendChild(minis);

        // Right hero card
        const right = document.getElementById('heroRight');
        clear(right);

        const cacheBlock = el('div', { className: 'side-block' });
        cacheBlock.appendChild(el('div', { className: 'hero-kicker' }, [
          el('span', { className: 'card-title', style: 'font-size:13px', text: tr.cacheHealthTitle }),
          el('span', { className: 'pill ' + hitColorClass(ch.warmCacheHitRate), text: tr.hitReqLabel + ' ' + fmtPct(ch.cacheHitRequestRate) }),
        ]));
        cacheBlock.appendChild(el('div', { className: 'cache-headline' }, [
          el('div', { className: 'cache-big ' + hitColorClass(ch.warmCacheHitRate), text: fmtPct(ch.warmCacheHitRate) }),
          el('div', { className: 'cache-pair' }, [
            el('span', { text: tr.globalHitLabel + ' ' }),
            el('strong', { text: fmtPct(ch.cacheHitRate) }),
          ]),
        ]));
        cacheBlock.appendChild(el('div', { className: 'card-sub', style: 'margin-top:2px', text: tr.warmHitLabel }));
        const track = el('div', { className: 'thin-track' });
        const fill = el('div', { className: 'thin-fill' });
        fill.style.width = Math.max(0, Math.min(100, ch.warmCacheHitRate * 100)).toFixed(1) + '%';
        fill.style.background = 'var(' + hitColorVar(ch.warmCacheHitRate) + ')';
        track.appendChild(fill);
        cacheBlock.appendChild(track);
        cacheBlock.appendChild(el('div', {
          className: 'cache-breakdown',
          text: tr.cacheMissBreak(ch.proactiveRepayCount, ch.upstreamMissCount, ch.coldStartCount),
        }));
        right.appendChild(cacheBlock);

        // Memory / Rescue block
        const memBlock = el('div', { className: 'side-block' });
        memBlock.appendChild(el('div', { className: 'hero-kicker' }, [
          el('span', { className: 'card-title', style: 'font-size:13px', text: tr.rescueTitle }),
          el('span', { className: 'pill blue', text: tr.avoidedBadge(m.estimatedNativeCompactionsAvoided) }),
        ]));
        const pair = el('div', { className: 'rescue-pair' });
        pair.appendChild(el('div', { className: 'rescue-box highlight' }, [
          el('div', { className: 'r-label', text: tr.rescuedLabel }),
          el('div', { className: 'r-val blue-text', text: String(m.rescuedRecallCount) }),
          el('div', { className: 'r-sub', text: fmtTok(m.rescuedRecallTokens) + ' ' + tr.tokUnit }),
        ]));
        pair.appendChild(el('div', { className: 'rescue-box' }, [
          el('div', { className: 'r-label', text: tr.inWindowLabel }),
          el('div', { className: 'r-val', text: String(m.inWindowRecallCount) }),
          el('div', { className: 'r-sub', text: tr.archivedNote(m.totalArchivedCount) }),
        ]));
        memBlock.appendChild(pair);

        const healthRow = el('div', { className: 'health-row' });
        healthRow.appendChild(el('span', {
          className: 'pill ' + (m.redundantRereadCount === 0 ? 'good' : 'rose'),
        }, [
          el('span', { className: 'dot' }),
          el('span', { text: m.redundantRereadCount === 0 ? tr.rereadHealthy : tr.rereadAlert(m.redundantRereadCount) }),
        ]));
        if (m.hostSummaryCount > 0) {
          healthRow.appendChild(el('span', { className: 'pill amber', text: tr.hostSumBadge(m.hostSummaryCount) }));
        }
        memBlock.appendChild(healthRow);

        if (report.dataQuality === 'estimated_legacy' && m.rescuedRecallCount === 0 && m.inWindowRecallCount === 0) {
          memBlock.appendChild(el('div', {
            className: 'card-sub',
            style: 'margin-top:8px;font-size:11px',
            text: tr.collectingHint,
          }));
        }
        right.appendChild(memBlock);
      }

      function renderModelChart(report) {
        const tr = t();
        const body = document.getElementById('modelChartBody');
        clear(body);
        const rows = report.byModel || [];
        const fxRate = (report.pricing && report.pricing.fx && report.pricing.fx.usdToCny) || 7;
        document.getElementById('modelChartSub').textContent = tr.modelChartSub(rows.length);

        if (rows.length === 0) {
          body.appendChild(el('div', { className: 'empty', text: tr.noData }));
          return;
        }
        const maxTotal = Math.max(
          0.0001,
          ...rows.map((g) => Math.max(0, g.actualTotalUsd) + Math.max(0, g.netSavedUsd) + Math.max(0, g.repayPenaltyUsd)),
        );

        for (const g of rows.slice(0, 7)) {
          const item = el('div', { className: 'mbar-item' });
          const warmRate = g.warmCacheHitRate !== undefined ? g.warmCacheHitRate : g.hitRate;
          const top = el('div', { className: 'mbar-top' }, [
            el('div', { className: 'mbar-name-wrap' }, [
              el('span', { className: 'mbar-name', text: g.key, title: g.key }),
              g.priceLabel && g.priced ? el('span', { className: 'pill muted-text mono', style: 'font-size:10px;padding:1px 6px', text: g.priceLabel.split(' · ')[0] }) : null,
            ]),
            el('div', { className: 'mbar-right' }, [
              el('span', { className: 'pill ' + hitColorClass(warmRate), style: 'font-size:10.5px;padding:1px 7px', text: fmtPct(warmRate) }),
              el('strong', {
                className: g.priced && g.netSavedUsd > 0 ? 'good-text' : g.priced && g.netSavedUsd < 0 ? 'rose-text' : 'muted-text',
                text: g.priced ? fmtMoney(g.netSavedUsd, fxRate, true) : tr.unpriced,
              }),
            ]),
          ]);
          item.appendChild(top);

          const track = el('div', { className: 'mbar-track' });
          if (g.priced) {
            const netPos = Math.max(0, g.netSavedUsd);
            const act = Math.max(0, g.actualTotalUsd);
            const rep = Math.max(0, g.repayPenaltyUsd);
            if (netPos > 0) {
              const s = el('div', { className: 'mbar-seg' });
              s.style.width = ((netPos / maxTotal) * 100).toFixed(2) + '%';
              s.style.background = 'var(--good-solid)';
              track.appendChild(s);
            }
            if (act > 0) {
              const s = el('div', { className: 'mbar-seg' });
              s.style.width = ((act / maxTotal) * 100).toFixed(2) + '%';
              s.style.background = 'var(--slate-bar)';
              track.appendChild(s);
            }
            if (rep > 0) {
              const s = el('div', { className: 'mbar-seg' });
              s.style.width = ((rep / maxTotal) * 100).toFixed(2) + '%';
              s.style.background = 'var(--amber-solid)';
              track.appendChild(s);
            }
          }
          item.appendChild(track);
          item.appendChild(el('div', { className: 'mbar-meta' }, [
            el('span', { text: g.sessionCount + tr.sessSuffix + ' · ' + g.totalRequests + tr.reqsSuffix }),
            el('span', { text: g.priced ? tr.actualLabel + ' ' + fmtMoney(g.actualTotalUsd, fxRate, false) : '' }),
          ]));
          body.appendChild(item);
        }
      }

      function renderTrendChart(report) {
        const tr = t();
        const fxRate = (report.pricing && report.pricing.fx && report.pricing.fx.usdToCny) || 7;
        const wrap = document.getElementById('trendChartWrap');
        const legend = document.getElementById('trendLegend');
        clear(wrap);
        clear(legend);

        legend.appendChild(el('span', { className: 'legend-dot' }, [
          el('span', { className: 'legend-swatch', style: 'background:var(--good-solid)' }),
          el('span', { text: tr.trendBarLegend }),
        ]));
        legend.appendChild(el('span', { className: 'legend-dot' }, [
          el('span', { className: 'legend-swatch', style: 'background:var(--blue);border-radius:999px' }),
          el('span', { text: tr.trendLineLegend }),
        ]));

        const days = report.dailyTrend || [];
        if (days.length === 0) {
          wrap.appendChild(el('div', { className: 'empty', text: tr.noData }));
        } else {
          const W = 520;
          const H = 205;
          const padL = 40;
          const padR = 44;
          const padT = 16;
          const padB = 30;
          const plotW = W - padL - padR;
          const plotH = H - padT - padB;

          const maxAbsMoney = Math.max(
            0.01,
            ...days.map((d) => Math.abs(Number(d.netSavedUsd || 0))),
          );

          const svg = svgEl('svg', { class: 'chart-svg', viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'xMidYMid meet' });

          // Horizontal gridlines + right axis % labels
          [0, 0.5, 1].forEach((frac) => {
            const y = padT + plotH * (1 - frac);
            svg.appendChild(svgEl('line', {
              x1: padL, y1: y, x2: W - padR, y2: y,
              stroke: 'var(--grid-line)', 'stroke-width': '1',
            }));
            svg.appendChild(svgEl('text', {
              x: W - padR + 6, y: y + 3.5, fill: 'var(--muted)', 'font-size': '10',
            })).textContent = Math.round(frac * 100) + '%';
          });

          // Left axis max money label
          const leftTopLbl = svgEl('text', { x: padL - 6, y: padT + 4, fill: 'var(--muted)', 'font-size': '10', 'text-anchor': 'end' });
          const displayMoneyVal = currency === 'usd' ? maxAbsMoney : maxAbsMoney * fxRate;
          leftTopLbl.textContent = (currency === 'usd' ? '$' : '¥') + (displayMoneyVal >= 100 ? Math.round(displayMoneyVal) : displayMoneyVal.toFixed(1));
          svg.appendChild(leftTopLbl);
          const leftBotLbl = svgEl('text', { x: padL - 6, y: padT + plotH + 3, fill: 'var(--muted)', 'font-size': '10', 'text-anchor': 'end' });
          leftBotLbl.textContent = '0';
          svg.appendChild(leftBotLbl);

          const step = plotW / Math.max(1, days.length);
          const barW = Math.min(34, Math.max(10, step * 0.48));
          const points = [];

          const tooltip = el('div', { className: 'chart-tooltip' });

          days.forEach((d, idx) => {
            const cx = padL + step * idx + step / 2;
            const net = Number(d.netSavedUsd || 0);
            const barH = Math.max(2, (Math.abs(net) / maxAbsMoney) * (plotH * 0.85));
            const by = padT + plotH - barH;
            const barColor = net >= 0 ? 'var(--good-solid)' : 'var(--rose-solid)';
            svg.appendChild(svgEl('rect', {
              x: cx - barW / 2,
              y: by,
              width: barW,
              height: barH,
              rx: 4,
              fill: barColor,
              opacity: '0.32',
            }));

            const warm = Number(d.warmCacheHitRate || d.cacheHitRate || 0);
            const py = padT + plotH * (1 - Math.max(0, Math.min(1, warm)));
            points.push({ x: cx, y: py, d });

            // X label (show every label if <= 8 days, otherwise sparse)
            const showLabel = days.length <= 8 || idx === 0 || idx === days.length - 1 || idx % Math.ceil(days.length / 6) === 0;
            if (showLabel) {
              const xl = svgEl('text', {
                x: cx, y: H - 10, fill: 'var(--muted)', 'font-size': '10', 'text-anchor': 'middle',
              });
              xl.textContent = d.date.slice(5);
              svg.appendChild(xl);
            }
          });

          if (points.length >= 2) {
            const pathD = points.map((p, i) => (i === 0 ? 'M' : 'L') + p.x.toFixed(1) + ' ' + p.y.toFixed(1)).join(' ');
            svg.appendChild(svgEl('path', {
              d: pathD,
              fill: 'none',
              stroke: 'var(--blue)',
              'stroke-width': '2.4',
              'stroke-linecap': 'round',
              'stroke-linejoin': 'round',
            }));
          }

          points.forEach((p) => {
            svg.appendChild(svgEl('circle', {
              cx: p.x, cy: p.y, r: '4',
              fill: 'var(--surface)', stroke: 'var(--blue)', 'stroke-width': '2.2',
            }));
            const hitArea = svgEl('rect', {
              x: p.x - step / 2,
              y: padT,
              width: Math.max(12, step),
              height: plotH,
              fill: 'transparent',
              style: 'cursor:pointer',
            });
            hitArea.addEventListener('mouseenter', () => {
              clear(tooltip);
              tooltip.appendChild(el('div', { className: 'tt-date', text: p.d.date }));
              const addRow = (k, v, cls) => tooltip.appendChild(el('div', { className: 'tt-row' }, [
                el('span', { text: k }),
                el('strong', { className: cls || '', text: v }),
              ]));
              addRow(tr.ttReqs, String(p.d.requests));
              addRow(tr.ttWarm, fmtPct(p.d.warmCacheHitRate), 'blue-text');
              addRow(tr.ttHit, fmtPct(p.d.cacheHitRate));
              addRow(tr.ttNet, fmtMoney(p.d.netSavedUsd, fxRate, true), p.d.netSavedUsd >= 0 ? 'good-text' : 'rose-text');
              addRow(tr.ttActual, fmtMoney(p.d.actualTotalUsd, fxRate, false));
              if (p.d.rescuedRecallCount || p.d.redundantRereadCount) {
                addRow(tr.ttRecalls, p.d.rescuedRecallCount + ' / ' + p.d.redundantRereadCount);
              }
              const pctX = (p.x / W) * 100;
              tooltip.style.left = Math.max(18, Math.min(82, pctX)) + '%';
              tooltip.style.top = Math.max(24, (p.y / H) * 100) + '%';
              tooltip.classList.add('visible');
            });
            hitArea.addEventListener('mouseleave', () => tooltip.classList.remove('visible'));
            svg.appendChild(hitArea);
          });

          wrap.appendChild(svg);
          wrap.appendChild(tooltip);
          if (days.length === 1) {
            wrap.appendChild(el('div', { className: 'card-sub', style: 'text-align:center;font-size:11px;margin-top:2px', text: tr.singleDayNote }));
          }
        }

        // Bottom compact ops strip: Session ROI bar + mini radial gauge for Nudge Harvest + latency
        const ops = document.getElementById('opsStrip');
        clear(ops);
        const e = report.economics;
        const a = report.agency;
        const r = report.reliability;

        const pnlBox = el('div', { className: 'ops-box' });
        pnlBox.appendChild(el('div', { style: 'display:flex;justify-content:space-between;align-items:center' }, [
          el('span', { style: 'font-size:12px;font-weight:700', text: tr.sessionPnlTitle }),
          el('span', { className: 'card-sub', style: 'font-size:11px', text: tr.directClean + ' ' + fmtPct(a.directCleanupRate) }),
        ]));
        const totalS = Math.max(1, e.profitableSessions + e.negativeRoiSessions + e.neutralSessions + e.inactiveSessions);
        const pnlTrack = el('div', { className: 'pnl-track' });
        [
          { v: e.profitableSessions, bg: 'var(--good-solid)' },
          { v: e.negativeRoiSessions, bg: 'var(--rose-solid)' },
          { v: e.neutralSessions + e.inactiveSessions, bg: 'var(--slate-bar)' },
        ].forEach((seg) => {
          if (seg.v <= 0) return;
          const node = el('div');
          node.style.width = ((seg.v / totalS) * 100).toFixed(1) + '%';
          node.style.background = seg.bg;
          pnlTrack.appendChild(node);
        });
        pnlBox.appendChild(pnlTrack);
        pnlBox.appendChild(el('div', { style: 'display:flex;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--muted)' }, [
          el('span', { className: 'good-text', text: tr.pnlProfit(e.profitableSessions) }),
          el('span', { className: e.negativeRoiSessions > 0 ? 'rose-text' : 'muted-text', text: tr.pnlNeg(e.negativeRoiSessions) }),
          el('span', { text: tr.pnlInactive(e.inactiveSessions + e.neutralSessions) }),
        ]));
        ops.appendChild(pnlBox);

        // Mini radial gauge + latency
        const gaugeWrap = el('div', { className: 'gauge-row' });
        const radius = 18;
        const circ = 2 * Math.PI * radius;
        const pct = Math.max(0, Math.min(1, Number(a.harvestRate || 0)));
        const gSvg = svgEl('svg', { width: '46', height: '46', viewBox: '0 0 46 46' });
        gSvg.appendChild(svgEl('circle', { cx: '23', cy: '23', r: radius, fill: 'none', stroke: 'var(--surface-3)', 'stroke-width': '5' }));
        gSvg.appendChild(svgEl('circle', {
          cx: '23', cy: '23', r: radius, fill: 'none',
          stroke: pct >= 0.5 ? 'var(--good-solid)' : 'var(--blue)',
          'stroke-width': '5',
          'stroke-linecap': 'round',
          'stroke-dasharray': circ.toFixed(2),
          'stroke-dashoffset': (circ * (1 - pct)).toFixed(2),
          transform: 'rotate(-90 23 23)',
        }));
        const gTxt = svgEl('text', { x: '23', y: '26.5', 'text-anchor': 'middle', 'font-size': '10', 'font-weight': '700', fill: 'var(--text)' });
        gTxt.textContent = Math.round(pct * 100) + '%';
        gSvg.appendChild(gTxt);
        gaugeWrap.appendChild(gSvg);
        gaugeWrap.appendChild(el('div', { className: 'gauge-meta' }, [
          el('span', { className: 'g-title', text: tr.nudgeTitle }),
          el('span', { className: 'g-sub', text: tr.nudgeSub(a.harvestedNudges, a.nudgesInjected, a.avgHarvestLagTurns.toFixed(1)) }),
        ]));
        ops.appendChild(gaugeWrap);

        ops.appendChild(el('div', { className: 'ops-latency' }, [
          el('span', { text: tr.latencyLabel }),
          el('strong', { className: 'mono', text: 'P50 ' + r.materializeP50Ms + 'ms · P95 ' + r.materializeP95Ms + 'ms' }),
        ]));
        if ((a.firstTimeOffloadCount || 0) > 0) {
          ops.appendChild(el('div', { className: 'ops-latency', style: 'padding-top:4px;border-top:none' }, [
            el('span', { className: 'good-text', text: tr.ftoLabel(a.firstTimeOffloadCount, fmtTok(a.firstTimeOffloadTokensSaved || 0)) }),
          ]));
        }
      }

      function renderModelTable(report) {
        const tr = t();
        const wrap = document.getElementById('modelTableWrap');
        clear(wrap);
        const c = report.cost || { pricedSessions: 0, unpricedSessions: 0 };
        const fxRate = (report.pricing && report.pricing.fx && report.pricing.fx.usdToCny) || 7;
        document.getElementById('pricingMeta').textContent = tr.pricingMeta(c.pricedSessions, c.pricedSessions + c.unpricedSessions);

        const rows = report.byModel || [];
        if (rows.length === 0) {
          wrap.appendChild(el('div', { className: 'empty', text: tr.noData }));
          return;
        }
        const tbl = el('table');
        const thead = el('thead');
        const htr = el('tr');
        [
          { label: tr.colModel, num: false },
          { label: tr.colPrice, num: false },
          { label: tr.colSessReq, num: true },
          { label: tr.colHitWarm, num: true },
          { label: tr.colActual, num: true },
          { label: tr.colGross, num: true },
          { label: tr.colTier, num: true },
          { label: tr.colRepay, num: true },
          { label: tr.colNet, num: true },
          { label: tr.colNetRate, num: true },
        ].forEach((col) => htr.appendChild(el('th', { className: col.num ? 'num' : '', text: col.label })));
        thead.appendChild(htr);
        tbl.appendChild(thead);

        const tbody = el('tbody');
        for (const g of rows) {
          const row = el('tr');
          row.appendChild(el('td', { className: 'mono', text: g.key }));

          const priceTd = el('td');
          if (!g.priced) {
            priceTd.appendChild(el('span', { className: 'pill amber', text: tr.unpriced }));
          } else {
            const pText = String(g.priceLabel || '');
            const hasTier = pText.includes('>272K') || pText.includes('>');
            const mainPrice = pText.split(' · ')[0];
            priceTd.appendChild(el('span', { className: 'mono', text: mainPrice }));
            if (hasTier) {
              priceTd.appendChild(el('span', { className: 'pill amber', style: 'margin-left:6px;font-size:10px;padding:1px 6px', text: tr.tierBadge }));
            }
          }
          row.appendChild(priceTd);

          row.appendChild(el('td', { className: 'num', text: g.sessionCount + ' / ' + g.totalRequests }));

          const warmRate = g.warmCacheHitRate !== undefined ? g.warmCacheHitRate : g.hitRate;
          const hitTd = el('td', { className: 'num' });
          hitTd.appendChild(el('span', { className: 'muted-text', text: fmtPct(g.hitRate) + ' / ' }));
          hitTd.appendChild(el('strong', { className: hitColorClass(warmRate) + '-text', text: fmtPct(warmRate) }));
          row.appendChild(hitTd);

          if (!g.priced) {
            for (let i = 0; i < 6; i++) row.appendChild(el('td', { className: 'num muted-text', text: '—' }));
          } else {
            row.appendChild(el('td', { className: 'num', text: fmtMoney(g.actualTotalUsd, fxRate, false) }));
            row.appendChild(el('td', { className: 'num good-text', text: fmtMoney(g.grossSavedUsd, fxRate, false) }));
            row.appendChild(el('td', { className: 'num ' + (g.tierAvoidanceUsd > 0 ? 'blue-text' : 'muted-text'), text: g.tierAvoidanceUsd > 0 ? fmtMoney(g.tierAvoidanceUsd, fxRate, true) : '—' }));
            row.appendChild(el('td', { className: 'num ' + (g.repayPenaltyUsd > 0 ? 'amber-text' : 'muted-text'), text: g.repayPenaltyUsd > 0 ? '-' + fmtMoney(g.repayPenaltyUsd, fxRate, false) : '—' }));
            row.appendChild(el('td', { className: 'num ' + (g.netSavedUsd > 0 ? 'good-text' : g.netSavedUsd < 0 ? 'rose-text' : ''), style: 'font-weight:700', text: fmtMoney(g.netSavedUsd, fxRate, true) }));
            row.appendChild(el('td', { className: 'num', text: fmtPct(g.netCostSavingsRate) }));
          }
          tbody.appendChild(row);
        }
        tbl.appendChild(tbody);
        wrap.appendChild(tbl);
      }

      function renderSessionFilters(report) {
        const tr = t();
        const box = document.getElementById('sessionFilters');
        clear(box);
        const all = report.bySession || [];
        const defs = [
          { key: 'all', label: tr.fAll, count: all.length },
          { key: 'profitable', label: tr.fProfit, count: all.filter((s) => s.roiStatus === 'profitable').length },
          { key: 'negative', label: tr.fNeg, count: all.filter((s) => s.roiStatus === 'negative').length },
          { key: 'low_cache', label: tr.fLowCache, count: all.filter((s) => s.warmRequestCount > 0 && s.warmCacheHitRate < 0.75).length },
          { key: 'amnesia', label: tr.fAmnesia, count: all.filter((s) => s.redundantRereadCount > 0 || s.hostSummaryCount > 0).length },
        ];
        defs.forEach((d) => {
          const btn = el('button', {
            className: 'fpill' + (sessionFilter === d.key ? ' active' : ''),
            text: d.label + ' (' + d.count + ')',
          });
          btn.addEventListener('click', () => {
            sessionFilter = d.key;
            renderSessionFilters(report);
            renderSessionTable(report);
          });
          box.appendChild(btn);
        });
      }

      function renderSessionTable(report) {
        const tr = t();
        const wrap = document.getElementById('sessionTableWrap');
        clear(wrap);
        const fxRate = (report.pricing && report.pricing.fx && report.pricing.fx.usdToCny) || 7;
        const q = sessionQuery.trim().toLowerCase();

        let rows = [...(report.bySession || [])];
        if (sessionFilter === 'profitable') rows = rows.filter((s) => s.roiStatus === 'profitable');
        else if (sessionFilter === 'negative') rows = rows.filter((s) => s.roiStatus === 'negative');
        else if (sessionFilter === 'low_cache') rows = rows.filter((s) => s.warmRequestCount > 0 && s.warmCacheHitRate < 0.75);
        else if (sessionFilter === 'amnesia') rows = rows.filter((s) => s.redundantRereadCount > 0 || s.hostSummaryCount > 0);
        if (q) {
          rows = rows.filter((s) =>
            String(s.sessionId || '').toLowerCase().includes(q) ||
            String(s.model || '').toLowerCase().includes(q) ||
            String(s.agent || '').toLowerCase().includes(q),
          );
        }

        const dir = sortDir === 'asc' ? 1 : -1;
        rows.sort((a, b) => {
          const av = Number(a[sortKey] || 0);
          const bv = Number(b[sortKey] || 0);
          return (av - bv) * dir;
        });

        document.getElementById('sessionCountMeta').textContent = rows.length + tr.sessSuffix;

        if (rows.length === 0) {
          wrap.appendChild(el('div', { className: 'empty', text: tr.noMatch }));
          return;
        }

        const tbl = el('table');
        const thead = el('thead');
        const htr = el('tr');
        const cols = [
          { label: tr.colSession, num: false },
          { label: tr.colAgentModel, num: false },
          { label: tr.colStatus, num: false },
          { label: tr.colReqs, num: true, key: 'totalRequests' },
          { label: tr.colHit, num: true, key: 'warmCacheHitRate' },
          { label: tr.colRecentWarm, num: true, key: 'recentWarmCacheHitRate' },
          { label: tr.colActual, num: true, key: 'actualTotalUsd' },
          { label: tr.colNet, num: true, key: 'netSavedUsd' },
          { label: tr.colRecall, num: true },
          { label: tr.colReread, num: true },
          { label: tr.colUpdated, num: true, key: 'updatedAt' },
        ];
        cols.forEach((col) => {
          const arrow = col.key && sortKey === col.key ? (sortDir === 'desc' ? ' ↓' : ' ↑') : '';
          const th = el('th', {
            className: (col.num ? 'num' : '') + (col.key ? ' sortable' : ''),
            text: col.label + arrow,
          });
          if (col.key) {
            th.addEventListener('click', () => {
              if (sortKey === col.key) sortDir = sortDir === 'desc' ? 'asc' : 'desc';
              else { sortKey = col.key; sortDir = 'desc'; }
              renderSessionTable(report);
            });
          }
          htr.appendChild(th);
        });
        thead.appendChild(htr);
        tbl.appendChild(thead);

        const tbody = el('tbody');
        for (const s of rows.slice(0, 80)) {
          const row = el('tr');

          // Truncated session ID + hover full ID + copy button
          const sidShort = s.sessionId.length > 20 ? s.sessionId.slice(0, 12) + '…' + s.sessionId.slice(-6) : s.sessionId;
          const copyBtn = el('button', { className: 'copy-btn', text: tr.copy });
          copyBtn.addEventListener('click', () => {
            if (navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText(s.sessionId).catch(() => {});
            }
            copyBtn.textContent = tr.copied;
            copyBtn.classList.add('copied');
            setTimeout(() => {
              copyBtn.textContent = tr.copy;
              copyBtn.classList.remove('copied');
            }, 1400);
          });
          const sidTd = el('td');
          sidTd.appendChild(el('div', { className: 'sid-cell' }, [
            el('span', { className: 'mono', text: sidShort, title: s.sessionId }),
            copyBtn,
          ]));
          row.appendChild(sidTd);

          row.appendChild(el('td', { text: s.agent + ' / ' + s.model, title: s.agent + ' / ' + s.model }));

          const stTd = el('td');
          const stCls = s.roiStatus === 'profitable' ? 'good' : s.roiStatus === 'negative' ? 'rose' : s.roiStatus === 'neutral' ? 'amber' : '';
          const stLabel = s.roiStatus === 'profitable' ? tr.stProfit : s.roiStatus === 'negative' ? tr.stNeg : s.roiStatus === 'neutral' ? tr.stNeutral : tr.stInactive;
          stTd.appendChild(el('span', { className: 'pill ' + stCls, text: stLabel }));
          row.appendChild(stTd);

          row.appendChild(el('td', { className: 'num', text: s.totalRequests }));

          const warmRate = s.warmCacheHitRate !== undefined ? s.warmCacheHitRate : s.hitRate;
          const hitTd = el('td', { className: 'num' });
          hitTd.appendChild(el('span', { className: 'muted-text', text: fmtPct(s.hitRate) + ' / ' }));
          hitTd.appendChild(el('strong', { className: hitColorClass(warmRate) + '-text', text: fmtPct(warmRate) }));
          row.appendChild(hitTd);

          const recentW = s.recentWarmCacheHitRate !== undefined ? s.recentWarmCacheHitRate : warmRate;
          row.appendChild(el('td', { className: 'num ' + (s.warmRequestCount > 0 ? hitColorClass(recentW) + '-text' : 'muted-text'), text: s.warmRequestCount > 0 ? fmtPct(recentW) : '—' }));

          row.appendChild(el('td', { className: 'num', text: s.priced ? fmtMoney(s.actualTotalUsd, fxRate, false) : '—' }));
          row.appendChild(el('td', {
            className: 'num ' + (s.priced && s.netSavedUsd > 0 ? 'good-text' : s.priced && s.netSavedUsd < 0 ? 'rose-text' : 'muted-text'),
            style: 'font-weight:700',
            text: s.priced ? fmtMoney(s.netSavedUsd, fxRate, true) : tr.unpriced,
          }));
          row.appendChild(el('td', { className: 'num muted-text', text: s.rescuedRecallCount + ' / ' + s.inWindowRecallCount }));
          row.appendChild(el('td', { className: 'num ' + (s.redundantRereadCount > 0 ? 'rose-text' : 'muted-text'), text: s.redundantRereadCount }));
          row.appendChild(el('td', { className: 'num muted-text', text: fmtRelativeTime(s.updatedAt) }));
          tbody.appendChild(row);
        }
        tbl.appendChild(tbody);
        wrap.appendChild(tbl);
      }

      function render(report) {
        lastReport = report;
        const tr = t();
        syncControlLabels();

        const qp = document.getElementById('qualityPill');
        const qt = document.getElementById('qualityText');
        qp.className = 'pill ' + (report.dataQuality === 'exact' ? 'good' : report.dataQuality === 'mixed' ? 'blue' : 'amber');
        qt.textContent = report.dataQuality === 'exact' ? tr.exact : report.dataQuality === 'mixed' ? tr.mixed : tr.legacy;

        const fxRate = (report.pricing && report.pricing.fx && report.pricing.fx.usdToCny) || 7;
        const fxPill = document.getElementById('fxPill');
        fxPill.style.display = 'inline-flex';
        fxPill.textContent = '1 USD = ¥' + Number(fxRate).toFixed(2);

        const notesBox = document.getElementById('notesBox');
        clear(notesBox);
        if (report.dataQuality === 'estimated_legacy') {
          notesBox.appendChild(el('div', { className: 'notice blue', text: tr.legacyNote }));
        } else if (report.dataQuality === 'mixed') {
          notesBox.appendChild(el('div', { className: 'notice', text: tr.mixedNote }));
        }

        renderHero(report);
        renderModelChart(report);
        renderTrendChart(report);
        renderModelTable(report);
        renderSessionFilters(report);
        renderSessionTable(report);

        document.getElementById('footerTime').textContent = tr.footerUpdated(new Date(report.generatedAt).toLocaleTimeString());
      }

      async function load() {
        const rbtn = document.getElementById('refreshBtn');
        rbtn.classList.add('spinning');
        try {
          const params = new URLSearchParams({ since, currency });
          const resp = await fetch('/__loom/report?' + params.toString(), { cache: 'no-store' });
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          const data = await resp.json();
          render(data);
        } finally {
          rbtn.classList.remove('spinning');
        }
      }

      document.getElementById('windowTabs').addEventListener('click', (ev) => {
        const btn = ev.target.closest('button[data-since]');
        if (!btn) return;
        since = btn.getAttribute('data-since');
        document.querySelectorAll('#windowTabs button').forEach((b) => b.classList.toggle('active', b === btn));
        load().catch((err) => showErr(err));
      });

      document.getElementById('currencyTabs').addEventListener('click', (ev) => {
        const btn = ev.target.closest('button[data-currency]');
        if (!btn) return;
        currency = btn.getAttribute('data-currency');
        lsSet('loom_dash_currency', currency);
        if (lastReport) render(lastReport);
      });

      document.getElementById('langTabs').addEventListener('click', (ev) => {
        const btn = ev.target.closest('button[data-lang]');
        if (!btn) return;
        lang = btn.getAttribute('data-lang') === 'en' ? 'en' : 'zh';
        lsSet('loom_dash_lang', lang);
        syncControlLabels();
        if (lastReport) render(lastReport);
      });

      document.getElementById('themeBtn').addEventListener('click', () => {
        const next = isDarkMode() ? 'light' : 'dark';
        lsSet('loom_dash_theme', next);
        document.documentElement.setAttribute('data-theme', next);
        renderThemeIcon();
      });

      document.getElementById('refreshBtn').addEventListener('click', () => {
        load().catch((err) => showErr(err));
      });

      document.getElementById('sessionSearch').addEventListener('input', (ev) => {
        sessionQuery = ev.target.value || '';
        if (lastReport) renderSessionTable(lastReport);
      });

      function showErr(err) {
        const nb = document.getElementById('notesBox');
        clear(nb);
        nb.appendChild(el('div', { className: 'notice', text: t().loadError(err && err.message ? err.message : String(err)) }));
      }

      applyStoredTheme();
      syncControlLabels();
      load().catch((err) => showErr(err));
    })();
  </script>
</body>
</html>`;
}
