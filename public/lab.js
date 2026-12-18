export function setupLab({ $, api, update, escapeHtml: esc, fmtPrice: price, fmtFold: fold, fmtPct: pct, decisionLabel, showToast }) {
  const form = $('#planForm');
  let replayRequest = 0;
  let dirty = false;
  let mode;
  function scenarioHint() {
    const rate = Number(form.elements.recoveryPct.value);
    const fee = Number(form.elements.feePct.value);
    const extra = Number(form.elements.extraPerItem.value);
    $('#scenarioHint').textContent = rate > 0
      ? `每件净余额 ¥100，按假设扣费后可覆盖买入成本 ${price(rate * (1 - fee / 100) - extra)}。仅作试算，不代表可提现。`
      : '回款比例未设置，暂停赚钱推荐。';
  }
  form.addEventListener('input', () => { dirty = true; scenarioHint(); });
  form.canLeave = () => !dirty || confirm('当前计划有未保存的修改，放弃这些修改并切换模式？');
  async function request(path, data, method = 'POST') {
    try {
      const response = await api(`/api/${path}`, { method, body: JSON.stringify(data) });
      if (path === 'plan') dirty = false;
      update(response);
      showToast(path === 'plan' ? '当前模式的设置已保存' : '模拟盘已更新，未发生真实交易');
    } catch (err) { showToast(err.message, true); }
  }
  form.addEventListener('submit', e => {
    e.preventDefault();
    const values = Object.fromEntries(new FormData(form));
    for (const key of Object.keys(values)) if (key !== 'game') values[key] = Number(values[key]);
    values.auto = form.elements.auto.checked;
    request('plan', values, 'PUT');
  });
  $('#paperBuy').onclick = () => request('paper/buy', { hash: $('#paperItem').value });
  $('#paperItem').onchange = () => { $('#paperBuy').disabled = $('#paperItem').selectedOptions[0]?.dataset.fresh !== 'yes'; };
  $('#paperManual').onclick = () => {
    const cost = prompt('手动试算：请输入刚核实的国内单件买入价（不使用旧报价）');
    if (!cost) return;
    const ask = prompt('请输入刚核实的 Steam 卖一价（买家支付总价）');
    if (ask) request('paper/buy', { hash: $('#paperItem').value, verifiedQuote: { cost: Number(cost), ask: Number(ask) } });
  };
  $('#backtestBtn').onclick = async () => {
    if (dirty) return showToast('请先保存模拟设置', true);
    try {
      const requestedMode = mode;
      const r = await api('/api/backtest');
      if (requestedMode !== mode) return;
      $('#backtestResult').innerHTML = r.sold + r.pending + r.skipped ? stats([['虚拟投入',price(r.spent)],['未售成本',price(r.unsoldCost)],['已售 / 待售',`${r.sold} / ${r.pending}`],['模拟净余额',price(r.wallet)],mode === 'profit' ? ['已售假设净利',price(r.estimatedProfit)] : ['已售折扣',fold(r.discount)],['本金不足跳过',r.skipped]]) : '<span>还没有可回放的推荐。仅有历史 K 线时请看价格风险表。</span>';
    } catch (err) { showToast(err.message, true); }
  };
  $('#paperReset').onclick = () => {
    if (confirm('只清空当前模式的模拟买卖和曲线，不影响真实台账及另一模式。确认？')) request('paper/reset', { confirm: true });
  };
  $('#paperRows').onclick = event => {
    const id = Number(event.target.closest('[data-bid]')?.dataset.bid);
    if (!id) return;
    const input = prompt('请输入刚在 Steam 核实的最高求购价（买一），不要填在售价。仅用于模拟。');
    if (input) request('paper/bid', { id, bid: Number(input) });
  };
  async function replay() {
    const seq = ++replayRequest;
    try {
      const rows = await api(`/api/replay?hash=${encodeURIComponent($('#replayItem').value)}`);
      if (seq !== replayRequest) return;
      $('#replayRows').innerHTML = rows.map(r => `<tr><td>T+${r.days}</td><td>${r.n}</td>${[r.median,r.p10,r.tail,r.worst,r.reachable].map(v => `<td class="num">${pct(v,2)}</td>`).join('')}</tr>`).join('');
    } catch (err) { $('#replayRows').textContent = err.message; }
  }
  $('#replayItem').onchange = replay;
  function stats(values) {
    return values.map(([k,v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('');
  }
  function options(el, items, all = false) {
    const prev = el.value;
    el.replaceChildren();
    if (all) el.add(new Option('整个监控池', ''));
    for (const it of items) {
      const fresh = it.source === 'demo' || (it.quoteFresh && it.historyFresh);
      const opt = new Option(`${it.display_name} · ${all ? '' : `${fresh ? price(it.prices.bestBuy) : '需手填'} · `}${decisionLabel(it.decision)}`, it.market_hash_name);
      opt.dataset.fresh = fresh ? 'yes' : 'no';
      el.add(opt);
    }
    if (items.some(it => it.market_hash_name === prev)) el.value = prev;
  }
  function curve(lab) {
    if (!lab.curve.length) return '';
    const points = [{ cash: lab.plan.capital, wallet: 0 }, ...lab.curve];
    const scale = Math.max(1, lab.plan.capital, lab.wallet);
    const line = (key,color) => `<polyline fill="none" stroke="${color}" stroke-width="2" points="${points.map((p,i) => `${i*600/(points.length-1)},${102-p[key]/scale*100}`).join(' ')}"/>`;
    return `<svg viewBox="0 0 600 105" aria-label="模拟资金变化">${line('cash','#58a6ff')}${line('wallet','#56d364')}</svg><p class="hint">按变动日排列 · <span style="color:#58a6ff">剩余本金</span> / <span style="color:#56d364">累计模拟余额</span> · ${lab.curve[0].day} 至 ${lab.curve.at(-1).day}</p>`;
  }
  return function render({ lab, portfolio, demo, mode: next, cash }) {
    if (mode !== next) dirty = false;
    mode = next;
    const profit = mode === 'profit';
    const { plan, savings: s } = lab;
    for (const [selector, hidden] of [['#savingsFields',profit], ['#profitFields',!profit]]) {
      $(selector).disabled = hidden;
      $(selector).classList.toggle('hidden', hidden);
    }
    $('#savingsHelp').classList.toggle('hidden',profit);
    $('#profitHelp').classList.toggle('hidden',!profit);
    $('#goalBar').classList.toggle('roi', profit);
    $('#planHeading').textContent = profit ? '赚钱模式 · 测算假设' : '想买什么游戏？';
    $('#goalTag').textContent = (demo ? '演示数据' : '本机台账') + (profit ? '   /   现金结算' : '   /   购游进度');
    form.querySelector('button[type=submit]').textContent = profit ? '保存收益假设与模拟设置' : '保存购游计划与模拟设置';
    if (!dirty) for (const [key, value] of Object.entries(plan)) {
      const control = form.elements.namedItem(key);
      if (control) control[control.type === 'checkbox' ? 'checked' : 'value'] = value;
    }
    $('#modeTag').textContent = demo ? '离线演示' : '个人版';
    $('#resetDemoBtn').classList.toggle('hidden', !demo);
    if (profit) {
      scenarioHint();
      $('#goalTitle').textContent = '已结算现金净利';
      $('#goalAmount').textContent = price(cash.profit);
      $('#goalCaption').textContent = `已结算 ${cash.settled} 笔 · ${plan.recoveryPct ? `假设回款 ${plan.recoveryPct}% 仅用于测算` : '未设回款比例，暂停推荐'}`;
      $('#ringLabel').textContent = '实际收益率';
      $('#goalPercent').textContent = pct(cash.roi, 2);
      $('#goalStats').innerHTML = stats([['已收现金',price(cash.revenue)],['对应采购成本',price(cash.cost)],['另付费用',price(cash.expenses)],['待结算成本',price(cash.pending)]]);
      $('#goalHint').textContent = '只计入台账中确认的现金回款，扣除采购成本和另付费用。Steam 余额不能直接提现。';
    } else {
      const coverage = plan.target ? s.covered / plan.target * 100 : 0;
      $('#goalTitle').textContent = plan.game || '我的购游计划';
      $('#goalAmount').textContent = price(s.remaining);
      $('#goalCaption').textContent = plan.target ? `可用余额 · 计划实付 ${price(plan.target)}` : '可用余额 · 尚未设置购游目标';
      $('#ringLabel').textContent = '目标覆盖率';
      $('#goalPercent').textContent = plan.target ? pct(Math.floor(coverage * 10) / 10, 1) : '—';
      $('#goalBar').style.setProperty('--coverage', `${coverage}%`);
      $('#goalStats').innerHTML = stats([['计划可覆盖',price(s.covered)],['还差',price(s.gap)],['本次预计少花',price(s.projectedSaving)],['消费后已省',s.reconcile ? '需核对' : price(s.savedOnUsed)]]);
      $('#goalHint').textContent = s.reconcile ? '累计消费超过核实入账，请先修正台账或已用金额。' : lab.reserved ? `未售与待核预计 ${price(lab.reserved)}，仅为限购预留。尚未消费的余额不计入已省。` : '从台账中核实钱包入账，购游后更新累计消费。只有已用部分才计入节省。';
    }
    $('#paperStats').innerHTML = stats([['剩余虚拟本金',price(lab.cash)],['未售成本',price(lab.pending)],['模拟净余额',price(lab.wallet)],profit ? ['已售假设净利',price(lab.estimatedProfit)] : ['已售折扣',fold(lab.discount)],['模拟售出 / 总数',`${lab.sold} / ${lab.orders.length}`],['已售平均持有',lab.avgDays == null ? '—' : `${lab.avgDays} 天`],['到期 14 天未售',price(lab.stagnant)],['90 天报价快照',lab.observations]]);
    $('#paperCurve').innerHTML = curve(lab);
    const available = portfolio.items.filter(it => demo || it.source !== 'demo');
    $('#paperReset').disabled = !lab.orders.length;
    $('#paperNote').textContent = demo ? '使用固定样例练习，结果只留在演示库，不代表当前行情。' : '到期后以核对过的买一价扣滑点，达到保护价才模拟出售。模拟余额不可再投入。';
    $('#paperBuy').textContent = demo ? '按样例模拟 1 件' : '按新报价模拟 1 件';
    options($('#paperItem'), available);
    if (!available.length) $('#paperItem').add(new Option('请先添加监控饰品', ''));
    $('#paperItem').disabled = !available.length;
    $('#paperItem').onchange();
    $('#paperManual').disabled = !available.length;
    $('#backtestResult').textContent = '';
    $('#paperRows').innerHTML = lab.orders.map(o => `<tr><td>${esc(o.name)}<br><span class="tag-muted">${o.manual ? '手动' : '自动'} · ${esc(decisionLabel(o.decision))}</span></td><td>${o.bought}<br>${o.unlock}</td><td>${price(o.cost)}<br>${price(o.floor)}</td><td>${o.days} 天</td><td>${o.sold ? `${price(o.net)} · ${o.sold}${profit ? `<br>假设净利 ${price(o.estimatedProfit)}` : ''}` : portfolio.today < o.unlock ? '冷却中' : `<button class="btn small" data-bid="${o.id}">核对买一 · 滑点 ${o.slippage}%</button>`}</td></tr>`).join('') || `<tr><td colspan="5" class="empty-state">${available.length ? '还没有模拟记录。选一件饰品试算，不写入真实台账。' : '没有可模拟的饰品。<button class="text-btn" data-jump="data">去配置监控池 →</button>'}</td></tr>`;
    options($('#replayItem'), portfolio.items, true);
    replay();
  };
}
