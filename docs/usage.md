# 使用说明（直播 / 订阅）

本文是**上游沿用功能**的操作说明：直播 / IPTV、数据源订阅与分享、订阅格式（LibreTV-SourceList JSON）、
订阅行为。本分支新增的功能（服务端缓存、预取、TVBox 聚合接口、发现页）见
[README 的特色功能](../README.md#特色功能)；环境变量见 [configuration.md](./configuration.md)；
部署与运维见 [operations.md](./operations.md)。

- [直播 / IPTV（上游功能，未改动）](#直播--iptv上游功能未改动)
- [数据源订阅 / 分享（上游功能，未改动）](#数据源订阅--分享上游功能未改动)
  - [订阅格式（LibreTV-SourceList JSON）](#订阅格式libretv-sourcelist-json)
  - [兼容 TVBOX 配置与接口目录](#兼容-tvbox-配置与接口目录)
  - [订阅行为](#订阅行为)

---

## 直播 / IPTV（上游功能，未改动）

1. **添加直播源**：设置 → 源管理 → 直播源 → 填入 M3U/M3U8 地址（可选填 XMLTV 节目单地址）；也可在「数据源订阅」中导入，或用 `DEFAULT_LIVE_SOURCES` 预置。
2. **观看**：进入「直播」页，按分组标签筛选或搜索频道，点击即播；支持 HLS（m3u8）与 HTTP-FLV，直连失败自动走代理通道重试。
3. **节目单**：频道带 `tvg-id` 且订阅配置了 EPG 地址时，展示当前/接下来节目与播放进度。
4. **收藏与导出**：频道可收藏；订阅可一键导出为标准 M3U 文件，供 PotPlayer / VLC 等外部播放器使用。

本分支的精选直播列表**不随仓库分发**：部署后运行 `python3 tools/refresh-live.py`，脚本会收集多个公开播放列表、逐频道探活到分片一级，生成 `public/live-curated.m3u`；`public/tvbox.json` 里已预置对应的精选直播条目。列表由本机托管，需放行内网地址（`LIVE_ALLOW_PRIVATE=1`）。

> ⚠️ 项目不内置任何频道源，也不存储、不制作任何直播内容，仅提供第三方公开播放列表的解析与播放能力，内容的合法性由对应数据源负责。内网自建源默认被 SSRF 防护拦截，自部署者可显式设置 `LIVE_ALLOW_PRIVATE=1` 放行。

---

## 数据源订阅 / 分享（上游功能，未改动）

数据源（点播源 + 直播源）可以 **导出为一份 JSON → 托管到公开 URL → 他人在「设置 → 源管理 → 数据源订阅」里填入该 URL 订阅**。托管地址没有特殊要求（npoint.io、Gist、对象存储、任意静态托管均可），订阅由**服务端**拉取（拉取前经过 SSRF 校验），因此无需配置 CORS。

### 订阅格式（LibreTV-SourceList JSON）

```json
{
  "name": "我的源列表",
  "version": 2,
  "sources": [
    {
      "name": "示例点播源",
      "url": "https://example.com/api.php/provide/vod",
      "detail": "https://example.com",
      "isAdult": false
    }
  ],
  "liveSources": [
    {
      "name": "示例直播源",
      "url": "https://example.com/list.m3u",
      "epg": "https://example.com/epg.xml.gz"
    }
  ]
}
```

| 字段 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `name` | 顶层 | string | 否 | 列表名称，订阅后显示在订阅条目上 |
| `version` | 顶层 | number | 否 | 格式版本，当前为 `2`（新增 `liveSources`） |
| `sources` | 顶层 | array | 否 | **点播源**数组（Apple CMS 采集站），最多 100 个 |
| `sources[].name` | 项 | string | 否 | 源显示名；缺省时使用 URL 主机名 |
| `sources[].url` | 项 | string | **是** | Apple CMS 采集接口地址（公网 http/https） |
| `sources[].detail` | 项 | string | 否 | 详情页根地址，用于列表接口拿不到播放地址、需爬详情页的源 |
| `sources[].isAdult` | 项 | boolean | 否 | 成人内容标记，默认 `false` |
| `liveSources` | 顶层 | array | 否 | **直播源**数组（M3U 播放列表），最多 50 个 |
| `liveSources[].name` | 项 | string | 否 | 源显示名 |
| `liveSources[].url` | 项 | string | **是** | M3U 播放列表地址（http/https） |
| `liveSources[].epg` | 项 | string | 否 | XMLTV 节目单地址（`xml` / `xml.gz`） |

**兼容与限制**：只写 `sources` 的老订阅照常可用，只写 `liveSources` 则是纯直播订阅；裸数组视为点播源；按 `url` 去重；点播源需为公网地址（内网/回环/保留地址静默过滤），直播源在 `LIVE_ALLOW_PRIVATE=1` 时可用内网地址。

### 兼容 TVBOX 配置与接口目录

订阅地址也可以直接填 **TVBOX 配置**（`{"sites": [...], "lives": [...], "parses": [...]}`），服务端按内容结构自动识别：导入 `sites` 中 `type: 1` 的 JSON 接口、`lives` 中 `type: 0` 的 M3U；`type: 3` 的 Spider 站点需要 TVBOX 自身的 Spider 引擎，Node 侧无法执行，会跳过并如实计数（TVBOX 配置常含上百条站点且以 Spider 为主，只导入个位数到十几个属正常现象）。也可以填**接口目录**（裸数组，元素为 `{ "name": "...", "baseUrl": "..." }`）。

> ⚠️ 这与本分支新增的「**聚合接口**」是两件事：订阅导入是「把别人的多个源加进本站」；`/api/tvbox/cms` 是「把本站的多个源合成一个接口给 TVBox 用」。前者上游已有，后者是本分支新增。

### 订阅行为

- **订阅**：设置 → 源管理 → 数据源订阅 → 填入地址 → 「订阅」，导入的点播源自动勾选、直播源自动启用；
- **同步**：订阅条目上的 **⟳** 手动强制同步，整体替换该订阅名下的源；
- **自动刷新**：每个订阅可单独设置周期（关闭 / 1 / 3 / 7 / 14 / 30 天，默认关闭）；连续失败 3 次自动暂停；
- **导出分享**：可导出为上述 JSON，也可「发布为链接」上传到公开粘贴板。发布内容**公开可读**，需长期稳定请自行托管。
