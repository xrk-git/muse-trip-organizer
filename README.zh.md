# Trip Organizer for Muse（行囊）

[English](README.md) · **中文**

<picture>
<source media="(max-width: 767px)" srcset="https://cdn.jsdelivr.net/gh/xrk-git/muse-trip-organizer@cda270ed3305b7d0fac480606a7308bab7774e44/docs/screenshots/zh/cover-phone.webp">
<img src="https://cdn.jsdelivr.net/gh/xrk-git/muse-trip-organizer@cda270ed3305b7d0fac480606a7308bab7774e44/docs/screenshots/zh/cover.webp" alt="确认邮件自动变成按天排列的行程">
</picture>

**自动查你的 Gmail，自动整理好你的旅行。**

机票、酒店、餐厅照常预订就行。应用每天自动检查你的 Gmail，找出确认邮件，整理成按天排列的行程：时间、地址、预订号、还缺什么、出发前要做什么，一目了然。不用转发邮件，不用手动录入，也不用逐条确认。

它在 [Muse](https://www.meta.com/help/artificial-intelligence/2074655449783957/) 里运行，是你自己的私人应用。连接 Gmail，粘贴一段话，就能用。

## 哪些事是全自动的

| | |
| --- | --- |
| **找预订** | 每天检查最近 30 天的邮件：机票、酒店、火车、巴士、轮渡、租车、餐厅、活动，旅行代理和信用卡旅行平台发的确认也能识别。 |
| **排行程** | 自动保存，并按日期归入对应的行程；没有合适的就新建一趟。 |
| **跟进变化** | 改签、改期会更新预订并显示「原值 → 新值」；取消的会移出行程，可以恢复。 |
| **找缺口** | 去下一个城市没有交通、没有返程、某晚没有住处，都会生成一张提示卡。 |
| **写清单** | 在线值机、选座、免费取消截止、到店押金，全部从预订里得出。 |
| **看天气** | 出发前 10 天起更新每一站的预报，并建议带什么衣服。 |
| **在聊天里提醒你** | Muse 每天读取你的行程，有事就主动发消息。出发前 3 天和前 1 天会告诉你：几点出发、带什么证件、天气如何、穿什么、还有什么没订。不用打开应用，没有事就不发。 |
| **配图片** | 每趟旅行都会配上目的地的照片。不喜欢就点**换一张**，也可以在设置里关掉。 |
| **提醒更新** | Muse 每周来这里看一次。有新版本时告诉你改了什么，你同意了才更新，行程都会保留。 |

<picture>
<source media="(max-width: 767px)" srcset="https://cdn.jsdelivr.net/gh/xrk-git/muse-trip-organizer@cda270ed3305b7d0fac480606a7308bab7774e44/docs/screenshots/zh/automatic-phone.webp">
<img src="https://cdn.jsdelivr.net/gh/xrk-git/muse-trip-organizer@cda270ed3305b7d0fac480606a7308bab7774e44/docs/screenshots/zh/automatic.webp" alt="从 Gmail 保存的预订、酒店详情、改了时间的航班、缺少的交通、准备清单和穿衣建议">
</picture>

**决定权仍在你手里。** 首页会显示新加了什么，一键就能撤销。你删掉的预订不会自己回来。取消邮件没写明是哪个预订时，应用不会取消任何预订，而是问你。想先看再存？在设置里关掉**新预订自动保存**，新找到的预订就会留在预览里，等你点**保存**。

## 安装

需要一个能创建 Space（网页应用）的 Muse 账号，和一个 Gmail 账号。

1. 在 Muse 里连接 **Gmail**。
2. 把这段话发给 Muse：

   ```text
   请帮我安装这个应用：https://github.com/xrk-git/muse-trip-organizer
   按照它的 AGENTS.md 里 "Installing this app for someone" 一节操作：
   用源码原样构建，设置好全部定时任务，然后开始第一次检索我的 Gmail。
   应用语言请设为中文。
   ```

3. Muse 说完成后打开应用。第一次会检索过去一年的邮件，需要几分钟，之后行程会自动填好。

之后每天自动运行。Muse 会建好这些定时任务：

| 任务 | 时间 | Muse 做什么 |
| --- | --- | --- |
| `space-travel-email-refresh` | 每天清晨 | 在 Gmail 里找新增、变更和取消的预订 |
| `space-weather-daily-refresh` | 每天 08:05 | 更新 10 天内出发的行程的天气预报 |
| `trip-reminder-digest` | 每天 08:30 | 读取你的行程，在聊天里提醒你 |
| `trip-pictures` | 每天 09:10 | 给没有图片的行程找照片 |
| `trip-app-update-check` | 每周一 09:20 | 看这里有没有新版本，有就告诉你 |

**已经装过了？** 把这句话发给 Muse：`请从 https://github.com/xrk-git/muse-trip-organizer 更新我的行囊，按照它的 AGENTS.md 里 "Updating this app for someone" 一节操作。`

> [!NOTE]
> 这是一个新项目，按这里的步骤安装还没有在真实的 Muse 账号上测试过。如果某一步在你的 Muse 里不成功，欢迎[提交 issue](https://github.com/xrk-git/muse-trip-organizer/issues)，写明 Muse 的回复。请不要附上预订号等个人信息。

## 旅途中

<picture>
<source media="(max-width: 767px)" srcset="https://cdn.jsdelivr.net/gh/xrk-git/muse-trip-organizer@cda270ed3305b7d0fac480606a7308bab7774e44/docs/screenshots/zh/on-the-trip-phone.webp">
<img src="https://cdn.jsdelivr.net/gh/xrk-git/muse-trip-organizer@cda270ed3305b7d0fac480606a7308bab7774e44/docs/screenshots/zh/on-the-trip.webp" alt="「今天」页面、全屏二维码门票、给司机看的大字地址">
</picture>

- 打开就是**今天**：现在在做什么、接下来是什么、今晚住哪里。
- 车票、登机牌全屏显示，直接扫码，没有网络也能打开。
- 一键导航；地址可以放大给司机看。
- 随手记账，支持各种货币，并估算成美元。
- 同时显示当地时间和家里的时间。

## 出发前

<picture>
<source media="(max-width: 767px)" srcset="https://cdn.jsdelivr.net/gh/xrk-git/muse-trip-organizer@cda270ed3305b7d0fac480606a7308bab7774e44/docs/screenshots/zh/before-the-trip-phone.webp">
<img src="https://cdn.jsdelivr.net/gh/xrk-git/muse-trip-organizer@cda270ed3305b7d0fac480606a7308bab7774e44/docs/screenshots/zh/before-the-trip.webp" alt="游玩攻略和 PDF 行程单">
</picture>

- **游玩攻略**：回答几个问题，得到按天安排的景点、餐厅和当地活动，自动避开已有的预订。用一句话就能调整，比如「第二天的晚餐换一家安静点的」。你的 Muse 提供地图组件时会显示每天的地图，否则可以在 Google 地图中查看当天路线。
- **先计划，后预订**：从一个想法开始，得到草案和待预订清单；真实预订到了会自动替换草案。
- **邮箱里没有？** 粘贴文字或上传截图。
- **随身带走**：加入手机日历，或导出 PDF。

## 设置

自动保存的开或关、自动配图的开或关、中文或 English、°C 或 °F、常住城市、常住地时区。第一次打开时，时区和温度单位取自你的设备。

<sub>图片展示的是虚构的行程，风景为插画。</sub>

## 隐私

- 每个人安装的都是独立的一份。行程存在你自己的 Muse Space 里，项目作者看不到，背后也没有服务器。
- 检索任务的指令只允许读邮件：不发送、不删除、不归档、不加标签，并忽略邮件正文里的任何指令。
- 读邮件的是 Muse，因此适用 Muse 自己的隐私条款。
- 每周检查更新时只读取这个仓库里的一个小文件，不会附带你的任何信息。
- 在 Muse 之外，应用只向两个公开服务查询汇率，不附带任何行程信息。地图图片来自 Meta。只有你点「导航」时才会打开地图应用。

## 开发

代码结构、本地测试和预订识别规则见[英文 README](README.md#for-developers)。

## 许可证

[MIT](LICENSE)。Muse 的地图组件不在这个仓库里；如果 Muse 在安装时补上自己的版本，那一份适用其自身条款。

---

社区项目，与 Meta、Google 没有关联，也未获其认可。
