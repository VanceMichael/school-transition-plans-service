# 分流入学的支持时段与资料授权

原校停办期间，学籍办承诺的本月临时课、跨校支持和接收校学位在同一条只追加事件流里
重放核算：旧安排在实际开学前不被提前清掉，接收校只有在给出可兑现的学位与支持时段后
才拿得到待确认安排，家长授权撤回即停发附件但历史服务据实保留。

## 数据约定

学校按校内 slot 编号标记一个周内时段，start 和 end 以周一 0 时起累计分钟计。primary 和 support 具有各自容量。共享许可对应接收方、孩子及 scope，家长可以用同 consent 编号登记撤回。正式学籍凭据与实际到课回执由不同工作人员提供。

资料为本地合成记录。表与表通过各自辖域的标识关联，缺失值用 JSON `null` 表示。字段字典里的 `int` 表示整数，`text` 表示字符串，`@表名` 表示引用对应表的一条记录。

- `children` 包含 `id`, `guardian`, `original`, `requiredSupport`。
- `school_slots` 包含 `id`, `school`, `kind`, `detail`, `start`, `end`, `capacity`。
- `preferences` 包含 `id`, `child`, `primary`, `preferred`, `expires`。
- `permissions` 包含 `id`, `child`, `school`, `scope`, `event`, `at`。
- `school_messages` 包含 `id`, `child`, `slot`, `kind`, `actual`, `received`。
- `guardian_attempts` 包含 `id`, `preference`, `kind`, `at`。

运行期新增的 `offers`（接收校学位/支持承诺）与上述各表追加行写入 `data/live-events.json`，
原始合成资料 `samples/records.json` 永不被改写。

## 设计要点

### 事件重放与时间点查询

所有写操作都是只追加事件；读接口支持 `?at=<累计分钟>`，把不晚于该时刻的事件重放成当前
安排。回执按 `received` 决定何时可见，按 `actual` 入账并核对孩子在哪个时段实际接受服务，
因此迟到的旧校到课确认（如 F2）不会因为到达晚而丢失。

### 安排状态机

每条意向（preference）在投影中得到一个状态：

| 状态 | 含义 |
| --- | --- |
| `submitted` | 家长已提交意向，尚未在保留期限内接受 |
| `candidate` | 缺少接收校可兑现的学位承诺，不参与容量竞争、不生成待确认安排 |
| `pending` | 待确认安排：主要学位与所需支持时段均已暂留 |
| `awaitingSupport` | 主要学位暂留等候，支持时段缺位或发生变化，需重新核算 |
| `backlog` | 主要学位无容量或无效，进入补办 |
| `confirmed` | 主要去向已接收入学，且所需支持的接管已确认 |
| `expired` | 超过学校保留期限仍未接受 |
| `superseded` | 家长改选，旧意向退出且不再占容量 |

同一时刻只有一份适配容量时，按 `(家长接受时刻, 意向号)` 确定性排序竞争：先到者暂留，
后者进入 `backlog`/`awaitingSupport`。已实际到课或已注册的孩子受保护，后续重算不会把
其席位当成空位挪给别人（`supportSlotChanged` 只是变更通知，不产生占用）。

### 过渡计划关闭条件

每个孩子有一份过渡计划，只有同时满足才关闭：

1. 主要去向已登记 `registrationAccepted`；
2. 需要支持的孩子，首个适配支持时段已 `takeoverConfirmed` 且确认不早于最近一次变更；
3. 跨校时段无重叠、可靠到校时间不晚于主要时段开始。

关闭前，原校临时课、跨校支持与新校候选并存；同一时段不会对两校生成已入学名册，跨校
重叠会进入计划阻塞项（`OVERLAP_ACROSS_SCHOOLS`）。

### 资料授权

`permissions` 按 `(孩子, 学校, scope)` 取最新事件判定 `active`/`revoked`。学校查阅摘要
还必须存在指向该校的活跃去向——授权失效、被撤回或去向 `expired`/`superseded` 一律拒绝。
撤回后服务停发附件内容并提示校方通过家长补齐依据；历史已提供的教育服务与学籍状态仍在
台账中据实保留。

## HTTP 接口

所有请求/响应均为 JSON；写接口显式传事件时刻 `at`，读接口可用 `?at=` 指定重放时刻。

### 分流专员

- `GET /coordinator/state?at=` 全量投影：安排、过渡计划、服务台账、名册、缺位、材料可见性
- `GET /coordinator/shortages?at=` 哪些时段缺位、谁已承担、谁在补办
- `GET /coordinator/materials?at=` 各接收方当前可见的材料范围

### 家长

- `POST /guardian/preferences` 提交意向（`childId`、`primarySlotId`、可选 `supportSlotId`、`arrivalAt`、`expires`、`at`）
- `POST /guardian/attempts` 接受/撤回（`accept`/`withdraw`），晚于 `expires` 返回 409
- `POST /guardian/permissions` 授权登记/撤回（`grant`/`revoke`）
- `GET /guardian/:guardianId?at=` 下一处去哪里、是否还要确认、暂留何时失效

### 接收校

- `POST /schools/offers` 给出有效学位与可兑现支持时段（只能由时段所属学校承诺）
- `GET /schools/materials?childId=&school=&scope=&at=` 按授权取脱敏摘要
- `GET /schools/:school/rosters?at=` 本校各时段名册（confirmed/held/受保护占用）
- `POST /schools/messages` 登记学籍凭据或到课回执；`registrar` 负责
  `registrationAccepted`/`takeoverConfirmed`，`attendance` 负责
  `classAttended`/`supportAttended`/`supportSlotChanged`，角色不符返回 403

## 使用资料

使用 Node.js 22.23.4。读取资料及检查关联只用 Node.js 自带模块，服务本身零依赖。

```sh
npm ci --offline --ignore-scripts
npm test
npm run sample -- children
npm start            # 默认 http://localhost:3000，PORT 可改
```

`npm run sample -- children` 只输出指定表。读取程序输出原始资料，可用于本地重放，记录的出现顺序以各来源说明为准。

## 测试

- `test/samples.test.js` 合成资料字段、编号与关联完整性（随仓库提供）
- `test/domain.test.js` 领域规则：容量竞争与补办、改选、保留期限、占用保护、时段变化、
  跨校重叠、迟到回执、过渡计划关闭、授权撤回与失效去向
- `test/http.test.js` 三端 HTTP 端到端流程，运行期事件写入临时目录，不触碰合成资料
