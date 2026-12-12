/*
 * 渐进披露 ? 问号说明文案、模式对比矩阵与轻量线性 SVG 图标集
 */
(function (global) {
  "use strict";

  var NS = (global.TauSyncMockup = global.TauSyncMockup || {});

  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  var ICON_PATHS = {
    cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
    cloudUp:
      '<path d="M12 13v8"/><path d="m8 17 4-4 4 4"/><path d="M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242"/>',
    cloudDown:
      '<path d="M12 13v8"/><path d="m8 17 4 4 4-4"/><path d="M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242"/>',
    cloudOff:
      '<path d="m2 2 20 20"/><path d="M5.782 5.782A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.307-.193"/><path d="M21.532 16.5A4.5 4.5 0 0 0 17.5 10h-1.79A7.008 7.008 0 0 0 10 5.07"/>',
    refresh:
      '<path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/><path d="M8 16H3v5"/>',
    layers:
      '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
    zap: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
    check: '<polyline points="20 6 9 17 4 12"/>',
    checkCircle: '<circle cx="12" cy="12" r="9"/><path d="m9 12 2 2 4-4"/>',
    pause:
      '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
    play: '<polygon points="6 4 20 12 6 20 6 4"/>',
    alert:
      '<circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>',
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/>',
    shieldAlert:
      '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>',
    laptop:
      '<rect x="3" y="4" width="18" height="12" rx="2"/><line x1="2" y1="20" x2="22" y2="20"/>',
    phone:
      '<rect x="6" y="2" width="12" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/>',
    tablet:
      '<rect x="4" y="2" width="16" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/>',
    database:
      '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/><path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3"/>',
    folder:
      '<path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/>',
    file: '<path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/>',
    image:
      '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>',
    plug: '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
    copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    qr: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3z"/><path d="M20 14v3h-3"/><path d="M14 20h7"/>',
    trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/>',
    history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
    fileText:
      '<path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>',
    wifiOff:
      '<line x1="2" y1="2" x2="22" y2="22"/><path d="M8.5 16.5a5 5 0 0 1 7 0"/><path d="M2 8.82a15 15 0 0 1 4.17-2.65"/><path d="M10.66 5c4.01-.36 8.14.9 11.34 3.76"/><line x1="12" y1="20" x2="12.01" y2="20"/>',
    arrowLeft: '<line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>',
    arrowRight: '<line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/>',
    chevronRight: '<polyline points="9 18 15 12 9 6"/>',
    chevronDown: '<polyline points="6 9 12 15 18 9"/>',
    chevronLeft: '<polyline points="15 18 9 12 15 6"/>',
    square: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
    sparkles: '<path d="m12 3-1.9 5.8L4 11l6.1 2.2L12 19l1.9-5.8L20 11l-6.1-2.2Z"/>',
    sliders:
      '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="2" y1="14" x2="6" y2="14"/><line x1="10" y1="8" x2="14" y2="8"/><line x1="18" y1="16" x2="22" y2="16"/>',
    arrowUp: '<line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/>',
    arrowDown: '<line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/>',
    radio:
      '<circle cx="12" cy="12" r="2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49m-8.48-.01a6 6 0 0 1 0-8.49m11.31-2.82a10 10 0 0 1 0 14.14m-14.14 0a10 10 0 0 1 0-14.14"/>',
    server:
      '<rect x="2" y="3" width="20" height="8" rx="2"/><rect x="2" y="13" width="20" height="8" rx="2"/><line x1="6" y1="7" x2="6.01" y2="7"/><line x1="6" y1="17" x2="6.01" y2="17"/>',
    eye: '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
    eyeOff:
      '<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/>',
    more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
    terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
  };

  function icon(name, size, extraClass) {
    var sz = size || 16;
    var path = ICON_PATHS[name] || ICON_PATHS.cloud;
    var cls = extraClass ? ' class="' + esc(extraClass) + '"' : "";
    return (
      '<svg width="' +
      sz +
      '" height="' +
      sz +
      '" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"' +
      cls +
      ">" +
      path +
      "</svg>"
    );
  }

  function helpTrigger(topicId, ariaLabel) {
    var topic = HELP_TOPICS[topicId];
    var title = ariaLabel || (topic ? topic.title : "查看说明");
    return (
      '<button type="button" class="help-btn" data-help-topic="' +
      esc(topicId) +
      '" ' +
      'aria-label="' +
      esc(title) +
      '" title="' +
      esc(title) +
      '">?</button>'
    );
  }

  var HELP_TOPICS = {
    "mode-compare": {
      title: "两种同步方式的区别",
      table: {
        headers: ["", "覆盖同步", "增量同步"],
        rows: [
          ["同时修改", "不合并，需先拉取再写", "自动合并，不弹冲突框"],
          ["日常速度", "每次传整份资料库", "仅首次较慢，平时秒级"],
          ["适合习惯", "只在一台设备写作", "电脑、手机同时使用"],
        ],
      },
    },

    "legacy-migration": {
      title: "多台设备怎么开启增量同步？",
      lead: "只需在内容最全的主设备开启一次「增量同步」。其他设备直接用「连接其他设备的资料库」配对加入，不要各自单独开启。",
    },

    "legacy-plugins": {
      title: "旧插件留本机只读",
      lead: "勾选后旧插件数据会完好留在当前设备查看，不会丢失也不会传到云端；等插件更新后再自动同步。",
    },

    "conflict-merge": {
      title: "多端同时修改",
      lead: "不会弹出覆盖选择框。电脑和手机同时编辑时，两边写的内容都会自动合并保留；误删的内容可在「最近删除」找回。",
    },

    "remove-device": {
      title: "移除设备",
      lead: "移除后整理云端不再等这台设备。就算它以后再次联网，也会自动重新加入并保留期间的离线修改。",
    },

    "cloud-gc": {
      title: "后台自动整理安全吗",
      lead: "平时无需手动操作，空闲时自动清理无用附件和旧历史。正在用的笔记和附件都受保护；只有所有常用设备都在线确认后才会清理，随时可中止。",
    },

    "diagnostics-privacy": {
      title: "隐私说明",
      lead: "只含同步状态和报错原因，不含笔记内容、聊天记录、附件、账号密码或本机路径。",
    },

    "auto-sync-frequency": {
      title: "自动同步频率怎么选？",
      bullets: [
        "1 分钟：适合电脑与手机高频来回切换写作。",
        "5 分钟（推荐）：兼顾及时性与流量电耗。",
        "10 分钟或关闭：最省电，也不易触发 WebDAV / 网盘限流。",
      ],
      note: "开启「回到前台立即同步」后，从电脑换到手机打开就会马上同步，不必等下一周期；随时也可点「立即同步」。",
    },

    "overwrite-no-auto": {
      title: "为什么覆盖同步不提供自动同步开关？",
      lead: "覆盖同步以整份资料库直接覆盖，不会合并两边同时做的修改；若在后台自动覆盖，容易把另一端未同步的改动盖掉。需要后台自动同步，请切换到「增量同步」。",
    },

    "realtime-push": {
      title: "实时推送",
      bullets: [
        "当前服务支持实时推送，本机改完约 1 秒就会同步，其他设备的修改也会立刻送达。",
        "网络暂时波动时会自动退回定时检查，网络恢复后自动重连并补齐改动。",
        "手机切到后台会暂停连接以省电，切回前台会自动重连。",
      ],
    },

    "resource-download-mode": {
      title: "附件下载方式",
      bullets: [
        "不管选哪一项，你在这台设备新加的图片、音频和 PDF 都会自动上传，其他设备随时能看。",
        "本地会自动控制空间占用（电脑约 512 MB、手机约 256 MB），不会把设备塞满；很久没看的附件清理后，下次点开会自动重新下载。",
      ],
    },

    "self-hosted-realtime": {
      title: "自部署实时同步服务",
      lead: "适合自托管服务器或 NAS（支持 Docker 一键部署），提供秒级实时推送能力，按改动增量同步、通过 HTTPS/WSS 分块校验传输。",
    },
  };

  function renderHelpHtml(topicId) {
    var topic = HELP_TOPICS[topicId];
    if (!topic) return "";
    var html = "";
    if (topic.lead) {
      html += "<p>" + esc(topic.lead) + "</p>";
    }
    if (topic.table) {
      html += '<table class="compare-table"><thead><tr>';
      topic.table.headers.forEach(function (h) {
        html += "<th>" + esc(h) + "</th>";
      });
      html += "</tr></thead><tbody>";
      topic.table.rows.forEach(function (row) {
        html += "<tr>";
        row.forEach(function (cell) {
          html += "<td>" + esc(cell) + "</td>";
        });
        html += "</tr>";
      });
      html += "</tbody></table>";
    }
    if (topic.bullets && topic.bullets.length) {
      html += '<ul class="help-list">';
      topic.bullets.forEach(function (item) {
        html += "<li><span>" + esc(item) + "</span></li>";
      });
      html += "</ul>";
    }
    if (topic.note) {
      html += '<div class="help-note">' + esc(topic.note) + "</div>";
    }
    return html;
  }

  NS.esc = esc;
  NS.icon = icon;
  NS.helpTrigger = helpTrigger;
  NS.HELP_TOPICS = HELP_TOPICS;
  NS.renderHelpHtml = renderHelpHtml;
})(window);
