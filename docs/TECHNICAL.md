# dsh-aliyun-credit 技术说明

这份文档写给想了解实现、排查故障或参与开发的人；安装和日常使用先看 [README](../README.md)。

## 架构与数据来源

纯 ESM，零运行时依赖，只用 Node 内置模块（`node:fs` / `node:crypto` / `node:os` / `node:path`）和全局 `fetch`，没有构建步骤。

- **Host（`index.js`）**：通过 `root.inject(['webServer', 'credentials'], start)` 拿到路由与凭据服务，未就绪时优雅降级。可选注入 `sessionQuery` 读取本机用量，缺失不影响余额 / 流水 / 设置。重复加载时会释放本插件的旧路由，失败写入插件日志。
- **Client（`client.js`）**：用原生 `React.createElement` 编写，通过 `window.__ModuleLoader__.load({ id: 'dsh-aliyun-credit', factory(require) {...} })` 注册，挂到 `sidebar.panellist`、`sidebar.panellist.trailing`、`main` 三个席位。只改客户端时刷新 DSH 页面即可。
- **数据来源**：阿里云账单走只读 BSS / STS / RAM 接口，请求全部为 POST，使用插件内置的 **ACS3-HMAC-SHA256** 签名，不经过任何第三方服务器。token 用量只读本机 DSH 的 `sessionQuery` 会话记录，不读取或保存消息正文。只有手动打开「从 models.dev 导入」时才会访问公开的 `https://models.dev/api.json`。

| 功能 | 接口 | 端点 / 版本 | 需要的权限 |
| --- | --- | --- | --- |
| 现金 / 信用余额 | `QueryAccountBalance` | `business.aliyuncs.com` / BSS 2017-12-14 | `bss:QueryAccountBalance` |
| 代金券 | `QueryCashCoupons` | 同上 | `bss:QueryCashCoupons` |
| 每日流水 | `DescribeInstanceBill` | 同上 | `bss:DescribeInstanceBill` |
| 账号身份 | `GetCallerIdentity`（STS） | `sts.aliyuncs.com` / 2015-04-01 | 任意有效 AK，无需额外授权 |
| 账号别名 / 用户名（可选） | `GetAccountAlias`、`GetUser` | `ram.aliyuncs.com` / 2015-05-01 | `ram:GetAccountAlias`、`ram:GetUser` |

插件不调用任何写入接口，不做充值、购买或退款。

## 安装与配置

### 插件管理器

在 DSH 的插件管理界面选择安装本地插件 / 从目录安装，指向本仓库所在目录，然后启用并按提示重启或刷新 DSH。侧栏出现「第三方余额」一行即已生效。

### 手动安装

1. 把 `dsh-aliyun-credit` 整个目录放到本机任意位置（例如 `D:\aliyun\dsh-aliyun-credit`）。
2. 编辑目标 profile 的 `package.json`（例如 `C:\Users\<用户名>\.dsh\profiles\desktop\package.json`）：在 `dependencies` 里加 `"dsh-aliyun-credit": "file:D:/aliyun/dsh-aliyun-credit"`，在 `dsh.profile.bundles` 里加 `"dsh-aliyun-credit"`。
3. 在同一 profile 的 `cordis.patch.yml` 里加入：

   ```yaml
   - id: dsh-aliyun-credit
     name: dsh-aliyun-credit
   ```

4. 重启 DSH（或让它重新加载 profile）。

### 可选配置

`cordis.patch.yml` 里的加载项支持两个配置项，默认值即可用：

```yaml
- id: dsh-aliyun-credit
  name: dsh-aliyun-credit
  config:
    endpoint: business.aliyuncs.com   # BSS 端点
    refreshMs: 300000                 # 后端 overview 缓存，毫秒
```

### 最小权限策略

推荐直接授予系统策略 **`AliyunBSSReadOnlyAccess`**（费用中心只读）。不想用较大权限时，可建自定义策略只给插件用到的接口：

```json
{
  "Version": "1",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "bss:QueryAccountBalance",
        "bss:QueryCashCoupons",
        "bss:DescribeInstanceBill"
      ],
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": [
        "ram:GetAccountAlias",
        "ram:GetUser"
      ],
      "Resource": "*"
    }
  ]
}
```

第一条必需，对应余额、代金券、每日流水；第二条可选，只影响能否自动识别 RAM 用户名 / 账号别名，没有它时名称退化为账号 ID 或手填名称。身份识别用的 STS `GetCallerIdentity` 任何有效 AK 都能调用，不需要额外授权。

创建 RAM 用户的步骤：登录 [RAM 控制台](https://ram.console.aliyun.com/) → 创建用户 → 勾选「OpenAPI 调用访问 / 使用永久 AccessKey 访问」→ 立即保存 AccessKey ID 和 Secret（Secret 只显示一次）→ 权限管理里授予只读权限。不要用主账号 AK，也不要填带写权限的密钥；建议为阿里云账号开启 MFA 并定期轮换 AK。

### 卸载

1. 在插件管理器里禁用 / 移除 `dsh-aliyun-credit`；或手动从 profile 的 `package.json` 删除 `dependencies` 与 `dsh.profile.bundles` 里的条目，并删掉 `cordis.patch.yml` 里对应的加载项。
2. 重启 DSH，侧栏「第三方余额」一行消失即已卸载。
3. 需要彻底清理时，再删除[本地文件](#本地文件)里的账号元数据、日志、价目表、缓存、快照，以及 DSH 凭据服务里该账号的 refs。

## 账号与凭据

- 最多保存 **12 个账号**，每个账号是一对「RAM 用户 + AccessKey」。设置页默认只显示当前 RAM 用户一张卡；「显示更多」弹窗列出全部阿里云账号 / RAM 用户，可按阿里云账号筛选，同账号内按 RAM 用户名排序，可在弹窗里设为当前、测试、编辑、删除。
- 添加 / 编辑走弹窗：先调一次 `QueryAccountBalance` 校验权限，通过后才保存；成功后关闭弹窗并刷新。编辑时 AK/SK 留空表示不修改，有改动才可保存。名称留空会自动尝试识别 RAM 用户名。
- AK/SK 存在 **DSH 凭据服务**里，每个账号一对 ref（如 `ALIYUN_BILLING_AK_ACC_XXXXXXXX`），浏览器只拿到打码 AK（前 4 位 + `****` + 后 4 位）。账号元数据只存 id、名称、ref、账号 ID、时间与偏好，权限 0600，不存明文密钥。
- 旧版单账号的 `ALIYUN_BILLING_AK` / `ALIYUN_BILLING_SK` 在首次加载时自动迁移为 `id=default` 的账号，无需重新填写。

## 余额、代金券与流水

- **可用合计** = 现金余额 + 信用额度 + 计入的代金券余额。券分类按券的说明 / 适用商品文本识别（接口没有券类型字段，「学生券」是标签不是类型）；默认排除满减券（`couponExclude: ['fulldiscount']`），可在设置里调整计入范围，避免把有门槛的券当成可用余额。
- **代金券**：`QueryCashCoupons` 按 `TotalCount` 翻页取全，上限 1000 张；某页失败时保留已取数据并在 `partialError` 记录原因。明细页列出每张券的余额、面值、失效 / 生效时间、适用产品；60 天内到期的券会单独提醒（≤30 天红、≤60 天橙）。流水页可导出券清单，明细页不重复放导出按钮。
- **流水**：`DescribeInstanceBill` 按日拉取，账单 T+1 出账，所以当天看不到今天。可按阿里云账号、结算方式（代金券 / 现金 / 储值卡 / 资源包）、模型（实例规格）、时间范围（7 / 30 / 90 天或自定义，上限 92 天）筛选；口径可切金额 / 用量（不同量纲不相加）。90 天区间 4 路并发拉取。
- **峰 / 谷分段**：按账单行 `InstanceID` 里的 token 类型后缀 `_peak` / `_offpeak` 分组（例如 `input_token_cache_offpeak`），分别给出用量、原价金额、券抵扣与占比。判定完全依据阿里云账单标注，不按本机钟点估算；没有时段标记的行归入「未标注时段」。流水柱状图悬停某天时，固定展示当天峰段 / 谷段的 token 用量、原价与券抵扣，不受当前口径和结算方式影响。
- **预算告警**：日 / 月阈值（0 表示不启用），用到 80% 起金额变琥珀色，超阈值变红并带 `⚠`，明细页另有提示卡；本月花费缓存 30 分钟。
- **导出**：汇总（按天含合计）、明细（逐条账单行）、券清单三类，可选 CSV 或 XLSX，纯前端生成，零依赖不联网。XLSX 由插件内置写出器生成，是真数字、千分位、表头冻结。
- 免费额度（如百炼新用户免费 tokens、产品免费试用）通常不产生账单行，因此不在明细里，需去[百炼控制台](https://bailian.console.aliyun.com/)查看。

## 闲忙时与节假日

阿里云百炼对 DeepSeek 的计费口径内置在 `lib/schedule.js`，按**北京时间**判定，与本机时区无关：

- **忙时（原价）**：工作日（周一至周五，不含法定节假日）09:00–12:00、14:00–18:00，每天 7 小时。
- **闲时（5 折）**：其余时间、周末（含调休补班日）、法定节假日全天。
- 内置法定节假日：2026 年 33 天、2027 年 29 天（来源：国办发明电〔2025〕7号、国办发明电〔2026〕10号）。超出内置年份时设置页会提示导入。
- 设置页只展示规则、当前时段与「距下次切换」倒计时，允许追加「额外按全天闲时处理的日期」（`YYYY-MM-DD`，最多 60 条），不再让用户自定义钟点。
- 流水里的峰 / 谷统计来自账单标注，**不依赖**这里的设置；这里的规则用于倒计时与「用量」页的成本估算。

### 节假日年度表

- 设置页「闲时 / 忙时与节假日」是一张合并的卡片：上半部分是规则、当前时段、倒计时和可用年份，下半部分是年度表入口（导入、预览、保存、删除）。默认展示 12 个月月历（周一为每周第一天）：法定放假日红底、手动额外闲时日橙底带下划线、普通周末灰底、今天蓝框，悬停日期可看当天忙时还是闲时。可切换「仅看节假日」列表，也可切换年份。保存或删除后立即重新读取接口返回的全年日期。
- 外部年度表保存在 `$DSH_HOME/.dsh-aliyun-credit-holidays.json`。导入通知原文时先预览再保存，**同一年外部数据整年覆盖内置表**（也能修订已内置年份），可随时删除回到内置表。只记录放假日；调休补班日不用录入。
- 解析规则在 `lib/holidays.js`：`detectYear` 忽略空白 / 换行 / 括号，匹配「关于……年……节假日 / 放假……的通知」类标题，兼容全角数字，排除文号与落款年份。年份可以留空，从标题自动识别；手填年份与标题不一致时以标题为准并提示「已自动更正」（`yearCorrected: true`），只有两者都没有年份时才要求手填。`extractDates` 只抽取「放假 / 休假 / 休息」语境里的日期（如「1月1日至3日放假调休」），不会把补班日、落款、文号或正文其它日期当放假日。返回值带 `yearSource`（`text` / `input` / `null`）与 `detectedYear` 便于排查。
- 命令行草稿：`node tools/fetch-holidays.mjs --year 2028 [--url 通知地址] [--write]`。默认只抓取并打印草稿，`--write` 写入 `confirmed: false` 的草稿（界面标「未确认」），不改正式表；未发布或网络受限时提示改用手动粘贴。每年 11 月 20 日 09:00（北京时间）有更新提醒。

## 用量统计

### 数据与指标

- 宿主通过可选的 `sessionQuery` 服务只读列出本机会话快照，只提取 `assistant/message` 里的 `usage`、时间、模型与会话标题；不调用阿里云接口、不需要额外授权。DSH 没有该服务时页面给出说明并保留价目表入口。
- 调用次数 = 带 usage 的模型调用条数，并标出已匹配 / 未匹配价目的条数。
- 总 tokens = 未缓存输入 `inputTokens` + 缓存读取 `cacheReadTokens` + 缓存写入 `cacheWriteTokens` + 输出 `outputTokens`。推理 tokens（`reasoningTokens`）是输出中已披露的推理部分，只在总 tokens 卡片下说明，不重复相加。
- 缓存命中率 = 缓存读取 ÷（未缓存输入 + 缓存读取 + 缓存写入）× 100%；没有输入时显示 `—`。当前 DSH 记录里 `cacheWriteTokens` 很可能是 0，界面如实显示。
- 时间范围可选近 7 / 30 / 90 天或全部，按北京时间自然日切分（含今天）。fork 出来的会话只统计 `seq >= inheritedEventCount` 的自有事件，不重复计入继承来的父会话调用；同一调用按发生时间归属到模型和日期，不跨桶重复。
- 页面包括：四个汇总卡（调用次数、总 tokens、缓存命中率、估算花费）、Token 构成、每日堆叠趋势、Token 热力图、模型用量与估算、每日用量明细（末尾独立加粗「合计（N 天）」表尾行）、会话成本估算（默认前 12 个，可显示全部；点开看会话 ID、目录、按模型的调用 / token / 命中率 / 估算，子代理的子会话带「子会话」标记）。
- **Token 热力图**：一天一格，可切近 12 / 26 / 52 周，颜色分 5 档对应当天 token 总量；悬停显示日期、星期、tokens、调用次数与估算花费、峰段 / 谷段 tokens、缓存命中率。口径跟随本页统计范围与排除来源；没有数据时也显示空网格，并提示统计起点与「改为从今天开始统计」。每日汇总的 `peakTokens` / `offpeakTokens` 按调用实际发生时间落在忙时还是闲时归类。

### 统计范围与来源筛选

- **DSH 内置对齐（全历史，默认）**：请求 `days=all&cloud=all&full=1`，统计全部历史、全部供应商、全部时间，不排除来源、不叠加每日快照，方便与 DSH 自带的会话 / 总览统计核对。全历史模式不套用每日快照、不叠加多机导入，以免重复计数。
- **切回安装后统计**：只统计首次安装时刻（或手动起点，手动起点为日期 00:00:00）之后的调用，并按阿里云归属与排除来源筛选，再叠加每日快照与多机合并。工具栏仍可自由切换时间范围和筛选口径。
- 顶部口径说明会列出原始扫描的会话 / 调用 / tokens 总量，以及被统计起点、来源排除、渠道筛选掉的调用与 tokens。`usage.json` 支持 `full=1`，返回 `scopeMode`、`rawTotals`、`omitted` 便于对账。
- **provider 与阿里云归属**：DSH 里的 `provider` 是添加模型时填写的渠道名，**不是必填前缀，也没有固定格式**，不需要为了本插件去改名。插件只内置阿里云归属：填 `aliyun`、`dashscope`、`bailian`、`百炼` 等常见写法，或 `aliyun-*` 形式，会自动识别为阿里云；其它名称（包括其它云厂商）一律视为未识别，在「阿里云」口径下不计入，点「算阿里云」即可归入（写入 `prefs.providerMap`，最多 200 条；只接受 `aliyun`，旧的其它值在归一化时丢弃）。后端不内置任何其它云厂商的归属规则。
- **排除来源**：`prefs.excludeProviders` 默认 `["workbuddy"]`，按 provider 名不区分大小写的包含匹配。WorkBuddy 模型由 `dsh-connect-workbuddy` 反代进 DSH，消耗 WorkBuddy 积分而非阿里云费用，默认排除；设置页可逐条添加、就地改名或移除，改动立即保存并刷新用量。其它云厂商或自建渠道的调用若想从统计中剔除，不需要改归属规则，直接在设置页「排除的来源」里填入 provider 名称关键字（例如 `huawei`）即可，后端按该列表匹配后剔除。排除只影响用量页统计，账单与余额不变。
- 默认口径开关 `usageCloudDefault`（默认 `true`）：在安装后统计模式下，打开用量页默认「云归属 = 阿里云」；取消勾选则默认「全部云」。只影响初始筛选，页面上仍可随时切换。

### 快照、账单对账与多机合并

- **每日用量快照**：每次非全历史加载把每天聚合后的 tokens / 估算金额按 `all` / `aliyun` 两个口径「只增不减」写入 `$DSH_HOME/.dsh-aliyun-credit-usage-daily.json`（保留 400 天）。某天重算结果比快照小时仍显示快照值并标 `ⓘ`，避免删除会话后历史数字变小。全历史（`full=1`）模式不写快照，也不拉账单缓存。旧快照里已移除的 `huawei` 段在读取时忽略，下次保存时自然清掉。
- **账单对照**：每日明细表有「账单¥」与「覆盖率」两列。账单¥ 取 `DescribeInstanceBill(Granularity=DAILY)` 同日百炼 token 行的原价合计，T+1 出账、按阿里云账号去重后落盘到 `$DSH_HOME/.dsh-aliyun-credit-bill-daily.json`（最多 400 天）；首次补齐最近 31 天受 12 秒上限保护，剩余的下次刷新继续。覆盖率 = 本机记录 ÷ 账单 token，低于 90% 的日期会在表下点名。本机估算只是「这个 DSH 记录的用量」，账单还包含其它客户端、API 直调、已清理的会话，两者不一致属正常，金额以账单为准。每个会话另有 `byCloud`（按来源拆分的调用次数与 tokens），会话行可展开查看。
- **多机用量合并**：余额、券、流水、账单金额来自阿里云账号，本来就一致；只有 token 用量是本机统计的。在「多机用量合并」卡片点「导出本机用量」得到 `dsh-usage-<机器名>-<日期>.json`，在另一台导入，两台互相导入后都能看合计。合并只影响汇总卡、每日趋势与模型用量表；**会话列表与账单覆盖率仍只看本机**。`usageMerge` 开关可随时关闭合并显示；同一台再次导入覆盖旧快照；最多 12 台。快照只含各类 token、调用次数与估算金额，不含消息正文或密钥；导入记录存 `$DSH_HOME/.dsh-aliyun-credit-usage-imports.json`，格式不对的文件会被拒绝。

## 成本估算与价目表

**每条调用按自己的模型和实际发生时间分别计价，再加总**，不会用一个模型的价格统算全部。对每条调用套用内置忙闲时规则，用所属模型单价计算基础费用：

```text
未缓存输入 × 输入价 + 缓存读取 × 缓存读价 + 缓存写入 × 缓存写价 + 输出 × 输出价
```

单价单位是「元 / 百万 tokens」。忙时乘 1，闲时乘该价目行的折扣（`offpeak`，0–1 之间）。未匹配到价目的调用只计入 token 与次数，金额标「未定价」且不计入估算合计。全部金额都是按本地价目表计算的**估算**，不是供应商账单。

- **按供应商匹配**：价目表的「供应商」列可以留空，留空就是通用价，**不是必须填写云厂商前缀**。填了 `provider` 的行只给对应供应商使用。调用里的 `aliyun` / `dashscope` / `bailian` / `百炼` 等写法优先命中 `alibaba-cn`，其次 `alibaba`；显式写 `alibaba` 则精确命中它自己。没有同供应商价目时回退到无供应商的「通用」行（包括旧版无 `provider` 的文件），再没有才标「未定价」；匹配忽略大小写。同一模型可以在不同供应商下各有一条价格，或另有一条通用价，互不覆盖。
- **默认价目是参考值，不是官方报价**：`deepseek-v4.1-flash-1214` 的输入 ¥2、缓存读 ¥0.04、输出 ¥8 按 2026-12-18 账单原价反推；缓存写未在实测账单里出现，暂按输入同价 ¥2 占位；`deepseek-v4.1-flash-1017` 先套用同系列占位价。请以阿里云百炼 / 账单实际价格为准，在页面里修改。
- **编辑价目表**：用量页底部「模型价目表」→「编辑价目表」。每行可改供应商（留空 = 通用）、模型 ID、输入、缓存读、缓存写、输出与闲时折扣；支持添加 / 移除，最多 50 行。同一供应商下模型不能重复，但同一模型可在不同供应商下各有一条。保存时服务端严格校验（非空、同供应商不重复、非负数字、折扣范围），失败留在编辑态显示原因；保存成功后立即重算。价目存 `$DSH_HOME/.dsh-aliyun-credit-pricing.json`（`version: 2`，字段 `provider` / `providerName` / `model` / `input` / `cacheRead` / `cacheWrite` / `output` / `offpeak`）；旧 `version: 1` 无供应商文件按通用行读取；文件损坏时回退内置参考价，不影响页面打开。只读视图可按供应商筛选。
- **第三方供应商注意**：阿里云百炼的闲忙时与法定节假日规则只适用于它的账单，第三方 API 供应商不保证照搬（可能没有闲时折扣、时段不同或只按活动期打折）。估算会按对应价目行套用阿里云的闲忙时与节假日日历；不想给某第三方模型打折时把它的「闲时折扣」设为 `1`，但它自己的忙闲时段仍以供应商账单为准。

### 从 models.dev 导入

- 在「模型价目表」点「从 models.dev 导入」。宿主通过 `GET /dsh-aliyun-credit/models-dev.json` 代理由 `https://models.dev/api.json` 拉取并规范化（`lib/models-dev.js`），只保留输入、输出单价均为有效数字且至少有一项大于 0 的模型，全零的订阅套餐会跳过；默认 12 小时本机缓存，点「刷新目录」强制更新，断网时若有过期缓存则继续使用并标黄提示。
- 弹窗里选提供商（默认优先本地同名模型多的目录，并偏向阿里云中国站）、搜索并勾选模型；表格显示美元 / 百万 tokens 的输入、缓存读、缓存写、输出价，按可改汇率（默认 7.2）预览人民币价格。汇率只是手填的换算数，不联网查实时汇率。
- **按「供应商 + 模型」识别**：只有同供应商的同名模型才更新单价并保留用户原来的闲时折扣（标「本供应商已有」，不占新行）；其他供应商或通用价里的同名行不受影响。新行默认闲时折扣：`alibaba-cn` / `alibaba` 为 `0.5`，其他供应商为 `1`（models.dev 只有标价，不含任何供应商的忙闲时政策）。最多 50 行，只统计真正新增的行。
- models.dev 没有给出缓存读 / 写价时按输入价占位（不假设缓存优惠）。点「填入价目表」只是把选中的价格换算后写进草稿，仍需点「保存价目表」才生效；不会自动改你的价目表。

### 与 CC-Switch 的计价方式对照

2026-12-21 查看其 `main` 分支源码：CC-Switch 也从 `https://models.dev/api.json` 取各供应商的模型价目，但用量成本由后端统一按**美元 / 百万 tokens**计算，再乘一个可配置的倍率；启用自动同步时会定期把所选模型的价格写入本地价目。它的 Rust 计价器按输入、输出、缓存读取、缓存创建分别计费，并处理不同客户端的口径差异（OpenAI / Gemini 风格 `input_tokens` 含缓存读与缓存写，要先扣除；Claude / Anthropic 的 `input_tokens` 已经是不含缓存的输入），1 小时缓存写入按 5 分钟写入价的 1.6 倍。相关文件：`src/lib/modelsDev.ts`、`src/lib/modelsDevAutoSync.ts`、`src-tauri/src/proxy/usage/calculator.rs`。

本插件与它的区别：只读取本机会话的官方 `usage`（不代理流量）、价目以**人民币**记账并在导入时按可改汇率换算、保留阿里云百炼闲时 5 折，且导入必须手动确认并保存，不自动改价目表。两者都是**成本估算**，不等于供应商账单。

## 刷新与缓存

| 层 | 行为 |
| --- | --- |
| 前端侧栏 | 每 60 秒轮询一次 overview |
| 后端 overview | 缓存 5 分钟（`refreshMs`），`?refresh=1` 强制刷新 |
| 后端流水 | 缓存 10 分钟，`?refresh=1` 强制刷新 |
| 后端本月花费 | 缓存 30 分钟（预算判断用） |
| 后端会话用量 | 内存缓存 30 秒；`usage.json?refresh=1` 或「重新扫描」强制重扫 |
| 手动刷新 | 「明细」「流水」的刷新按钮、设置里的「重新查询」都会强拉 |

加载中侧栏显示 `…`，没有数据 / 未配置显示 `—`。用量页的缓存只保存提取后的轻量摘要，不落盘、不含消息正文。

## 本地文件

`$DSH_HOME` 在 Windows 默认是 `C:\Users\<你>\.dsh`。

| 内容 | 位置（相对 `$DSH_HOME`） | 说明 |
| --- | --- | --- |
| 账号元数据 + 偏好 | `.dsh-aliyun-credit-accounts.json` | id、名称、`akRef` / `skRef`、账号 ID、时间、`installedAt` 与 `prefs`（`couponExclude`、`budget`、`layout`、`schedule.extraHolidays`、`providerMap`、`usageStart`、`excludeProviders`、`usageCloudDefault`、`usageMerge`）；权限 0600，不存明文密钥 |
| 运行日志 | `.dsh-aliyun-credit.log` | 最近 200 行 JSON，不含明文密钥 |
| 模型价目表 | `.dsh-aliyun-credit-pricing.json` | 保存的模型单价、供应商、闲时折扣；`version: 2` |
| models.dev 目录缓存 | `.dsh-aliyun-credit-models-dev-cache.json` | 规范化后的公开美元价目，12 小时；只在导入弹窗使用 |
| 节假日年度表 | `.dsh-aliyun-credit-holidays.json` | 外部导入的放假日，按年覆盖内置表 |
| 多机用量导入 | `.dsh-aliyun-credit-usage-imports.json` | 最多 12 台机器的用量快照，不含消息内容或密钥 |
| 每日用量快照 | `.dsh-aliyun-credit-usage-daily.json` | 保留 400 天，只增不减 |
| 账单日缓存 | `.dsh-aliyun-credit-bill-daily.json` | 保留 400 天，按阿里云账号去重 |
| 密钥 | DSH 凭据服务 | 每个账号一对 ref；不落明文 |

## HTTP 路由

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/dsh-aliyun-credit/overview.json?refresh=1&account=<id>` | 余额 + 代金券 + 本月 / 今日花费 + 预算状态。代金券后续页失败或翻满 20 页仍有剩余时，已取数据照常返回，同时在 `errors` / `partialError` 里给出 `scope:"coupons"` 告警；花费有日期拉取失败时 `spend.partial:true` 且不写缓存，`budgetStatus.partial:true` 表示「当前可见数据未超预算」不是确定结论 |
| GET / POST | `/dsh-aliyun-credit/settings.json` | GET：账号清单、`prefs`、券分类、节假日年度表概况与 `schedule`；POST：`action` 为 `add` / `update` / `remove` / `activate` / `test` / `prefs` / `provider-map` / `usage-import` / `usage-import-remove` / `holiday-parse`（只解析预览）/ `holiday-import`（按年写入）/ `holiday-remove`（删除某年外部表）/ `save-legacy` |
| GET | `/dsh-aliyun-credit/flows.json?days=7\|30\|90&from=YYYY-MM-DD&to=YYYY-MM-DD&refresh=1&account=<id>` | 按天流水与用量（`days` 与 `from`+`to` 二选一，单次最多 92 天） |
| GET | `/dsh-aliyun-credit/usage.json?days=7\|30\|90\|all&cloud=aliyun\|all&refresh=1&full=1&snapshot=1` | 本机会话 token / 缓存统计、每日 / 模型 / 会话预估成本。`cloud` 默认 `aliyun`，被筛掉的来源与未识别 provider 在 `provider` 字段返回；`refresh=1` 强制重扫；`full=1` 放开统计起点、来源排除、渠道筛选与每日快照，返回全历史 `rawTotals` 与 `scopeMode:"all-history"`（客户端默认口径即 `days=all&cloud=all&full=1`）。每日快照只回填 `[统计起点, 今天]` 与本次请求范围的交集，被快照覆盖的日期清空旧分项并标 `fromSnapshot:true` / `breakdownUnavailable:true`。多机导入快照仅含全历史数据：只有 `days=all`、`cloud=all` 且非 `full=1` 时才与本机相加，否则 `merge.applied:false` 并在 `merge.reason` / `merge.note` 说明原因；`snapshot=1` 导出本机快照时固定使用全历史 + 全部云口径，忽略请求中的 `days` / `cloud` |
| GET / POST | `/dsh-aliyun-credit/pricing.json` | GET：读取价目表与默认参考价；POST：`{ models: [...] }` 校验并保存，返回新价目表 |
| GET | `/dsh-aliyun-credit/models-dev.json?force=1` | 供导入弹窗读取规范化后的 models.dev 美元价目；默认 12 小时缓存，`force=1` 强制刷新，失败且有过期缓存时返回 `stale:true` 与提示 |
| GET | `/dsh-aliyun-credit/client.js` | 客户端 bundle（由宿主注入） |

所有插件路由统一经过同源入口防护：写方法（POST / PUT / PATCH / DELETE）的 `Content-Type` 必须是 `application/json`（允许 `; charset=...`），否则返回 `415`；带 `Origin` 或 `Referer` 时其 host 必须与请求 `Host` 一致，否则返回 `403`；`Sec-Fetch-Site: cross-site` 一律返回 `403`（GET 同样拦截）。三类头都没有的非浏览器请求（curl / 离线单测）放行。

## 开发与测试

```text
dsh-aliyun-credit/
├─ package.json          # DSH 清单：displayName、description、bundle patch、client 注入
├─ cordis.patch.yml      # bundle patch：插入 id=dsh-aliyun-credit 的加载项
├─ index.js              # Host：路由、多账号与凭据管理、用量 / 账单缓存、日志
├─ client.js             # Client：侧栏行 + 主栏整页（明细 / 流水 / 用量 / 设置）
├─ lib/bss.js            # ACS3-HMAC-SHA256 签名 + BSS / STS / RAM 只读接口
├─ lib/accounts.js       # 多账号元数据与偏好存取
├─ lib/schedule.js       # 闲忙时规则（忙时窗口、法定节假日、下一次切换）
├─ lib/holidays.js       # 节假日年度表：读写、通知解析、按年覆盖
├─ lib/usage.js          # usage 提取、tokens / 缓存命中率、每日 / 模型 / 会话聚合与估算
├─ lib/usage-snapshot.js # 每日用量快照（只增不减）
├─ lib/bill-days.js      # 账单日缓存与覆盖率
├─ lib/usage-imports.js  # 多机用量快照导入 / 导出
├─ lib/merge-usage.js    # 合并多机用量
├─ lib/pricing.js        # 本地价目表：默认参考价、校验、读写
├─ lib/models-dev.js     # models.dev 目录拉取、规范化、缓存与降级
├─ tools/fetch-holidays.mjs  # 抓取次年节假日通知，生成草稿
├─ tools/bump-version.mjs    # 版本号写回与一致性检查
├─ tools/precommit-scan.mjs  # 提交前扫描
├─ docs/TECHNICAL.md     # 本文
└─ tests/                # 纯逻辑测试与无头 UI 测试
```

- 测试命令：`node tests/usage-pricing.test.mjs`、`node tests/test-ui-v150.mjs`、`node tests/test-usage-route.mjs`、`node tests/test-backend-hardening.mjs`、`node tests/test-ui-models-import.mjs`、`node tests/test-ui-settings.mjs`、`node tests/test-holidays.test.mjs`、`node tests/test-models-dev.mjs`、`node tests/test-merge-usage.test.mjs`。覆盖 usage 规范化、fork 去重、忙闲时计价、缓存命中率、未定价、来源归属与筛选、按供应商校验 / 读写 / 匹配、全历史与安装后口径对账、每日合计表尾行、热力图、models.dev 导入、节假日解析、节假日日历默认定位今天 / 回到今天 / 按季度整季翻页、多机合并、设置页流程，以及后端加固（代金券部分失败 / 截断告警、预算花费不完整不缓存、账单截断与空结果退避、非法日期与超大区间、快照回填范围与合并口径、同源 / Content-Type 入口防护）。当前共 317 项离线测试：`usage-pricing` / `merge-usage` / `holidays` 合计 18 项（`node --test`），`test-usage-route` 83 项，`test-backend-hardening` 85 项，`test-models-dev` 13 项，`test-ui-models-import` 17 项，`test-ui-settings` 60 项，`test-ui-v150` 41 项。
- 修改源码后重新加载插件生效；纯客户端改动刷新页面即可。宿主重复加载时会释放自己的旧路由，失败记入插件日志。
- 提交前运行 `npm run scan`（`tools/precommit-scan.mjs`）：会检查 JSON 可解析、所有文本文件无 UTF-8 BOM，以及其它提交规范。
- 版本发布固定流程：`npm run bump -- patch|minor|major|x.y.z` → 在本文「版本记录」补一行 → `npm run scan` → `git commit`。`npm run bump -- --check` 只校验 `package.json` 与 README 顶部版本一致、无 BOM。不要手工用 PowerShell 写回版本号。

## 排错

| 现象 | 可能原因 / 处理 |
| --- | --- |
| 侧栏显示 `—` | 还没添加账号，或账号缺 AK/SK。进「设置」添加。 |
| 明细提示「还没有添加阿里云账号」 | `NoAccounts`，去设置里加账号。 |
| 明细提示「缺少 AK/SK」 | `NoCredentials`，重新填写该账号的 AK/SK。 |
| 报 `Forbidden.RAM` / `NoPermission` / `Forbidden.AccessKey` | AK 没有对应权限或被禁用。确认已授予 `AliyunBSSReadOnlyAccess`（或最小策略）、AK 已启用、复制完整无空格。 |
| 余额能看，但「流水」空或报错 | 多半缺 `bss:DescribeInstanceBill`，补权限；也可能是当天还没出账。 |
| 券张数 / 余额为 0 | 账户没有可用代金券，或券已过期。去权益中心领券、在卡券管理核对。 |
| 有用量但金额为 0 | 走的是免费额度，不会产生账单行。 |
| 数据不更新 | overview 有 5 分钟缓存，点「刷新 / 重新查询」强制更新。 |
| 「流水」看不到今天 | 账单有延迟，通常次日才出。 |
| 名称没有自动识别成 RAM 用户名 | 该 AK 没有 RAM 读权限（`ram:GetUser` / `ram:GetAccountAlias`），手动填名称即可。 |
| 节假日保存后年度表不显示 | 确认已升级到包含 v1.14.0 回显修复的版本；仍不显示时刷新页面并查看插件日志。 |
| 「用量」页提示读取失败或没有会话 | DSH 运行时未提供 `sessionQuery`，或版本较旧；升级 DSH 后重试。余额功能不受影响。 |
| 「用量」里的估算花费和阿里云账单对不上 | 估算按本机会话 usage × 本地价目表计算，不是官方出账；先核对价目表（默认价目含占位值），再看阿里云账单本身。账单可能还含其它客户端 / 任务。 |
| 模型显示「未定价」 | 该模型 ID 不在价目表里（或价目表为空 / 供应商不匹配）；点「编辑价目表」添加或修正对应模型与单价并保存。 |
| 会话列表没有刚发生的调用 | 服务端用量缓存 30 秒；点标题栏 `↻` 或会话卡「重新扫描」强制刷新。 |
| 多机合并后数字没变 | 合并只影响汇总卡、每日趋势与模型表，且只在「安装后统计」模式下、选择「全部时间 + 全部云」时生效；默认的「与 DSH 内置对齐（全历史）」核对模式、最近 N 天、仅阿里云或关闭合并时卡片会显示未合并原因。导入的须是本插件导出的全历史快照（带局部 `days` 范围的快照会被忽略）。 |

排错先看日志：`$DSH_HOME/.dsh-aliyun-credit.log`。常见事件名：`overview-start` / `overview-fail` / `settings-post` / `account-add` / `flows-fail` / `usage-import`。

## 版本记录

| 版本 | 主要变化 |
| --- | --- |
| v1.18.2 | 节假日日历翻页改为按季度整季切换：按钮为「上一季度 / 下一季度」，每次在 1–3、4–6、7–9、10–12 月四组之间切换，不再出现 2–4、3–5 这类滑动窗口；默认季度同样按当前实际月份对齐到季度首月。 |
| v1.18.1 | 节假日日历的「今天」改为实心蓝色色块 + 白色加粗数字标出（图例同步为同色色块），不再只在外围描圈；今天落在周末 / 法定假日 / 额外闲时时蓝色块优先显示。 |
| v1.18.0 | 节假日日历视图按实际日期默认定位今天：打开即显示包含当前月份的连续三个月并标出今天，标题栏显示「今天 M 月 D 日」；跨月自动跟随，翻到其它年份/月份后点「今天」可一键回到今天所在年度与窗口。 |
| v1.17.0 | 安全与口径加固：插件路由统一同源 / `Content-Type` 入口防护；代金券后续页失败或截断、预算花费不完整、账单截断或未出账空结果不再静默或误标最终；非法统计起点 / 日期区间安全回退；每日快照只回填本次请求范围并清掉被覆盖日的旧分项；多机快照只在「安装后统计 + 全部时间 + 全部云」合并并说明原因，导出固定全量全云口径。客户端补齐空数据兜底、部分失败提示、键盘可访问下拉与折叠、切账号 / 刷新竞态、节假日弹窗提示与流水导出重写（导出与页面同口径、缺明细时回退账单现金额）。 |
| v1.16.0 | 移除界面华为文案与后端华为云归属、快照口径：只内置阿里云归属，其它来源统一列为未识别；要剔除其它来源时在设置页「排除的来源」里手动填写关键字（`prefs.excludeProviders`）。 |
| v1.15.0 | 用量默认对齐 DSH 内置（全历史 / 全部来源 / 全部时间），口径说明列出被筛掉的调用与 tokens；每日明细新增独立「合计」表尾行。 |
| v1.14.0 | 修复节假日保存后不回显；价目表按「供应商 + 模型」区分并修正导入时阿里云闲时折扣。 |
| v1.13.0 | 节假日年度表改为真日历，可切「仅看节假日」；侧栏显示改为开关；支持从 models.dev 导入价目。 |
| v1.12.1 | 修复节假日通知年份识别与「年份不合法」误报，可留空年份；设置页合并为一张卡片。 |
| v1.12.0 | 新增节假日年度表导入、预览、按年覆盖与命令行草稿工具；每年 11 月 20 日更新提醒。 |
| v1.11.0 | 新增多机用量合并（导出 / 导入本机用量快照）。 |
| v1.10.1 | 修复无数据时 Token 热力图整卡消失。 |
| v1.10.0 | 新增 Token 热力图（12 / 26 / 52 周）与每日峰谷拆分。 |
| v1.9.x | 版本号脚本；修复 package.json BOM 并加入提交前扫描；界面卡片化与折叠；排除来源逐条添加 / 改名；流水工具栏两行；用量筛选下拉。 |
| v1.8.x | 新增用量统计起点、每日快照与账单覆盖率对照；按来源排除用量（默认排除 WorkBuddy）。 |
| v1.7.0 | 每日明细新增账单¥ 与覆盖率；会话云拆分；每日用量快照。 |
| v1.6.0 | 用量页支持只统计阿里云，支持手动映射未识别 provider。 |
| v1.5.0 | 新增「用量」页、会话成本估算与本地模型价目表；修复宿主热重载旧路由残留。 |
| v1.4.0 | 流水悬停显示峰 / 谷；代金券合并为大卡片；设置页账号折叠与添加 / 编辑弹窗。 |
| v1.3.0 | 闲忙时改为内置规则与内置 2026 / 2027 节假日，支持额外假日与倒计时。 |
| v1.2.0 | 峰 / 谷分段统计；代金券分页取全。 |
| v1.1.0 | 预算告警；CSV / XLSX 导出；券到期提醒；模型费用排行；时间区间。 |
| v1.0.0 | 首版：多账号（最多 12）、余额与代金券汇总、每日流水与用量、只读 BSS + ACS3 签名。 |
