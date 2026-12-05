# 古村激光扫描的可续站测绘

这是现场设备和独立岗位的本地台架。场地、设备值与班次来件使用合成数据。用 Node.js 22.14.0，无第三方包。从项目目录在不同终端分别启动现场设备。

```text
npm run device -- old-scan 7410
npm run device -- new-scan 7411
npm test
```

测试实际启动设备进程并在本机通信，覆盖读回、注入观测、写入权限和重启。接线细节见《接线》。场地资料位于 `data/venue.json`，包括设备、位置与业务边界。`data/shift.json` 保存一班记录中的现场观测和办事来件，设备启动时不会自动重放它。

| 台架 | 协议 | 数据项 | 数值依次含义 | 权限 |
| --- | --- | --- | --- | --- |
| old-scan | udp | sweep | 站号, 片段号, 起角十分度, 终角十分度, 梁跨局部序号, 最大偏差毫米 | 可写 |
| new-scan | http | points | 站号, 片段号, 锚点号, X 毫米, Y 毫米, Z 毫米, 梁跨号 | 可写 |
| line | http | tape | 控制点一, 控制点二, 实测毫米, 误差毫米, 版本 | 只读与观测 |
| stake | http | stake | 勘查单, 梁跨, 标记号, 签收位, 归还位 | 可写 |

## 现场服务（service/）

设备台架只是寄存器，真正的业务账本在 `service/`。服务用 Node 内置 http/dgram，无第三方包，状态整体落盘到 `data/runtime/state.json`，重启不丢账。

```text
npm run device -- old-scan 7410
npm run device -- new-scan 7411
npm run device -- line 7412
npm run device -- stake 7413
npm run serve -- 7400 data/runtime/state.json endpoints.json
```

`endpoints.json` 形如 `{"old-scan":7410,"new-scan":7411,"line":7412,"stake":7413}`。未接线的设备走 `/ingest` 会回 503；交班导入用 `/admin/import`，不依赖真机。

### 接口与业务规则

| 主题 | 接口 | 规则 |
| --- | --- | --- |
| 来件入库 | `POST /ingest`（真机）、`POST /admin/import`（交班） | 按 `设备/重启号/序号` 识别。重复来件（含备用网关积压补交）值一致则保留原覆盖并标记 duplicate；同序号不同值直接 409，绝不静默换面 |
| 卷次 | `POST /rolls`、`POST /rolls/close` | 收卷前分片只是 pending，施工侧看不到“已到机器”；收卷后才确认 |
| 控制点与站位 | `POST /controls`、`POST /stations/recalibrate`、`GET /stations` | 站位钉在首测锚点的控制点版本上；控制点移动后旧站位不沿用新坐标，必须走重校 |
| 拼合 | `POST /assembly`、`GET /assembly/latest` | 枚举各站候选对齐，用闭合误差、梁跨相邻、锚点钉死三重约束过滤；只交付所有合法对齐共识且覆盖充分的梁位，存疑列入 ambiguous，观测中断写入 gaps 并注明能引导哪次复测。`throughRollId` 可限定只看截至某卷的证据 |
| 补测请求 | `POST /requests`、`POST /requests/produce` | 测绘员提站位与证据缺口；台架只有接到请求、且基准架已架设时才产出新站位片段 |
| 三脚架台架 | `POST /stands/book|setup|move|release` | 西廊上午只架一次；同架同时段只能一个班组持有，实体标记未随放样单归还不得交给第二队；移架到闭合边补测留痕，且受可通行窗口约束 |
| 放样单 | `POST /sheets`、`/sheets/sign|return|dispute|remark|reissue`、`GET /sheets` | 只含已证梁位；签收即冻结；补证推翻原范围必须登记争议并实际回收或改标，才能换发，已领走的版本不会被静默替换 |
| 追溯 | `GET /ledger`、`GET /fragments`、`GET /observations`、`GET /health` | 全部关键动作入账 |

另一段廊架只需扩展 `data/venue.json` 的梁跨与控制点，设备接入、闭合检查、补测与现场签收流程直接复用（见测试“另一段廊架增添控制点”）。
