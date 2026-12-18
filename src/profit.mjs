// All settlement arithmetic is in cents. These are hypothetical receipts, not wallet withdrawals.
export const PROFIT_DEFAULTS = { recoveryPct: 0, feePct: 0, extraPerItem: 0, minRoiPct: 3 };
const cents = x => Math.round(x * 100);
const basis = x => Math.round(x * 100);
const ratio = (profit, cost) => cost ? Math.round(profit * 10000 / cost) / 100 : null;

export function estimate(walletCents, costCents, plan) {
  if (!plan.recoveryPct) return null;
  const gross = Math.floor(walletCents * basis(plan.recoveryPct) / 10000);
  const receipts = Math.floor(gross * (10000 - basis(plan.feePct)) / 10000);
  const total = costCents + cents(plan.extraPerItem);
  const profit = receipts - total;
  return { receipts: receipts / 100, profit: profit / 100, roi: ratio(profit, total),
    passes: profit > 0 && profit * 10000 >= total * basis(plan.minRoiPct) };
}

export function evaluateProfit(item, cfg, plan) {
  const { bestBuy, steamAsk, steamBid, stressPrice, p30Low25 } = item.prices;
  const buy = price => Math.ceil(price * (100 + plan.slippage) - 1e-8);
  const net = price => Math.floor(Math.floor(price * (100 - plan.slippage) + 1e-8) / cfg.steamFeeFactor + 1e-8);
  const cost = buy(bestBuy);
  const instant = estimate(net(steamAsk), cost, plan);
  const conservative = Math.min(steamAsk, steamBid, stressPrice, p30Low25);
  const stress = conservative > 0 ? estimate(net(conservative), cost, plan) : null;
  const passed = Boolean(stress?.passes);
  const detail = !instant ? '请先设置假设回款比例' : !stress ? '缺少有效买一或压力价格，不能判断现金盈亏'
    : `每件压力净利 ¥${stress.profit.toFixed(2)}，ROI ${stress.roi}%（须盈利且 ≥ ${plan.minRoiPct}%）`;
  item.profit = { instant, stress, cost: cost / 100 + plan.extraPerItem };
  item.checks.push({ code: 'profit', label: '现金收益测算（非实际回款）', detail, severity: stress ? 'hard' : 'soft', passed });
  if (!passed) {
    (stress ? item.hardFailures : item.softWarnings).unshift(detail);
    if (item.decision === 'recommended' || item.decision === 'watch') item.decision = stress ? 'rejected' : 'watch';
    item.position.suggestedQty = 0;
  }
  // Invert the exact same conservative model for the displayed buy-price ceiling.
  if (stress && item.prices.maxAcceptableBuyPrice) {
    const receipts = cents(stress.receipts);
    const cap = Math.min(receipts - 1, Math.floor(receipts * 10000 / (10000 + basis(plan.minRoiPct)))) - cents(plan.extraPerItem);
    const max = Math.floor(cap * 10000 / (10000 + basis(plan.slippage))) / 100;
    item.prices.maxAcceptableBuyPrice = max > 0 ? Math.min(item.prices.maxAcceptableBuyPrice, max) : null;
  } else item.prices.maxAcceptableBuyPrice = null;
}

export function cashSummary(trades) {
  let revenue = 0, cost = 0, expenses = 0, pending = 0, settled = 0;
  for (const t of trades) {
    if (t.mode !== 'profit' || t.status !== 'sold') continue;
    const purchase = cents(t.unit_buy_cost) * t.quantity;
    if (t.is_estimated_proceeds || t.cash_cents == null) { pending += purchase; continue; }
    revenue += t.cash_cents;
    expenses += t.expense_cents;
    cost += purchase;
    settled++;
  }
  const profit = revenue - cost - expenses;
  return { settled, revenue: revenue / 100, cost: cost / 100, expenses: expenses / 100,
    profit: profit / 100, roi: ratio(profit, cost + expenses), pending: pending / 100 };
}
