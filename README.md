用途：去掉不感兴趣、从不关注的直播间，避免信息过于冗余、快速定位自己想看的直播间；可以自定义展示顺序，更改展示优先级。但ui不能保持原版风格

# B站直播列表自定义排序（Chrome 扩展 v1.5.7）

[![tests](https://github.com/plutoae0822/bilibili-live-sort/actions/workflows/tests.yml/badge.svg)](https://github.com/plutoae0822/bilibili-live-sort/actions/workflows/tests.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## 自绘和原版为什么有差异（这是上限，不是 bug）

「我的关注」的卡片是 B 站组件内部渲染的节点，DOM 只在它渲染的那 9 个里；要显示别的直播间，只能另造节点。自绘卡片的 HTML/CSS 由扩展自己写，**只能模仿大样式**（16:9 封面、圆角、角标、头像昵称条），字体渲染、封面裁切、阴影层次、hover 动效这些细节不可能和原生像素级一致——这就是自绘方案的上限。

**所以默认走原生模式：完全不画卡片**，只重排 B 站组件里的关注数组，让 B 站自己渲染。界面 100% 原版，只有顺序不同。

v1.5.2 起：旧版本自动写入的「自绘=开」会被**一次性迁回原生**（你之前看到的自绘界面就是它）；以后只有你手动点「自绘九宫格：开」才会自绘。面板顶部会明确显示当前模式：

| 面板显示 | 含义 |
| --- | --- |
| `原生模式` | 原版界面 + 你的顺序（推荐） |
| `自绘模式` | 扩展画的卡片，与原版有差异，仅兜底 |
| `原生模式还没生效` | 没找到页面组件数据，当前只能页内排序，刷新页面再试 |

管理这两个地方的直播间顺序，**两处共用同一份顺序**：

| 区域 | 位置 |
| --- | --- |
| 正在直播 | <https://t.bilibili.com/> 左侧「正在直播」栏目 |
| 我的关注 | <https://link.bilibili.com/p/center/index#/user-center/follow/1> |

## 界面示意

![界面示意](docs/preview.svg)

> 示意图：左侧是扩展面板，右侧是按你的顺序排列后的九宫格（原生模式下就是 B 站自己的卡片）。

## B 站原版是怎么更新直播状态的

网页端**不是长连接推送，而是 HTTP 轮询**（长连接只用在直播间页面的弹幕）。它用三样东西：

1. **关注列表** `xlive/web-ucenter/user/following`
   分页拿关注（`page_size` 上限 10），每条带 `live_status`、整个响应带 `live_count`。首屏和翻页用它。
2. **在播列表** `xlive/web-ucenter/v1/xfetter/GetWebList`
   一次返回“关注中正在直播”的房间：
   - `hit_ab=true`：`data.rooms` 是**全部在播**房间（`live_status` 有 1 直播中 / 2 轮播中）；
   - `hit_ab=false`：只给前 10 个；
   - 注意 `count` 在 `hit_ab=true` 时恒为 0、`not_living_num` 在 `hit_ab=false` 时恒为 0，不能当总数用。
   页面靠它刷新“谁在播”，一次请求就够，所以原版成本很低（它只需要当前页/在播集合）。
3. **批量状态** `room/v1/Room/get_status_info_by_uids?uids[]=...`
   按 uid 批量查状态，第三方开播监控脚本常用。

所以原版的“实时” = 几十秒一次轮询 + 只关心当前页；真正的开播推送走站内信/APP 通知，不在这个页面上。

**对我们的意义**：自绘要显示全部（几百个），不能学原版只刷当前页。v1.5.5/1.5.6 已改为用 `GetWebList?hit_ab=true` 每 60 秒自查一次——一次请求拿到全部在播集合，没出现的就是未开播，等价于拿全量状态但不重拉 40 页列表。

参考：[follow_up_live.md](https://github.com/BACNext/bilibili-API-collect-backup/blob/master/docs/live/follow_up_live.md)、[live/info.md](https://github.com/pskdje/bilibili-API-collect/blob/main/docs/live/info.md)。

## 实时直播状态（v1.5.7：自动刷新，不需要手动拉表）

状态来源按优先级自动切换，全程不用你点「重新拉取」：

1. **页面组件数据**：B 站自己的 Vue/Vuex 里存着关注的 `roomid / uname / live_status`，它每几十秒轮询更新；扩展每 2.5 秒读一次。能找到时零请求。
2. **按 uid 批量状态**（有 uid 时）：`room/v1/Room/get_status_info_by_uids`，每 60 秒查我们自己那批 uid，**开播/下播双向权威**，400 人约 8 次请求。
3. **在播列表**（没有 uid 时）：`GetWebList?hit_ab=true`，**只做正向**——只把返回的房间标为直播中，**绝不用"没出现"去推断未开播**（v1.5.6 就是这一步做错，导致打开页面 1 秒后全变未开播）。
4. **整表重拉**（前三层都不可用）：每 10 分钟后台静默重拉一次关注列表。
5. 最后才是本地快照。

判断当前走哪一层：`__lpLiveSort.diagnose()` 里的 **`statusSource`** —— `page` = 页面数据、`api` = 接口、`snapshot` = 仅快照。

> v1.5.7 修复：打开关注页 1 秒后所有卡片变成"未开播"。原因是轮询返回空/不完整时被当成"全部未开播"。现在不会再有"缺席即离线"的判断。
>
> uid 会在你下次点「拉取关注」时一并写入（接口本来就返回 `uid`）。没 uid 的老数据会先走第 3 层，并靠第 4 层补齐。

## 两种工作模式

### 原生模式（默认，推荐）

「我的关注」页是一个 Vue 2 应用：九宫格和底部分页都由组件里的“关注数组”渲染。原生模式**不动 DOM、不改样式**，直接把这个数组按你的顺序重排，B 站自己重新渲染：

- 卡片、分页、计数、hover 效果……全部是 B 站原生的，**UI 与原来一模一样**，只有顺序不同。
- 跨页也成立：第 1 页就是你排的前 9 个，第 2 页是 10~18……
- 「永不显示」会把这个主播从原生数组里摘掉，B 站的分页和总数跟着变；恢复时自动加回。
- 面板状态会显示 **`原生模式`**，提示语为“已直接重排 B 站自己的关注列表”。

如果你的页面结构变了、找不到组件数据，会自动退回「页内重排」（仍然不改任何样式，只是只能调当前页这 9 个的顺序）。

### 自绘模式（默认关闭，仅兜底）

面板「自绘九宫格：开」时，隐藏 B 站网格，由扩展自绘 9 格 + 分页。用途是原生模式找不到组件数据时的兜底，或你想固定 9 个/页的自绘视图。**它不是 100% 原版**，所以默认关闭。

## 用法

1. 先点 **拉取关注**（一次拉全量，约 400 个；缓存本地，可随时重拉）。
2. 点 **排序列表**，左侧弹出一行一个直播间的竖列表。
3. 拖动行，或点行后按 `↑` `↓` 调整。
   - 原生模式下：B 站九宫格立即按新顺序重新渲染（第 1 页 = 前 9 个）。
   - 行尾 `✕` = 永不显示；底部「已隐藏 N」可查看/恢复。
4. 点行可定位到页面对应卡片。

排序规则：记录过的按你的顺序排前面，其余「直播中」在前、「未开播」在后——和 B 站原来的分组一致。

### 面板上的「新卡片排到最前」

指：**还没进过你排序记录的直播间**（新开播的、新关注的、或者你从没拖过它的），在排序列表和页面里放在哪一头。

- 关（默认）：排在已排序的那些**后面**——你排好的位置不会被新人插队；
- 开：排在已排序的那些**前面**——新出现的（尤其刚开播的）先给你看到。

页面上依旧遵守「直播中在前、未开播在后」的分组，所以「最前」是指各自分组里的最前。
（v1.5.4 起，这个开关在原生模式、自绘模式和排序列表里行为一致；之前它只影响页内重排。）

## 黑名单

- 昵称或房间号任一命中即隐藏；原生模式从数组移除，接管/兜底模式用 `display:none`。
- 只存本地，不碰你的 B 站关注关系。

## 去重规则

- 昵称或房间号任一重叠 → 视为同一人，合并成一行并补齐字段。
- 昵称统一：去掉空白、全角空格、零宽字符、首尾引号。
- 同名但两个不同房间号 → 保留两条。

## 安装

1. `chrome://extensions` → 开启「开发者模式」
2. 「加载已解压的扩展程序」→ 选本文件夹 `bilibili-live-sort`
3. 回到两个页面，右下角出现「⇅ 直播排序」面板

> 目录别挪走或删掉，Chrome 直接引用这个文件夹。

## 本地存储

```js
"lpLiveSort.order.shared" // 共用顺序 [{n,r}, ...]
"lpLiveSort.favs"         // 拉取到的全部关注 { ts, list:[{n,r,live,face,cover}] }
"lpLiveSort.blocked"      // 永不显示 { list:[{n,r}] }
"lpLiveSort.learned"      // 手动标记的区域选择器
"lpLiveSort.names"        // 昵称 → 房间号 对照
```

## 排错

`F12` 控制台执行：

```js
__lpLiveSort.diagnose()
```

关注 `nativeMode`（是否原生数据级生效）、`lists`、`favsCount`、`blockedCount`、`orderSize`。

- `nativeMode: true` → 顺序已写进 B 站组件数据，界面是原生的。
- `nativeMode: false` 且 `lists` 为空 → 页面结构变了，先用「标记区域」，或改用接管模式。

## 目录结构与测试

```
bilibili-live-sort/
├─ manifest.json
├─ core.js              # 身份识别、去重合并、排序计算
├─ content.js           # 面板、列表、原生数据级排序、接管视图、拉取关注、黑名单
├─ content.css
├─ icons/
├─ docs/preview.svg     # README 里的界面示意图
├─ test/
│  ├─ core.test.cjs     # 20 个用例
│  └─ content.test.cjs  # 34 个用例（假 DOM + 假 Vue 实例 + 假接口）
├─ tools/make-icons.py
├─ .github/
│  ├─ workflows/tests.yml     # push / PR 自动跑测试
│  ├─ workflows/release.yml   # 打 tag 自动打包并挂到 Release
│  └─ ISSUE_TEMPLATE/         # Bug / 功能建议 表单
├─ CHANGELOG.md
├─ LICENSE              # MIT
└─ README.md
```

```powershell
node test/core.test.cjs
node test/content.test.cjs
```

## 开发与发布

- 改完代码后在 `chrome://extensions` 点扩展的刷新图标即可生效，无需构建。
- 提 PR 前跑一遍上面的两个测试，CI 也会在 push / PR 时跑。
- 发版：**打 tag 并 push** 即可，`release` 工作流会跑测试、打包并自动创建 Release：

```powershell
git tag v1.5.8
git push origin v1.5.8
```

- 本地手工打包（不依赖 CI）：只压 `manifest.json / core.js / content.js / content.css / icons/ / README.md`，
  产物 `bilibili-live-sort-<version>.zip` 已在 `.gitignore` 里忽略，不要提交进仓库。
- 遇到问题请用仓库的 **Issues** 表单提交，Bug 表单会提示你附上 `__lpLiveSort.diagnose()` 的结果。

## 免责声明

- 本项目是**非官方**的本地浏览器扩展，与哔哩哔哩无隶属关系。
- 只做页面展示层的排序与过滤：不改账号数据、不自动关注/取关、不发送弹幕，也不绕过任何付费或权限。
- 排序、黑名单、区域标记都存在你浏览器的 `chrome.storage.local`，不会上传。
- 「拉取关注」与状态刷新会请求 B 站公开的只读接口，请自行控制频率；接口变更或风控导致失败属正常情况。
- 请遵守哔哩哔哩的用户协议与相关法律法规；因使用本项目产生的风险由使用者自行承担。

## 许可证

[MIT](LICENSE)

## 已知边界

- 只支持 Chromium 系浏览器（Chrome / Edge / Brave）。
- 原生模式依赖 B 站前端的 Vue 数据结构（关注数组字段 `roomid` / `uname`）；改版后可能失效，此时退回页内重排或接管模式。
- 排序是纯前端摆放：不修改 B 站账号数据，换设备/浏览器不同步。
- 「拉取关注」依赖 B 站接口与登录态，失败时仍可用页面卡片排序。
- 拉取到的是「曾直播过的关注」，从未开播过的关注 B 站只给数量、不给明细。
