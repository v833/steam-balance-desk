<p align="center"><img src="public/mark.svg" alt="" width="60"></p>
<h1 align="center">Steam Balance Desk</h1>
<p align="center">在本机管理购游预算，先模拟 CS2 饰品交易，再核对实际花费与回款。</p>
<p align="center"><strong>v2.2</strong> · Node.js ≥ 22.13 · 内置 SQLite · 无第三方 npm 依赖</p>
<p align="center"><a href="#快速开始">快速开始</a> · <a href="docs/SETUP.md">使用与配置指南</a> · <a href="docs/REFERENCE.md">风控、计算与 API</a> · <a href="https://github.com/v833/steam-balance-desk/actions/workflows/ci.yml">自动化测试</a></p>

![购游模式：愿望单覆盖率、预算、操作指引和模拟交易（离线演示数据）](docs/images/overview.png)

> 截图仅为离线样例。工具不代下单、不自动上架，不需要 Steam 密码、Cookie、Steam Guard 或 maFile。**Steam 钱包余额不能直接提现，估算不代表实际收益。**

## 快速开始

安装 [Node.js](https://nodejs.org/) 22.13 或更高版本。无需登录 GitHub，直接[下载源码 ZIP](https://github.com/v833/steam-balance-desk/archive/refs/heads/main.zip)，解压后在包含 `package.json` 的目录执行 `npm run demo`。也可以使用 Git：

```sh
git clone https://github.com/v833/steam-balance-desk.git
cd steam-balance-desk
npm run demo
```

1. 打开终端输出的**完整本机链接**，包括 `#token=` 后的部分。不要转发链接。无需 `npm install`，也无需密钥。
2. 在「总览」点「尝试模拟交易」，选择一件样例饰品，点「按样例模拟 1 件」。模拟只扣虚拟本金，不会下单。切换到「赚钱测算」可看到另一套独立模拟盘。
3. 用 `Ctrl+C` 停止演示，执行 `npm start` 进入个人版。用新链接访问，按[配置指南](docs/SETUP.md)添加监控饰品或导入自己的行情。

| 命令 | 场景 | 默认端口 / 数据 |
| --- | --- | --- |
| `npm run demo` | 离线体验，禁用行情请求及外部推送 | 4174 · `data/demo.db` |
| `npm start` | 个人版，读取系统环境变量 | 4173 · `data/steam-balance.db` |
| `npm run start:local` | 个人版，额外读取项目根目录 `.env` | 同一个人库 · [配置模板](.env.example) |
| `npm test` | 本地回归测试 | 内存库和临时目录 |

## 选择工作模式

| | 购游省钱 | 赚钱测算 |
| --- | --- | --- |
| 先填写 | 游戏名、优惠后实付价、已用余额 | 假设回款比例、额外费用、最低收益率 |
| 看什么 | 目标覆盖率、差额、已消费部分节省金额 | 压力情景净利、实际现金净利与收益率 |
| 什么时候算实现 | 钱包净额已核实且确实用于购游 | 另有现金结算，并在台账手动确认 |
| 保护规则 | 非零目标按余额缺口限制采购 | 未填回款比例不推荐，压力净利须为正且收益率达标 |

两套计划、策略、台账及模拟订单分开保存，行情、巡检和真实资金占用共用。切换模式会影响同一数据库的其他页面及后续巡检。

## 数据与安全

- **没有推荐也可能是正常结果。** 报价过期、真实成交量、买一价或前五档卖压缺失时，系统不会把挂单深度当成成交。点「选品」中的饰品查看具体原因。
- **回放不等于成交。** 历史回放比较冷却期内价格变化；推荐回测只使用实际记录过的信号，空结果不会用今天的行情补造。
- **公开反馈前请脱敏。** 提交 Issue 或 PR 时请使用演示数据，不要上传启动链接、API Key、Webhook 地址、个人台账或数据库备份。
- **仅本机使用。** 访问范围为 `127.0.0.1`，不应将服务或数据库暴露到公网。`.env`、本地数据库、备份和日志不属于仓库。页面保存的密钥和通知地址未加密。

[首次使用、SteamDT 与通知配置、备份恢复、常见问题](docs/SETUP.md) · [详细计算口径及接口](docs/REFERENCE.md) · [Steam 订户协议第 3.C 节](https://store.steampowered.com/subscriber_agreement/?l=schinese)
