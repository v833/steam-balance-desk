import { setupLab } from './lab.js';
import { jumpTo, renderHome } from './home.js';

const access = new URLSearchParams(location.hash.slice(1)).get('token');
if (access) {
  sessionStorage.setItem('desk-token', access);
  history.replaceState(null, '', location.pathname);
}
const state = {
  overview: null,
  filter: 'all',
  search: '',
  isPreviewing: false,
  selectedHash: null,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function fmtFold(d) {
  return d != null ? `${(d * 10).toFixed(2)}折` : '—';
}

function fmtPrice(v) {
  return v != null ? `¥${Number(v).toFixed(2)}` : '—';
}

function fmtPct(v, digits = 1) {
  return v != null ? `${Number(v).toFixed(digits)}%` : '—';
}

function localDateStr(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatRunTime(iso) {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso).slice(0, 19);
  return `${localDateStr(dt)} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
}

function decisionLabel(d) {
  return {
    recommended: '推荐买入',
    watch: '仅观察',
    rejected: '已拦截',
    insufficient_data: '待补数据',
  }[d] || d;
}

function tradeStatusLabel(s) {
  return {
    cooldown: '冷却中',
    ready: '可售待挂',
    listed: '已挂未售',
    sold: '已售核实',
  }[s] || s;
}

let toastTimer = null;
function showToast(msg, isError = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.style.borderColor = isError ? 'var(--red)' : 'var(--accent)';
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 4000);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionStorage.getItem('desk-token') || ''}`,
      ...(state.overview ? { 'X-Desk-Mode': state.overview.mode } : {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (url !== '/api/evaluate' && (data.portfolio || data.overview)) state.isPreviewing = false;
  if (res.status === 401) $('#authWarning').classList.remove('hidden');
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function renderKpis() {
  const { portfolio, ledger, broadIndex, actionQueue } = state.overview;
  const s = portfolio.summary;
  const o = ledger.summary.overall;
  const bi = broadIndex;

  let broadVal = '未同步';
  let broadSub = state.overview.demo ? '离线演示不请求大盘' : '请配置并刷新行情';
  let broadCls = '';
  if (bi?.broadMarketIndex != null) {
    const sign = (bi.diffYesterdayRatio || 0) >= 0 ? '+' : '';
    broadVal = `${bi.broadMarketIndex}`;
    broadSub = `较昨日 ${sign}${bi.diffYesterday ?? 0} (${sign}${bi.diffYesterdayRatio ?? 0}%)`;
    broadCls = (bi.diffYesterdayRatio || 0) < -1.5 ? 'bad' : ((bi.diffYesterdayRatio || 0) >= 0 ? 'good' : 'warn');
  }

  const kpis = [
    {
      label: 'CS2 大盘 · 最近一次',
      value: broadVal,
      sub: broadSub,
      cls: broadCls,
    },
    {
      label: '符合条件 / 监控总数',
      value: `${s.recommendedCount} / ${s.totalItems}`,
      sub: `仅观察 ${s.watchCount} · 组合可用 ${fmtPrice(portfolio.budget.available)}`,
      cls: s.recommendedCount > 0 ? 'good' : 'warn',
    },
    {
      label: '首选压力参考折扣',
      value: fmtFold(s.bestWorstDiscount),
      sub: '按 max(保守折扣, 压力折扣) 择优',
      cls: s.bestWorstDiscount && s.bestWorstDiscount <= 0.78 ? 'good' : '',
    },
    {
      label: '冷却到期 / 积压待办',
      value: `${actionQueue.sellReminders.length} 笔`,
      sub: actionQueue.sellReminders.length > 0 ? '请前往待办栏核对建议上架价' : '当前无到期未上架持仓',
      cls: actionQueue.sellReminders.length > 0 ? 'warn' : 'good',
    },
    {
      label: '台账实际综合折扣',
      value: fmtFold(o.actualWeightedDiscount),
      sub: `已核实 ${fmtPrice(o.soldProceedsCny)} · 待核 ${fmtPrice(o.estimatedProceedsCny)}`,
      cls: o.actualWeightedDiscount && o.actualWeightedDiscount <= 0.77 ? 'good' : '',
    },
    {
      label: '14天+ 积压资金占比',
      value: o.stagnant14dRatioPct != null ? `${o.stagnant14dRatioPct}%` : '—',
      sub: `未售总成本 ${fmtPrice(o.unsoldCostCny)} (${o.unsoldRatioPct}%)`,
      cls: (o.stagnant14dRatioPct || 0) > 15 ? 'bad' : ((o.stagnant14dRatioPct || 0) > 0 ? 'warn' : 'good'),
    },
  ];
  if (state.overview.mode === 'profit') {
    const cash = state.overview.cash;
    const first = portfolio.items.find(i => i.decision === 'recommended');
    kpis[2] = { label: '首选压力收益率（假设）', value: fmtPct(first?.profit?.stress?.roi, 2),
      sub: first ? `每件净利 ${fmtPrice(first.profit.stress.profit)}` : '暂无满足压力收益的推荐', cls: first ? 'good' : '' };
    kpis[4] = { label: '已结算现金净利', value: fmtPrice(cash.profit),
      sub: `收益率 ${fmtPct(cash.roi, 2)} · 待结算成本 ${fmtPrice(cash.pending)}`, cls: cash.profit < 0 ? 'bad' : cash.profit > 0 ? 'good' : '' };
  }
  $('#kpiStrip').innerHTML = kpis
    .map((k) => `
      <div class="kpi-item">
        <div class="kpi-label">${escapeHtml(k.label)}</div>
        <div class="kpi-value ${k.cls}">${escapeHtml(k.value)}</div>
        <div class="kpi-sub" title="${escapeHtml(k.sub)}">${escapeHtml(k.sub)}</div>
      </div>
    `)
    .join('');
}

function renderActionQueue() {
  const { buyCandidates, sellReminders } = state.overview.actionQueue;
  const cb = state.overview.portfolio.marketCircuitBreaker;
  const cbBanner = $('#circuitBreakerBanner');
  if (cb?.active || state.overview.portfolio.marketError) {
    cbBanner.textContent = `${state.overview.portfolio.marketError || cb.message}（到期与积压提醒保留）`;
    cbBanner.classList.remove('hidden');
  } else {
    cbBanner.classList.add('hidden');
  }

  const buyHtml = buyCandidates.length === 0
    ? '<div class="hint">暂无可推荐饰品。仅有挂单或报价过期时不推荐；可在首页研究价格风险。</div>'
    : `<div class="queue-list">${buyCandidates.slice(0, 4).map((b) => `
        <div class="queue-row">
          <div class="queue-row-main">
            <div class="item-title">
              ${escapeHtml(b.display_name)}
              <span class="badge ${escapeHtml(b.decision)}" style="margin-left:4px;">${decisionLabel(b.decision)}</span>
            </div>
            <div class="item-sub">
              ${escapeHtml(b.bestBuyPlatform)} ${fmtPrice(b.bestBuyPrice)} / Steam ${fmtPrice(b.steamAsk)} ·
              即时 <strong>${fmtFold(b.instantDiscount)}</strong> / 压力参考 <strong>${fmtFold(b.worstDiscount)}</strong> ·
              建议 ${b.suggestedQty} 件（上限价 ${fmtPrice(b.maxAcceptableBuyPrice)}）
              ${b.profit ? ` · 假设压力净利 ${fmtPrice(b.profit.profit)}/件 · ROI ${fmtPct(b.profit.roi,2)}` : ''}
            </div>
          </div>
          <div class="queue-row-actions">
            <a class="link-chip" href="${escapeHtml(b.links.bestBuyUrl || b.links.buffUrl)}" target="_blank" rel="noreferrer">去 ${escapeHtml(b.bestBuyPlatform)}</a>
            <a class="link-chip" href="${escapeHtml(b.links.steamUrl)}" target="_blank" rel="noreferrer">看 Steam</a>
            <button type="button" class="btn primary small" data-quick-buy="${escapeHtml(b.market_hash_name)}">我已买入</button>
          </div>
        </div>
      `).join('')}</div>`;

  const sellHtml = sellReminders.length === 0
    ? '<div class="hint">暂无冷却到期未上架或超 14 天积压的持仓。</div>'
    : `<div class="queue-list">${sellReminders.slice(0, 4).map((s) => `
        <div class="queue-row">
          <div class="queue-row-main">
            <div class="item-title">
              [${s.mode === 'profit' ? '赚钱' : '省钱'}] ${escapeHtml(s.display_name)} × ${s.quantity}
              <span class="badge ${s.type === 'stagnant_warning' || s.belowProtection ? 'rejected' : 'recommended'}" style="margin-left:4px;">
                ${s.type === 'stagnant_warning' ? '14天+积压' : (s.belowProtection ? '低于保护价' : '今日可上架')}
              </span>
            </div>
            <div class="item-sub">${escapeHtml(s.actionHint)}</div>
          </div>
          <div class="queue-row-actions">
            <a class="link-chip" href="${escapeHtml(s.steamUrl)}" target="_blank" rel="noreferrer">去 Steam 挂卖</a>
            ${s.mode !== state.overview.mode ? '<span class="tag-muted">切换模式后记账</span>' : s.type === 'ready_to_list' ? `<button type="button" class="btn ghost small" data-quick-list="${s.tradeId}" data-list-price="${s.suggestedListPrice ?? ''}">我已上架</button>` : ''}
          </div>
        </div>
      `).join('')}</div>`;

  $('#actionQueue').innerHTML = `
    <div class="queue-box">
      <div class="queue-head">
        <h2>待你拍板的买入机会（Top ${buyCandidates.length}）</h2>
        <span class="tag-muted">本轮合计 ${fmtPrice(state.overview.portfolio.budget.allocated)}</span>
      </div>
      ${buyHtml}
    </div>
    <div class="queue-box">
      <div class="queue-head">
        <h2>冷却到期与积压上架提醒（${sellReminders.length}）</h2>
        <span class="tag-muted">自动对照 1.02 保护价</span>
      </div>
      ${sellHtml}
    </div>
  `;
}

function populateStrategyForm(strategy) {
  const form = $('#strategyForm');
  for (const input of form.elements) {
    if (!input.name || strategy[input.name] === undefined) continue;
    input.value = strategy[input.name];
    const em = form.querySelector(`em[data-val="${input.name}"]`);
    if (em) em.textContent = `${(Number(strategy[input.name]) * 10).toFixed(1)}折`;
  }
  $('#previewBadge').textContent = state.isPreviewing ? '预览中(未保存)' : '已生效';
  $('#previewBadge').style.color = state.isPreviewing ? '#e3b341' : 'var(--muted)';
}

function readStrategyForm() {
  const form = $('#strategyForm');
  const out = {};
  for (const input of form.elements) {
    if (!input.name) continue;
    const n = Number(input.value);
    if (Number.isFinite(n)) out[input.name] = n;
  }
  return out;
}

function renderScreenerTable() {
  const items = state.overview.portfolio.items;
  const kw = state.search.trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (state.filter === 'recommended' && item.decision !== 'recommended' && item.decision !== 'watch') return false;
    if (state.filter === 'trap' && !item.trapCaught) return false;
    if (state.filter === 'rejected' && item.decision !== 'rejected') return false;
    if (state.filter === 'insufficient_data' && item.decision !== 'insufficient_data') return false;
    if (kw && !item.display_name.toLowerCase().includes(kw) && !item.market_hash_name.toLowerCase().includes(kw)) return false;
    return true;
  });

  const tbody = $('#screenerBody');
  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--muted);padding:24px;">无匹配饰品</td></tr>';
    return;
  }

  tbody.innerHTML = filtered
    .map((it) => {
      const topReason = it.hardFailures[0] || it.dataInsufficientReasons[0] || it.softWarnings[0] || '全部硬指标通过';
      const reachText = it.risk.reachableRate30 != null
        ? `${Math.round(it.risk.reachableRate30 * 100)}% (${it.risk.reachableDays30}天)`
        : '—';

      let liqMain = '缺真实销量';
      let liqSub = '—';
      if (it.liquidity.mode === 'true_volume') {
        liqMain = `日销 ${it.liquidity.avgVol7} / ${it.liquidity.avgVol30}`;
        liqSub = `量比 ${it.liquidity.volRatio7to30} · 价差 ${it.liquidity.spreadPct != null ? it.liquidity.spreadPct + '%' : '未知'}`;
      } else if (it.liquidity.mode === 'kline_depth') {
        liqMain = `Steam在售 ${it.liquidity.steamSellCount}`;
        liqSub = `BUFF ${it.liquidity.buffSellCount ?? '-'} · 悠悠 ${it.liquidity.youpinSellCount ?? '-'}`;
      }

      return `
        <tr class="clickable" data-hash="${escapeHtml(it.market_hash_name)}">
          <td>
            <div class="item-title">${escapeHtml(it.display_name)}</div>
            <div class="item-sub">${escapeHtml(it.market_hash_name)}</div>
          </td>
          <td class="num">
            <div><span class="tag-muted" style="margin-right:4px;">${escapeHtml(it.prices.bestBuyPlatform)}</span>${fmtPrice(it.prices.bestBuy)}</div>
            <div class="item-sub">Steam ${fmtPrice(it.prices.steamAsk)}</div>
          </td>
          <td class="num">
            <div>${fmtFold(it.discounts.instant)} / ${fmtFold(it.discounts.normal)}</div>
            <div class="item-sub">保守 <strong>${fmtFold(it.discounts.conservative)}</strong></div>
          </td>
          <td class="num">
            ${it.profit ? `<div>${fmtPrice(it.profit.stress?.profit)} / ${fmtPct(it.profit.stress?.roi, 2)}</div><div class="item-sub">卖一情景 ${fmtPrice(it.profit.instant?.profit)}</div>` : `<div>${fmtFold(it.discounts.stress)}</div>
            <div class="item-sub">${it.risk.retentionR10 != null ? `R10 ${(it.risk.retentionR10 * 100).toFixed(1)}%` : `样本 ${it.risk.retentionPairs} 对`}</div>`}
          </td>
          <td class="num">
            <div>${escapeHtml(liqMain)}</div>
            <div class="item-sub">${escapeHtml(liqSub)}</div>
          </td>
          <td class="num">
            <div>${escapeHtml(reachText)}</div>
            <div class="item-sub">保护价 ${fmtPrice(it.prices.minListPrice)}</div>
          </td>
          <td class="num">
            <div>${it.position.suggestedQty} 件</div>
            <div class="item-sub">持仓 ${it.position.holdingQty}${it.position.stagnantQty ? ` (积压${it.position.stagnantQty})` : ''}</div>
          </td>
          <td>
            <div>
              <span class="badge ${escapeHtml(it.decision)}">${decisionLabel(it.decision)}</span>
              ${it.trapCaught ? '<span class="badge trap">老策略陷阱</span>' : ''}
            </div>
            <div class="item-sub" style="max-width:240px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${escapeHtml(topReason)}">
              ${escapeHtml(topReason)}
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  $('#itemHashOptions').innerHTML = items
    .map((it) => `<option value="${escapeHtml(it.market_hash_name)}">${escapeHtml(it.display_name)}</option>`)
    .join('');
}

function buildSvgChart(item) {
  const pts = item.series60 || [];
  const validPrices = pts.map((p) => p.price).filter((v) => typeof v === 'number' && v > 0);
  if (validPrices.length < 2) {
    return '<div class="hint">有效历史价格不足，无法绘制走势图。</div>';
  }
  const hasVol = pts.some((p) => typeof p.volume === 'number' && p.volume > 0);
  const W = 560;
  const H_PRICE = hasVol ? 150 : 185;
  const H_VOL = hasVol ? 50 : 0;
  const GAP = hasVol ? 12 : 0;
  const PAD_L = 50;
  const PAD_R = 14;
  const PAD_T = 12;
  const TOTAL_H = PAD_T + H_PRICE + GAP + H_VOL + 22;

  const refPrices = [...validPrices];
  if (item.prices.minListPrice) refPrices.push(item.prices.minListPrice);
  if (item.prices.p14Median) refPrices.push(item.prices.p14Median);
  const minP = Math.min(...refPrices) * 0.985;
  const maxP = Math.max(...refPrices) * 1.015;
  const maxVol = Math.max(1, ...pts.map((p) => p.volume || 0));

  const xOf = (i) => PAD_L + (i / Math.max(1, pts.length - 1)) * (W - PAD_L - PAD_R);
  const yOf = (p) => PAD_T + H_PRICE - ((p - minP) / Math.max(0.01, maxP - minP)) * H_PRICE;

  const polyPoints = pts
    .map((p, i) => (p.price != null ? `${xOf(i).toFixed(1)},${yOf(p.price).toFixed(1)}` : null))
    .filter(Boolean)
    .join(' ');

  let bars = '';
  if (hasVol) {
    const barW = Math.max(2, ((W - PAD_L - PAD_R) / pts.length) * 0.72);
    const volBaseY = PAD_T + H_PRICE + GAP + H_VOL;
    bars = pts
      .map((p, i) => {
        const v = p.volume || 0;
        const h = (v / maxVol) * H_VOL;
        const x = xOf(i) - barW / 2;
        const y = volBaseY - h;
        return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" fill="rgba(59,130,246,0.45)"><title>${escapeHtml(p.date)} · 价格 ${fmtPrice(p.price)} · 成交 ${v} 件</title></rect>`;
      })
      .join('');
  }

  const lineMinList = item.prices.minListPrice
    ? `<line x1="${PAD_L}" x2="${W - PAD_R}" y1="${yOf(item.prices.minListPrice).toFixed(1)}" y2="${yOf(item.prices.minListPrice).toFixed(1)}" stroke="#f85149" stroke-dasharray="4 3" stroke-width="1.2" />`
    : '';
  const lineP14 = item.prices.p14Median
    ? `<line x1="${PAD_L}" x2="${W - PAD_R}" y1="${yOf(item.prices.p14Median).toFixed(1)}" y2="${yOf(item.prices.p14Median).toFixed(1)}" stroke="#e3b341" stroke-dasharray="3 3" stroke-width="1.1" />`
    : '';

  const firstDate = pts[0]?.date || '';
  const lastDate = pts[pts.length - 1]?.date || '';

  return `
    <div class="chart-box">
      <div class="chart-legend">
        <span><i class="legend-dot" style="background:#58a6ff"></i>Steam 60日收盘/代表价</span>
        <span><i class="legend-dot" style="background:#e3b341"></i>14日中位 ${fmtPrice(item.prices.p14Median)}</span>
        <span><i class="legend-dot" style="background:#f85149"></i>保护价 ${fmtPrice(item.prices.minListPrice)}</span>
        ${hasVol ? `<span><i class="legend-dot" style="background:rgba(59,130,246,0.65);height:8px"></i>日成交量（峰 ${maxVol}）</span>` : '<span>(SteamDT K线无历史成交量)</span>'}
      </div>
      <svg viewBox="0 0 ${W} ${TOTAL_H}" width="100%" style="display:block;">
        <line x1="${PAD_L}" x2="${W - PAD_R}" y1="${PAD_T}" y2="${PAD_T}" stroke="#263040" stroke-width="0.7" />
        <line x1="${PAD_L}" x2="${W - PAD_R}" y1="${PAD_T + H_PRICE}" y2="${PAD_T + H_PRICE}" stroke="#263040" stroke-width="0.8" />
        <text x="${PAD_L - 6}" y="${PAD_T + 8}" fill="#8b98a8" font-size="10" text-anchor="end">${maxP.toFixed(0)}</text>
        <text x="${PAD_L - 6}" y="${PAD_T + H_PRICE}" fill="#8b98a8" font-size="10" text-anchor="end">${minP.toFixed(0)}</text>
        ${lineP14}
        ${lineMinList}
        <polyline fill="none" stroke="#58a6ff" stroke-width="1.8" points="${polyPoints}" />
        ${bars}
        <text x="${PAD_L}" y="${TOTAL_H - 4}" fill="#8b98a8" font-size="10">${escapeHtml(firstDate)}</text>
        <text x="${W - PAD_R}" y="${TOTAL_H - 4}" fill="#8b98a8" font-size="10" text-anchor="end">${escapeHtml(lastDate)}</text>
      </svg>
    </div>
  `;
}

function prefillTradeFromItem(item) {
  closeDrawer();
  switchTab('ledger');
  const form = $('#tradeForm');
  const today = localDateStr();
  form.batch_name.value = `${today.slice(0, 7)}-B2`;
  form.market_hash_name.value = item.market_hash_name;
  form.display_name.value = item.display_name;
  form.quantity.value = Math.max(1, item.position.suggestedQty || 1);
  form.unit_buy_cost.value = item.prices.bestBuy;
  form.buy_ref_steam_price.value = item.prices.steamAsk;
  form.bought_at.value = today;
  if (form.tradable_at) form.tradable_at.value = '';
  form.note.value = `${item.prices.bestBuyPlatform} 买入（保守${fmtFold(item.discounts.conservative)}）`;
  showToast('已预填饰品信息，请核对实付成交价后保存');
}

function openDrawer(hash) {
  const item = state.overview.portfolio.items.find((x) => x.market_hash_name === hash);
  if (!item) return;
  state.selectedHash = hash;
  $('#drawerTitle').textContent = item.display_name;
  $('#drawerSub').textContent = `${item.market_hash_name} · ${item.source} · 历史 ${item.liquidity.historyDays} 天 · 报价 ${formatRunTime(item.quote_updated_at)} ${item.quoteFresh ? '' : '（无效或本轮未更新）'}`;

  const checksHtml = item.checks
    .map((c) => {
      const cls = c.severity === 'info' ? 'info' : (c.passed ? 'pass' : (c.severity === 'soft' ? 'warn' : 'fail'));
      return `
        <div class="check-item">
          <span class="check-dot ${cls}"></span>
          <div>
            <div style="font-weight:600;">${escapeHtml(c.label)}</div>
            <div class="item-sub">${escapeHtml(c.detail)}</div>
          </div>
        </div>
      `;
    })
    .join('');

  $('#drawerContent').innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
      <div>
        <span class="badge ${escapeHtml(item.decision)}">${decisionLabel(item.decision)}</span>
        ${item.trapCaught ? '<span class="badge trap">老策略会买 · 新策略已拦截</span>' : ''}
      </div>
      <div class="inline-actions" style="margin:0;">
        <a class="link-chip" href="${escapeHtml(item.links.buffUrl)}" target="_blank" rel="noreferrer">Buff</a>
        <a class="link-chip" href="${escapeHtml(item.links.youpinUrl)}" target="_blank" rel="noreferrer">悠悠有品</a>
        <a class="link-chip" href="${escapeHtml(item.links.c5Url)}" target="_blank" rel="noreferrer">C5</a>
        <a class="link-chip" href="${escapeHtml(item.links.steamUrl)}" target="_blank" rel="noreferrer">Steam</a>
        <button type="button" class="btn primary small" id="drawerAddTradeBtn">我已买入 → 记台账</button>
      </div>
    </div>
    ${item.notes ? `<div class="status-box" style="margin:0;">${escapeHtml(item.notes)}</div>` : ''}
    <div class="stat-row">
      <div class="stat-cell"><div class="k">多平台在售价（BUFF/悠悠/C5）</div><div class="v">${fmtPrice(item.prices.buff)} / ${fmtPrice(item.prices.youpin)} / ${fmtPrice(item.prices.c5)}</div></div>
      <div class="stat-cell"><div class="k">即时 / 常态 / 保守</div><div class="v">${fmtFold(item.discounts.instant)} / ${fmtFold(item.discounts.normal)} / ${fmtFold(item.discounts.conservative)}</div></div>
      <div class="stat-cell"><div class="k">压力折扣 / 压力参考</div><div class="v">${fmtFold(item.discounts.stress)} / ${fmtFold(item.discounts.worst)}</div></div>
      <div class="stat-cell"><div class="k">30日回撤 / 7日跌幅</div><div class="v">${fmtPct(item.risk.maxDrawdown30Pct)} / ${fmtPct(item.risk.drop7dPct)}</div></div>
      <div class="stat-cell"><div class="k">下行波动 / 价格分位</div><div class="v">${fmtPct(item.risk.downsideVol30Pct)} / ${fmtPct(item.risk.pricePercentile30)}</div></div>
      <div class="stat-cell"><div class="k">建议可买 / 上限买入价</div><div class="v">${item.position.suggestedQty} 件 / ${fmtPrice(item.prices.maxAcceptableBuyPrice)}</div></div>
    </div>
    ${item.profit ? `<div class="notice-box">每件假设净利：卖一情景 ${fmtPrice(item.profit.instant?.profit)} · 压力情景 ${fmtPrice(item.profit.stress?.profit)} · 压力收益率 ${fmtPct(item.profit.stress?.roi, 2)}。不是实际回款。</div>` : ''}
    ${buildSvgChart(item)}
    <div>
      <h3>量化风控审计明细</h3>
      <div class="check-list">${checksHtml}</div>
    </div>
  `;

  $('#drawerAddTradeBtn').addEventListener('click', () => prefillTradeFromItem(item));
  $('#drawerBackdrop').classList.remove('hidden');
  $('#detailDrawer').classList.remove('hidden');
}

function closeDrawer() {
  $('#drawerBackdrop').classList.add('hidden');
  $('#detailDrawer').classList.add('hidden');
  state.selectedHash = null;
}

function renderLedger() {
  const { summary, trades } = state.overview.ledger;
  const batches = [summary.overall, ...summary.batches];
  $('#batchSummaryBody').innerHTML = batches
    .map((b) => `
      <tr style="${b.batchName === 'ALL' ? 'background:#101620;font-weight:600;' : ''}">
        <td>${b.batchName === 'ALL' ? '全部汇总' : escapeHtml(b.batchName)}</td>
        <td class="num">${b.tradeCount} 笔 / ${b.totalQty} 件</td>
        <td class="num">${fmtPrice(b.totalCostCny)}</td>
        <td class="num">${fmtPrice(b.soldProceedsCny)}</td>
        <td class="num">${fmtFold(b.actualWeightedDiscount)}</td>
        <td class="num">${b.medianDeviation != null ? `${b.medianDeviation >= 0 ? '+' : ''}${(b.medianDeviation * 10).toFixed(2)}折` : '—'}</td>
        <td class="num">${fmtPct(b.unsoldRatioPct)} (${fmtPrice(b.unsoldCostCny)})</td>
        <td class="num">${b.stagnant14dRatioPct != null ? `${b.stagnant14dRatioPct}% (${fmtPrice(b.stagnant14dCostCny)})` : '未满观察期'}</td>
      </tr>
    `)
    .join('');

  if (trades.length === 0) {
    $('#tradesBody').innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:20px;">暂无台账记录</td></tr>';
    return;
  }

  $('#tradesBody').innerHTML = trades
    .map((t) => {
      const totalCost = t.unit_buy_cost * t.quantity;
      const actualFold = t.actual_net_proceeds_cny > 0 ? totalCost / t.actual_net_proceeds_cny : null;
      const statusCls = t.status === 'sold' ? 'recommended' : (t.status === 'listed' ? 'watch' : 'insufficient_data');
      const nextActions = [];
      if (t.status === 'cooldown') nextActions.push(`<button class="btn small ghost" data-act="ready" data-id="${t.id}">标记可售</button>`);
      if (t.status === 'cooldown' || t.status === 'ready') nextActions.push(`<button class="btn small ghost" data-act="listed" data-id="${t.id}">标记已挂</button>`);
      const profit = t.mode === 'profit';
      const settled = profit && t.cash_cents != null;
      if (profit || t.status !== 'sold' || t.is_estimated_proceeds || !t.actual_net_proceeds_cny) {
        const label = profit && t.status === 'sold' ? (settled ? '核对回款' : '补录结算') : '录净到账';
        nextActions.push(`<button class="btn small primary" data-act="sell" data-id="${t.id}">${label}</button>`);
      }
      nextActions.push(`<button class="btn small danger" data-act="delete" data-id="${t.id}">删</button>`);

      return `
        <tr>
          <td>
            <div class="item-title">${escapeHtml(t.display_name)}</div>
            <div class="item-sub">${escapeHtml(t.batch_name)} · ${escapeHtml(t.note || t.market_hash_name)}</div>
          </td>
          <td class="num">
            <div>${t.quantity} 件 · ${fmtPrice(totalCost)}</div>
            <div class="item-sub">单价 ${fmtPrice(t.unit_buy_cost)}</div>
          </td>
          <td class="num">
            <div>参考 ${fmtPrice(t.buy_ref_steam_price)}</div>
            <div class="item-sub">预估 ${fmtFold(t.estimated_discount)}</div>
          </td>
          <td>
            <div>买 ${escapeHtml(t.bought_at)}</div>
            <div class="item-sub">可售 ${escapeHtml(t.tradable_at)}</div>
          </td>
          <td><span class="badge ${statusCls}">${t.status === 'sold' && (t.is_estimated_proceeds || !t.actual_net_proceeds_cny) ? '已售待核' : escapeHtml(tradeStatusLabel(t.status))}</span></td>
          <td class="num">
            <div>${t.actual_net_proceeds_cny ? fmtPrice(t.actual_net_proceeds_cny) : '—'}</div>
            <div class="item-sub">${actualFold ? fmtFold(actualFold) + (t.is_estimated_proceeds ? '(估)' : '') : '未售'}</div>
            ${profit && t.status === 'sold' ? `<div class="item-sub">${settled ? `实收 ${fmtPrice(t.cash_cents/100)} · 净利 ${fmtPrice((t.cash_cents-t.expense_cents)/100-totalCost)}` : '现金待结算'}</div>` : ''}
          </td>
          <td><div class="inline-actions" style="margin:0;">${nextActions.join('')}</div></td>
        </tr>
      `;
    })
    .join('');
}

function renderDataTab() {
  const dt = state.overview.steamdt;
  const srcLabel = {
    global_mcp_config: '本机全局 MCP 配置',
    local_db: '本地 SQLite',
    env: '环境变量',
    none: '未配置',
  }[dt.source] || dt.source;

  const demo = state.overview.demo;
  $('#offlineNote').classList.toggle('hidden', !demo);
  $('#keySettings').classList.toggle('hidden', demo);
  $('#clearKeyBtn').disabled = dt.source !== 'local_db';
  for (const el of $$('#schedulerForm input, #schedulerForm button, #loadLivePresetBtn, #loadArbitragePresetBtn, #syncSteamdtBtn, #batchWatchlistBtn, #steamdtSearchBtn, #steamdtSearchInput, #batchWatchlistInput')) el.disabled = demo;
  $('#steamdtStatus').textContent = demo ? '仅展示样例数据。可在离线导入区练习。' : dt.hasApiKey
    ? `已读取密钥 · 来源：${srcLabel}。实际连接结果以同步记录为准。`
    : '未读取到 API Key。可配置只读密钥或离线导入。';
  $('#steamdtForm').mcpUrl.value = dt.mcpUrl || 'https://mcp.steamdt.com/mcp';

  const sc = state.overview.scheduler;
  $('#schedulerStatusBox').innerHTML = `
    <div>定时巡检：<strong>${sc.enabled ? `运行中（每 ${sc.intervalMinutes} 分钟）` : '已关闭'}</strong> · 通知通道：${sc.hasWebhook ? `已配置（<code>${escapeHtml(sc.webhookMasked)}</code>）` : '未配置'}</div>
    <div class="item-sub" style="margin-top:4px;">最近运行：${escapeHtml(formatRunTime(sc.lastRunAt))} · ${escapeHtml(sc.lastMessage || sc.lastStatus)}</div>
  `;
  const sf = $('#schedulerForm');
  sf.enabled.checked = Boolean(sc.enabled);
  sf.intervalMinutes.value = sc.intervalMinutes || 60;

  const runs = sc.recentRuns || [];
  $('#patrolRunsBody').innerHTML = runs.length === 0
    ? '<tr><td colspan="4" style="text-align:center;color:var(--muted);padding:12px;">暂无巡检记录</td></tr>'
    : runs.map((r) => `
        <tr>
          <td>${escapeHtml(formatRunTime(r.finished_at))}</td>
          <td><span class="tag-muted">${r.trigger_source === 'scheduled' ? '定时' : '手动'}</span></td>
          <td><span class="badge ${r.status === 'ok' ? 'recommended' : 'rejected'}">${escapeHtml(r.status)}</span></td>
          <td title="${escapeHtml(r.message)}">${escapeHtml(r.message)}</td>
        </tr>
      `).join('');

  $('#coverageBody').innerHTML = state.overview.portfolio.items
    .map((it) => `
      <tr>
        <td>
          <div>${escapeHtml(it.display_name)}</div>
          <div class="item-sub">${escapeHtml(it.market_hash_name)}</div>
        </td>
        <td><span class="tag-muted">${escapeHtml(it.source)}</span></td>
        <td class="num">${it.liquidity.historyDays} 天</td>
        <td class="num">${it.liquidity.steamSellCount ?? '—'}</td>
        <td><button type="button" class="btn danger small" ${demo ? 'disabled' : ''} data-rm-hash="${escapeHtml(it.market_hash_name)}">移除</button></td>
      </tr>
    `)
    .join('');
}

const renderLab = setupLab({ $, api, escapeHtml, fmtPrice, fmtFold, fmtPct, decisionLabel, showToast,
  update(overview) { state.overview = overview; state.isPreviewing = false; renderAll(); },
});

function renderAll() {
  const profit = state.overview.mode === 'profit';
  for (const btn of $$('#modeSwitch button')) {
    btn.disabled = false;
    btn.setAttribute('aria-pressed', String(btn.dataset.mode === state.overview.mode));
  }
  document.body.dataset.mode = state.overview.mode;
  $('#modeSubtitle').textContent = profit ? '现金结算与收益测算 · 钱包余额不是现金' : '购游预算与饰品分析 · 仅本机使用';
  renderHome(state.overview, $, fmtPrice);
  $('#tradeHeading').textContent = profit ? '赚钱台账 · 登记买入' : '购游台账 · 登记买入';
  $('#tab-screener th:nth-child(4)').textContent = profit ? '假设压力净利 / ROI' : '冷却压力';
  if (!state.isPreviewing) renderLab(state.overview);
  $('#fillJsonSampleBtn').classList.toggle('hidden', !state.overview.demo);
  $('#fillCsvSampleBtn').classList.toggle('hidden', !state.overview.demo);
  renderKpis();
  renderActionQueue();
  populateStrategyForm(state.overview.strategy);
  renderScreenerTable();
  renderLedger();
  renderDataTab();
  if (state.selectedHash) openDrawer(state.selectedHash);
}

function switchTab(tabName) {
  $$('.tab-btn').forEach(b => {
    const active = b.dataset.tab === tabName;
    b.classList.toggle('active', active);
    if (active) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  $('#kpiStrip').classList.toggle('hidden', !['screener', 'ledger'].includes(tabName));
  window.scrollTo(0, 0);
  $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tabName}`));
}

async function refreshOverview() {
  state.isPreviewing = false;
  state.overview = await api('/api/overview');
  renderAll();
}

async function runSteamDTSync({ replaceWithLivePreset = false, preset = 'hot' } = {}) {
  const btns = [$('#quickSyncBtn'), $('#loadLivePresetBtn'), $('#loadArbitragePresetBtn'), $('#syncSteamdtBtn'), $('#batchWatchlistBtn')];
  btns.forEach((b) => { if (b) b.disabled = true; });
  const msg = replaceWithLivePreset
    ? (preset === 'arbitrage'
      ? '正在拉取 16 件中腰部流通饰品的实时多平台报价与 60 日 K 线（约 25 秒）…'
      : '正在拉取 10 件热门蓝筹饰品的实时多平台报价与 60 日 K 线（约 15 秒）…')
    : '正在同步当前监控池 SteamDT 实时行情…';
  showToast(msg);
  try {
    const res = await api('/api/steamdt/sync', {
      method: 'POST',
      body: JSON.stringify({ replaceWithLivePreset, preset }),
    });
    state.isPreviewing = false;
    state.overview = res.overview;
    renderAll();
    const sr = res.syncRes;
    if (sr.abortedReason) {
      showToast(`同步中止：${sr.abortedReason}（已更新 ${sr.updated}/${sr.requested}）`, true);
    } else if (sr.truncatedCount > 0) {
      showToast(`同步完成：更新 ${sr.updated}/${sr.requested} 件（警告：池内有 ${sr.truncatedCount} 件超上限未同步）`, true);
    } else {
      showToast(`同步完成：更新 ${sr.updated}/${sr.requested} 件（新拉 K 线 ${sr.klineFetchedCount} 件）`);
    }
  } catch (err) {
    await refreshOverview().catch(() => {});
    showToast(`同步失败：${err.message}`, true);
  } finally {
    btns.forEach((b) => { if (b) b.disabled = false; });
  }
}

function makeSampleJson() {
  const rows = [];
  const baseDate = new Date('2026-12-17T00:00:00Z');
  for (let i = 59; i >= 0; i -= 1) {
    const d = new Date(baseDate.getTime() - i * 86400000).toISOString().slice(0, 10);
    rows.push({
      trade_date: d,
      rep_price: Number((152.0 + Math.sin(i / 5) * 1.8).toFixed(2)),
      volume: 110 + (i % 25),
    });
  }
  return JSON.stringify(
    {
      items: [
        {
          market_hash_name: 'AK-47 | Slate (Factory New)',
          display_name: 'AK-47 | 板岩导入样例 (崭新出厂)',
          category: '步枪',
          buff_price: 97.5,
          steam_ask_price: 153.0,
          steam_bid_price: 147.8,
          top5_ask_volume: 115,
          candidate_daily_volume: 125,
          notes: '通过 JSON 导入的 60 天带成交量历史样例',
          history: rows,
        },
      ],
    },
    null,
    2
  );
}

function makeSampleCsv() {
  const lines = ['market_hash_name,display_name,category,buff_price,steam_ask_price,steam_bid_price,top5_ask_volume,candidate_daily_volume,trade_date,rep_price,volume'];
  const baseDate = new Date('2026-12-17T00:00:00Z');
  for (let i = 59; i >= 0; i -= 1) {
    const d = new Date(baseDate.getTime() - i * 86400000).toISOString().slice(0, 10);
    const p = (88.5 + Math.cos(i / 6) * 1.1).toFixed(2);
    const v = 90 + (i % 20);
    lines.push(`"M4A1-S | Printstream Sample (Field-Tested)","M4A1 | CSV导入样例 (久经沙场)","步枪",56.5,89.0,85.2,95,100,${d},${p},${v}`);
  }
  return lines.join('\n');
}

function bindEvents() {
  $$('.tab-btn').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));

  document.addEventListener('click', e => {
    const link = e.target.closest('[data-jump]');
    if (!link) return;
    e.preventDefault();
    jumpTo(link.dataset.jump, switchTab, state.overview?.demo);
  });
  $('#quickSyncBtn').addEventListener('click', () => {
    const { demo, steamdt, portfolio } = state.overview;
    if (demo) return switchTab('screener');
    if (!steamdt.hasApiKey) return jumpTo('key', switchTab);
    if (!portfolio.items.some(i => i.source !== 'demo')) return switchTab('data');
    runSteamDTSync();
  });
  $('#loadArbitragePresetBtn').addEventListener('click', () => {
    if (!window.confirm('将当前监控池替换为 16 件中腰部流通池并同步行情？（交易台账不受影响）')) return;
    runSteamDTSync({ replaceWithLivePreset: true, preset: 'arbitrage' });
  });
  $('#loadLivePresetBtn').addEventListener('click', () => {
    if (!window.confirm('将当前监控池替换为 10 件热门蓝筹池并同步行情？（交易台账不受影响）')) return;
    runSteamDTSync({ replaceWithLivePreset: true, preset: 'hot' });
  });
  $('#syncSteamdtBtn').addEventListener('click', () => runSteamDTSync({ replaceWithLivePreset: false }));

  $('#batchWatchlistBtn').addEventListener('click', async () => {
    const text = $('#batchWatchlistInput').value.trim();
    if (!text) return showToast('请先粘贴至少一个饰品英文 market_hash_name', true);
    const btn = $('#batchWatchlistBtn');
    btn.disabled = true;
    showToast('正在批量同步候选池并拉取 60 日 K 线…');
    try {
      const res = await api('/api/watchlist/batch', {
        method: 'POST',
        body: JSON.stringify({ text }),
      });
      state.overview = res.overview;
      renderAll();
      const sr = res.syncRes;
      if (sr.abortedReason) {
        showToast(`批量同步中止：${sr.abortedReason}（已完成 ${sr.updated}/${sr.requested}）`, true);
      } else {
        $('#batchWatchlistInput').value = '';
        showToast(`批量入池完成：更新 ${sr.updated}/${sr.requested} 件（新拉 K 线 ${sr.klineFetchedCount} 件）`);
      }
    } catch (err) {
      await refreshOverview().catch(() => {});
      showToast(`批量入池失败：${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  });

  // Action queue quick buttons
  $('#actionQueue').addEventListener('click', async (e) => {
    const buyBtn = e.target.closest('button[data-quick-buy]');
    if (buyBtn) {
      const item = state.overview.portfolio.items.find((x) => x.market_hash_name === buyBtn.dataset.quickBuy);
      if (item) prefillTradeFromItem(item);
      return;
    }
    const listBtn = e.target.closest('button[data-quick-list]');
    if (listBtn) {
      const id = Number(listBtn.dataset.quickList);
      const lp = listBtn.dataset.listPrice ? Number(listBtn.dataset.listPrice) : null;
      try {
        const res = await api(`/api/trades/${id}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'listed', listed_price_cny: lp }),
        });
        state.overview = res.overview;
        renderAll();
        showToast('已标记为「已挂未售」');
      } catch (err) {
        showToast(err.message, true);
      }
    }
  });

  $$('#decisionFilters .pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      $$('#decisionFilters .pill').forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');
      state.filter = pill.dataset.filter;
      renderScreenerTable();
    });
  });

  $('#searchInput').addEventListener('input', (e) => {
    state.search = e.target.value;
    renderScreenerTable();
  });

  $('#screenerBody').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-hash]');
    if (tr) openDrawer(tr.dataset.hash);
  });

  $('#closeDrawerBtn').addEventListener('click', closeDrawer);
  $('#drawerBackdrop').addEventListener('click', closeDrawer);

  // Instant strategy preview
  let evalTimer = null;
  let previewSeq = 0;
  $('#modeSwitch').addEventListener('click', async e => {
    const mode = e.target.closest('[data-mode]')?.dataset.mode;
    if (!mode || !state.overview || mode === state.overview.mode) return;
    if (!$('#planForm').canLeave()) return;
    if (state.isPreviewing && !confirm('切换将放弃未保存的策略预览，继续？')) return;
    const form = $('#tradeForm');
    if (form.market_hash_name.value && !confirm('切换将清空未提交的买入表单，继续？')) return;
    clearTimeout(evalTimer);
    previewSeq++;
    const buttons = $$('#modeSwitch button');
    buttons.forEach(btn => { btn.disabled = true; });
    try {
      const overview = await api('/api/mode', { method: 'PUT', body: JSON.stringify({ mode }) });
      state.overview = overview;
      form.reset();
      form.bought_at.value = localDateStr();
      form.batch_name.value = `${localDateStr().slice(0,7)}-B2`;
      renderAll();
      switchTab('lab');
      showToast(mode === 'profit' ? '已切换到赚钱测算，购游计划已保留' : '已切换到购游省钱，赚钱台账已保留');
    } catch (err) { showToast(err.message, true); }
    finally { buttons.forEach(btn => { btn.disabled = false; }); }
  });
  $('#strategyForm').addEventListener('input', () => {
    clearTimeout(evalTimer);
    const seq = ++previewSeq;
    evalTimer = setTimeout(async () => {
      try {
        const strat = readStrategyForm();
        const preview = await api('/api/evaluate', {
          method: 'POST',
          body: JSON.stringify({ strategy: strat }),
        });
        if (seq !== previewSeq) return;
        state.isPreviewing = true;
        state.overview = preview;
        renderAll();
      } catch (err) {
        showToast(err.message, true);
      }
    }, 180);
  });

  $('#saveStrategyBtn').addEventListener('click', async () => {
    clearTimeout(evalTimer);
    previewSeq++;
    try {
      const strat = readStrategyForm();
      state.isPreviewing = false;
      state.overview = await api('/api/strategy', { method: 'PUT', body: JSON.stringify(strat) });
      renderAll();
      showToast('策略参数已保存到本地 SQLite');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('#resetStrategyBtn').addEventListener('click', async () => {
    clearTimeout(evalTimer);
    previewSeq++;
    try {
      state.isPreviewing = false;
      state.overview = await api('/api/strategy/reset', { method: 'POST' });
      renderAll();
      showToast('已恢复默认策略参数');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Ledger create
  const today = localDateStr();
  $('#tradeForm').bought_at.value = today;
  $('#tradeForm').batch_name.value = `${today.slice(0, 7)}-B2`;
  $('#tradeForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = Object.fromEntries(fd.entries());
    if (!payload.tradable_at) delete payload.tradable_at;
    try {
      const res = await api('/api/trades', { method: 'POST', body: JSON.stringify(payload) });
      state.overview = res.overview;
      renderAll();
      e.target.reset();
      e.target.bought_at.value = localDateStr();
      e.target.batch_name.value = payload.batch_name;
      showToast('已记入复盘台账，并同步更新持仓与待办');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('#tradesBody').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const act = btn.dataset.act;
    try {
      if (act === 'ready' || act === 'listed') {
        const res = await api(`/api/trades/${id}`, { method: 'PATCH', body: JSON.stringify({ status: act }) });
        state.overview = res.overview;
        renderAll();
        showToast(`状态已更新为「${tradeStatusLabel(act)}」`);
      } else if (act === 'delete') {
        if (!window.confirm('确认永久删除这条台账记录？')) return;
        const res = await api(`/api/trades/${id}`, { method: 'DELETE' });
        state.overview = res.overview;
        renderAll();
        showToast('已删除该条记录');
      } else if (act === 'sell') {
        const t = state.overview.ledger.trades.find((x) => x.id === id);
        if (!t) return;
        const sf = $('#sellForm');
        sf.elements.namedItem('id').value = id;
        sf.sold_at.value = t.sold_at || localDateStr();
        sf.actual_net_proceeds_cny.value = t.status === 'sold' && !t.is_estimated_proceeds ? t.actual_net_proceeds_cny ?? '' : '';
        sf.is_estimated_proceeds.checked = false;
        $('#cashFields').disabled = t.mode !== 'profit';
        $('#cashFields').classList.toggle('hidden', t.mode !== 'profit');
        sf.settled.checked = t.cash_cents != null;
        sf.settled.disabled = sf.settled.checked;
        sf.cashReceived.value = t.cash_cents == null ? '' : t.cash_cents / 100;
        sf.cashExpenses.value = (t.expense_cents ?? 0) / 100;
        syncSettlementFields();
        sf.note.value = t.note || '';
        $('#sellModalMeta').textContent = `${t.display_name} × ${t.quantity} 件（总实付 ${fmtPrice(t.unit_buy_cost * t.quantity)}）`;
        $('#sellModalBackdrop').classList.remove('hidden');
      }
    } catch (err) {
      showToast(err.message, true);
    }
  });

  function syncSettlementFields() {
    const sf = $('#sellForm');
    sf.cashReceived.disabled = sf.cashExpenses.disabled = !sf.settled.checked;
    sf.is_estimated_proceeds.disabled = sf.settled.checked;
    if (sf.settled.checked) sf.is_estimated_proceeds.checked = false;
  }
  $('#sellForm').settled.onchange = syncSettlementFields;
  $('#cancelSellBtn').addEventListener('click', () => $('#sellModalBackdrop').classList.add('hidden'));
  $('#sellForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const sf = e.target;
    const id = Number(sf.elements.namedItem('id').value);
    try {
      const res = await api(`/api/trades/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'sold',
          sold_at: sf.sold_at.value,
          actual_net_proceeds_cny: Number(sf.actual_net_proceeds_cny.value),
          is_estimated_proceeds: sf.is_estimated_proceeds.checked,
          ...(sf.settled.checked ? { cashReceived: Number(sf.cashReceived.value), cashExpenses: Number(sf.cashExpenses.value) } : {}),
          note: sf.note.value,
        }),
      });
      $('#sellModalBackdrop').classList.add('hidden');
      state.overview = res.overview;
      renderAll();
      showToast(sf.is_estimated_proceeds.checked ? '仅记录估算，未计入实际折扣' : '已核实售出净到账并刷新批次综合折扣');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Watchlist search & add
  $('#steamdtSearchBtn').addEventListener('click', async () => {
    const q = $('#steamdtSearchInput').value.trim();
    if (!q) return showToast('请输入搜索关键词', true);
    const box = $('#searchResultsBox');
    box.classList.remove('hidden');
    box.innerHTML = '<div class="hint">正在通过 SteamDT MCP 搜索…</div>';
    try {
      const res = await api(`/api/steamdt/search?q=${encodeURIComponent(q)}`);
      const list = res.results || [];
      if (list.length === 0) {
        box.innerHTML = `<div class="hint">未找到匹配饰品。${res.raw ? escapeHtml(JSON.stringify(res.raw).slice(0, 120)) : ''}</div>`;
        return;
      }
      box.innerHTML = list.slice(0, 15).map((r) => {
        const hash = r.marketHashName || r.market_hash_name || r.enName || '';
        const name = r.name || r.cnName || hash;
        return `
          <div class="queue-row">
            <div class="queue-row-main">
              <div class="item-title">${escapeHtml(name)}</div>
              <div class="item-sub">${escapeHtml(hash)}</div>
            </div>
            <button type="button" class="btn primary small" data-add-hash="${escapeHtml(hash)}" data-add-name="${escapeHtml(name)}">加入监控并同步</button>
          </div>
        `;
      }).join('');
    } catch (err) {
      box.innerHTML = `<div class="hint" style="color:#ff7b72;">${escapeHtml(err.message)}</div>`;
    }
  });

  $('#searchResultsBox').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-add-hash]');
    if (!btn) return;
    btn.disabled = true;
    btn.textContent = '同步中…';
    try {
      const res = await api('/api/watchlist/add', {
        method: 'POST',
        body: JSON.stringify({
          market_hash_name: btn.dataset.addHash,
          display_name: btn.dataset.addName,
        }),
      });
      state.overview = res.overview;
      renderAll();
      showToast(`已加入监控并同步 60 日 K 线：${btn.dataset.addName}`);
      btn.textContent = '已加入';
    } catch (err) {
      showToast(err.message, true);
      btn.disabled = false;
      btn.textContent = '加入监控并同步';
      await refreshOverview().catch(() => {});
    }
  });

  $('#coverageBody').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-rm-hash]');
    if (!btn) return;
    try {
      const res = await api(`/api/watchlist/${encodeURIComponent(btn.dataset.rmHash)}`, { method: 'DELETE' });
      state.overview = res.overview;
      renderAll();
      showToast('已从监控池移除');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Scheduler & Webhook
  $('#schedulerForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const payload = {
      enabled: f.enabled.checked,
      intervalMinutes: Number(f.intervalMinutes.value),
    };
    if (f.webhookUrl.value.trim()) payload.webhookUrl = f.webhookUrl.value.trim();
    try {
      const res = await api('/api/scheduler', { method: 'PUT', body: JSON.stringify(payload) });
      state.overview = res.overview;
      f.webhookUrl.value = '';
      renderAll();
      showToast(payload.enabled ? `定时巡检已开启（每 ${payload.intervalMinutes} 分钟）` : '定时巡检已保存（关闭状态）');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('#testWebhookBtn').addEventListener('click', async () => {
    if (!confirm('将向所填地址或已保存的通知通道发送一条真实测试消息，继续？')) return;
    const wh = $('#schedulerForm').webhookUrl.value.trim();
    try {
      await api('/api/scheduler/test-webhook', { method: 'POST', body: JSON.stringify({ webhookUrl: wh }) });
      showToast('测试推送已发送成功');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Import & Demo reset
  $('#fillJsonSampleBtn').addEventListener('click', () => {
    $('#importFormat').value = 'json';
    $('#importTextarea').value = makeSampleJson();
  });
  $('#fillCsvSampleBtn').addEventListener('click', () => {
    $('#importFormat').value = 'csv';
    $('#importTextarea').value = makeSampleCsv();
  });
  $('#importFileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    $('#importTextarea').value = await file.text();
    $('#importFormat').value = file.name.toLowerCase().endsWith('.csv') ? 'csv' : 'json';
  });
  $('#runImportBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/import', {
        method: 'POST',
        body: JSON.stringify({
          format: $('#importFormat').value,
          payload: $('#importTextarea').value,
        }),
      });
      state.overview = res.overview;
      renderAll();
      showToast(`导入成功：${res.result.itemsProcessed} 件饰品，${res.result.historyRowsProcessed} 条日行情`);
      switchTab('screener');
    } catch (err) {
      showToast(err.message, true);
    }
  });
  $('#resetDemoBtn').addEventListener('click', async () => {
    if (!window.confirm('仅重置独立演示库中的行情和台账，确认继续？')) return;
    try {
      const res = await api('/api/demo/reset', {
        method: 'POST',
        body: JSON.stringify({ confirm: true }),
      });
      state.overview = res.overview;
      renderAll();
      showToast('已切换回内置 10 件演示饰品与 5 笔批次台账');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('#clearKeyBtn').addEventListener('click', () => {
    if (confirm('删除当前数据库中的密钥覆盖，回退到环境变量或全局 MCP 配置？旧备份仍可能包含密钥。')) saveKey('');
  });
  $('#steamdtForm').addEventListener('submit', e => {
    e.preventDefault();
    const key = e.target.apiKey.value.trim();
    if (!key) return showToast('请输入密钥，或选择清除本地覆盖', true);
    saveKey(key);
  });
  async function saveKey(apiKey) {
    const f = $('#steamdtForm');
    const payload = { mcpUrl: f.mcpUrl.value, apiKey };
    try {
      const saved = await api('/api/steamdt', { method: 'PUT', body: JSON.stringify(payload) });
      state.overview.steamdt = saved;
      f.apiKey.value = '';
      renderDataTab();
      renderHome(state.overview, $, fmtPrice);
      showToast(apiKey ? '只读密钥已保存，请同步验证' : '已清除数据库中的密钥覆盖');
    } catch (err) {
      showToast(err.message, true);
    }
  }
}

bindEvents();
refreshOverview().catch((err) => showToast(`加载失败: ${err.message}`, true));
// Re-evaluate freshness locally without making additional market requests.
setInterval(() => {
  if (document.hidden || !state.overview || state.isPreviewing || document.activeElement?.matches('input,select,textarea')) return;
  refreshOverview().catch(err => showToast(err.message, true));
}, 60000);
