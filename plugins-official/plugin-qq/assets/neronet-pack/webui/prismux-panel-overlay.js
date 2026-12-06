/*
 * Prismux Adapted NeroNet Panel Sync & Redesign Controller
 * Zero external network calls. Reads same-origin /prismux-pack-state.json
 * and /api/neronet/action-policy. Preserves NeroNet native UI & Required Notice.
 */
(function () {
  "use strict";

  var DOCK_ID = "pmx-nn-dock";
  var COLLAPSE_STORAGE_KEY = "prismux.neronet.overlay.collapsed.v1";
  var REQUIRED_NOTICE = "Required Notice: Copyright 2026 NeroNet 项目组";

  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function isCollapsed() {
    try {
      var saved = localStorage.getItem(COLLAPSE_STORAGE_KEY);
      if (saved === "0") return false;
      if (saved === "1") return true;
    } catch (_) {}
    return true;
  }

  function setCollapsed(val) {
    try {
      localStorage.setItem(COLLAPSE_STORAGE_KEY, val ? "1" : "0");
    } catch (_) {}
  }

  function fetchJsonNoStore(url) {
    return fetch(url, { cache: "no-store", headers: { Accept: "application/json" } })
      .then(function (res) {
        if (!res.ok) return null;
        return res.json();
      })
      .catch(function () {
        return null;
      });
  }

  function toggleConsoleTheme() {
    var root = document.documentElement;
    var isDark = root.classList.contains("dark") || root.dataset.consoleMode === "dark";
    var nextMode = isDark ? "light" : "dark";
    root.dataset.consoleMode = nextMode;
    root.dataset.theme = nextMode;
    root.classList.toggle("dark", nextMode === "dark");
    root.classList.toggle("light", nextMode !== "dark");
    root.style.colorScheme = nextMode;
    root.style.background = nextMode === "dark" ? "#0d0e12" : "#f6f5f0";
    try {
      var prev = JSON.parse(localStorage.getItem("neronet.console.visual.v1") || "{}");
      prev.mode = nextMode;
      localStorage.setItem("neronet.console.visual.v1", JSON.stringify(prev));
    } catch (_) {}
  }

  function arraysMatch(a, b) {
    var sa = Array.isArray(a) ? a.slice().sort() : [];
    var sb = Array.isArray(b) ? b.slice().sort() : [];
    if (sa.length !== sb.length) return false;
    for (var i = 0; i < sa.length; i += 1) {
      if (sa[i] !== sb[i]) return false;
    }
    return true;
  }

  function applyBodyPositionClass(position, collapsed) {
    document.body.classList.remove("pmx-nn-pos-top", "pmx-nn-pos-bottom");
    if (position === "top") {
      document.body.classList.add("pmx-nn-pos-top");
    } else if (position === "bottom") {
      document.body.classList.add("pmx-nn-pos-bottom");
    } else if (collapsed) {
      document.body.classList.remove("pmx-nn-pos-top", "pmx-nn-pos-bottom");
    }
  }

  function renderDock(packState, livePolicy) {
    var existing = document.getElementById(DOCK_ID);
    var dock = existing || document.createElement("aside");
    dock.id = DOCK_ID;
    dock.setAttribute("aria-label", "Prismux 装配插件与策略同步面板");

    var position =
      packState &&
      (packState.panelPosition === "top" ||
        packState.panelPosition === "sidebar" ||
        packState.panelPosition === "bottom")
        ? packState.panelPosition
        : "top";

    var collapsed = isCollapsed();
    dock.dataset.position = position;
    dock.dataset.collapsed = collapsed ? "true" : "false";
    applyBodyPositionClass(position, collapsed);

    var plugins = Array.isArray(packState && packState.plugins) ? packState.plugins : [];
    var enabledCount = plugins.filter(function (p) {
      return p && p.enabled;
    }).length;
    var diskProfiles =
      packState && packState.actionPolicy && Array.isArray(packState.actionPolicy.profiles)
        ? packState.actionPolicy.profiles
        : [];
    var diskExtras =
      packState && packState.actionPolicy && Array.isArray(packState.actionPolicy.extraActions)
        ? packState.actionPolicy.extraActions
        : [];
    var liveProfiles =
      livePolicy && Array.isArray(livePolicy.profiles) ? livePolicy.profiles : null;
    var synced = liveProfiles !== null ? arraysMatch(diskProfiles, liveProfiles) : null;
    var syncTone = synced === true ? "ok" : synced === false ? "warn" : "accent";
    var syncText =
      synced === true
        ? "策略已实机同步"
        : synced === false
          ? "策略已写入 · 重启生效"
          : "离线装配已就绪";
    var packVer = (packState && packState.packVersion) || "1.0.0";
    var deployedAt =
      packState && packState.deployedAt
        ? new Date(packState.deployedAt).toLocaleString("zh-CN", { hour12: false })
        : "未同步";

    var html =
      '<div class="pmx-nn-bar">' +
      '<div class="pmx-nn-brand">' +
      '<span class="pmx-nn-dot" data-tone="' +
      syncTone +
      '"></span>' +
      "<span>Prismux 二改内置版 NeroNet</span>" +
      '<span class="pmx-nn-pill" data-tone="accent">Pack v' +
      escapeHtml(packVer) +
      "</span>" +
      '<span class="pmx-nn-pill">插件 ' +
      enabledCount +
      "/" +
      plugins.length +
      "</span>" +
      '<span class="pmx-nn-pill" data-tone="' +
      syncTone +
      '">' +
      escapeHtml(syncText) +
      "</span>" +
      "</div>" +
      '<div class="pmx-nn-actions">' +
      '<button type="button" class="pmx-nn-btn" data-pmx-act="theme">深浅切换</button>' +
      '<button type="button" class="pmx-nn-btn" data-pmx-act="refresh">刷新同步</button>' +
      '<button type="button" class="pmx-nn-btn" data-pmx-act="toggle">' +
      (collapsed ? "展开装配详情" : "收起面板") +
      "</button>" +
      "</div>" +
      "</div>";

    if (!collapsed) {
      var profileBadges =
        diskProfiles.length > 0
          ? diskProfiles
              .map(function (p) {
                return '<span class="pmx-nn-code">' + escapeHtml(p) + "</span>";
              })
              .join(" ")
          : '<span class="pmx-nn-code">默认基础动作</span>';
      var liveBadges =
        liveProfiles !== null
          ? liveProfiles.length > 0
            ? liveProfiles
                .map(function (p) {
                  return '<span class="pmx-nn-code">' + escapeHtml(p) + "</span>";
                })
                .join(" ")
            : '<span class="pmx-nn-code">默认基础动作</span>'
          : '<span class="pmx-nn-code">未登录或暂未读取</span>';

      var cardsHtml = plugins
        .map(function (p, idx) {
          var enabled = Boolean(p && p.enabled);
          var linked = []
            .concat(Array.isArray(p.linkedProfiles) ? p.linkedProfiles : [])
            .concat(Array.isArray(p.linkedExtraActions) ? p.linkedExtraActions : []);
          var linkedHtml = linked
            .slice(0, 4)
            .map(function (item) {
              return '<span class="pmx-nn-code">' + escapeHtml(item) + "</span>";
            })
            .join("");
          return (
            '<div class="pmx-nn-card" data-enabled="' +
            (enabled ? "true" : "false") +
            '">' +
            '<div class="pmx-nn-card-head">' +
            '<span class="pmx-nn-card-title">#' +
            (idx + 1) +
            " " +
            escapeHtml(p.name || p.id) +
            "</span>" +
            '<span class="pmx-nn-pill" data-tone="' +
            (enabled ? "ok" : "") +
            '">' +
            (enabled ? "已启用" : "已停用") +
            "</span>" +
            "</div>" +
            '<div class="pmx-nn-card-desc">' +
            escapeHtml(p.description || "") +
            "</div>" +
            '<div class="pmx-nn-card-meta">' +
            '<span class="pmx-nn-code">' +
            escapeHtml(p.ecosystemOrigin || "Prismux 内置") +
            "</span>" +
            linkedHtml +
            "</div>" +
            "</div>"
          );
        })
        .join("");

      html +=
        '<div class="pmx-nn-body">' +
        '<div class="pmx-nn-policy-row">' +
        "<strong>磁盘策略 profiles：</strong>" +
        profileBadges +
        '<span style="margin-left:8px;"><strong>扩展动作：</strong><span class="pmx-nn-code">' +
        diskExtras.length +
        " 项</span></span>" +
        '<span style="margin-left:8px;"><strong>实机生效 profiles：</strong></span>' +
        liveBadges +
        '<span class="pmx-nn-pill" style="margin-left:auto;">web-credentials 已永久硬锁</span>' +
        "</div>" +
        '<div class="pmx-nn-grid">' +
        cardsHtml +
        "</div>" +
        '<div class="pmx-nn-footer">' +
        "<span>在 Prismux → 设置 → QQBOT →「NeroNet 装配插件」中可随时启停、调整顺序与面板位置 · 最近同步：" +
        escapeHtml(deployedAt) +
        "</span>" +
        "<span>" +
        escapeHtml((packState && packState.requiredNotice) || REQUIRED_NOTICE) +
        "</span>" +
        "</div>" +
        "</div>";
    }

    dock.innerHTML = html;

    if (!existing) {
      document.body.appendChild(dock);
    }

    dock.querySelectorAll("[data-pmx-act]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var act = btn.getAttribute("data-pmx-act");
        if (act === "toggle") {
          setCollapsed(!isCollapsed());
          renderDock(packState, livePolicy);
        } else if (act === "refresh") {
          void refreshOverlay();
        } else if (act === "theme") {
          toggleConsoleTheme();
        }
      });
    });
  }

  function refreshOverlay() {
    return Promise.all([
      fetchJsonNoStore("/prismux-pack-state.json"),
      fetchJsonNoStore("/api/neronet/action-policy"),
    ]).then(function (results) {
      renderDock(results[0], results[1]);
    });
  }

  function boot() {
    if (!document.body) return;
    void refreshOverlay();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
