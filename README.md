# 分流入学的支持时段与资料授权

## 数据约定

学校按校内 slot 编号标记一个周内时段，start 和 end 以周一 0 时起累计分钟计。primary 和 support 具有各自容量。共享许可对应接收方、孩子及 scope，家长可以用同 consent 编号登记撤回。正式学籍凭据与实际到课回执由不同工作人员提供。

资料为本地合成记录。表与表通过各自辖域的标识关联，缺失值用 JSON `null` 表示。字段字典里的 `int` 表示整数，`text` 表示字符串，`@表名` 表示引用对应表的一条记录。

- `children` 包含 `id`, `guardian`, `original`, `requiredSupport`。
- `school_slots` 包含 `id`, `school`, `kind`, `detail`, `start`, `end`, `capacity`。
- `preferences` 包含 `id`, `child`, `primary`, `preferred`, `expires`。
- `permissions` 包含 `id`, `child`, `school`, `scope`, `event`, `at`。
- `school_messages` 包含 `id`, `child`, `slot`, `kind`, `actual`, `received`。
- `guardian_attempts` 包含 `id`, `preference`, `kind`, `at`。

## 使用资料

使用 Node.js 22.23.4。读取资料及检查关联只用 Node.js 自带模块。

```sh
npm ci --offline --ignore-scripts
npm test
npm run sample
```

`npm run sample -- children` 只输出指定表。读取程序输出原始资料，可用于本地重放，记录的出现顺序以各来源说明为准。
