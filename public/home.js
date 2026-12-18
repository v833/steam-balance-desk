// Shortcuts never save settings or start a sync. Only the destination form can do that.
export function jumpTo(name, switchTab, demo) {
  const targets = {
    plan: ['lab', '#planPanel', '#planForm fieldset:not(:disabled) input'],
    key: ['data', '#keySettings', '#steamdtForm [name=apiKey]'],
    paper: ['lab', '#paperPanel', '#paperItem'],
    replay: ['lab', '#replayPanel', '#replayItem'],
    import: ['data', '#importPanel', '#importTextarea'],
    budget: ['screener', '.param-panel', '[name=roundBudgetCny]'],
  };
  const [tab, section, input] = targets[name] || [name];
  switchTab(tab);
  if (!section || (demo && name === 'key')) return;
  if (name === 'key') document.querySelector(section).open = true;
  const focus = document.querySelector(input);
  focus.focus({ preventScroll: true });
  (name === 'budget' ? focus : document.querySelector(section)).scrollIntoView({ block: 'center' });
}

export function renderHome({ mode, demo, steamdt, portfolio, lab, actionQueue }, $, price) {
  const profit = mode === 'profit';
  const hasKey = steamdt.hasApiKey;
  const { totalItems, recommendedCount } = portfolio.summary;
  const hasPlan = profit ? lab.plan.recoveryPct > 0 : lab.plan.target > 0;
  const hasPool = portfolio.items.some(item => demo || item.source !== 'demo');
  const ready = hasPool && portfolio.items.some(item => item.source !== 'demo' && item.quoteFresh && item.historyFresh);
  const guide = [
    ['plan', profit ? '设置回款假设' : '设置购游目标', profit ? (hasPlan ? `假设回款 ${lab.plan.recoveryPct}% · 不计入实收` : '未填写时不推荐买入') : (hasPlan ? `目标 ${price(lab.plan.target)} · 可随时修改` : '填写愿望单和优惠后的价格'), hasPlan],
    demo ? ['replay', '查看历史风险', '样例行情 · 了解冷却期内的价格变化', false]
      : hasPool ? ['screener', '检查选品条件', ready ? '查看折扣、成交量与风控明细' : '检查报价时效和缺失数据', ready]
      : [hasKey ? 'data' : 'key', '添加监控饰品', hasKey ? '已读取密钥，搜索饰品或导入文件' : '配置 SteamDT 或导入自己的行情', false],
    [hasPool ? 'paper' : 'data', '尝试模拟交易', lab.orders.length ? `已模拟 ${lab.orders.length} 件 · 不动用真钱` : hasPool ? '用虚拟本金试算一件饰品' : '需要先添加一件饰品', lab.orders.length > 0],
  ];
  $('#stepsHeading').textContent = demo ? '演示指引' : '使用指引';
  $('#setupSteps').innerHTML = guide.map(([target, label, detail, complete], i) =>
    `<button class="step ${complete ? 'done' : ''}" data-jump="${target}"><i>${complete ? '✓' : `0${i + 1}`}</i><span>${label}<small>${detail}</small></span><b>›</b></button>`).join('');
  $('#deskDate').textContent = `北京时间  /  ${portfolio.today}`;
  $('#poolCount').textContent = totalItems;
  $('#matchCount').textContent = recommendedCount;
  $('#dueCount').textContent = actionQueue.sellReminders.length;
  $('#budgetLeft').textContent = price(portfolio.budget.available);
  $('#feedStatus').textContent = demo ? '样例行情' : !hasKey ? '未接入 SteamDT' : !hasPool ? '监控池为空' : portfolio.marketError || !ready ? '行情待刷新' : '已获取行情';
  $('#feedStatus').classList.toggle('ready', !demo && ready && !portfolio.marketError);
  $('#quickSyncBtn').textContent = demo ? '查看样例' : !hasKey ? '配置行情' : !hasPool ? '添加饰品' : '刷新行情';
  $('#quickSyncBtn').disabled = false;
}
