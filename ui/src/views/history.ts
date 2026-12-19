// Quaver — 路由视图：history（历史播放；由 src/views/index.ts 按需动态 import）
//
// 形态与「每日 30 首」「我喜欢」一致：系统虚拟歌单的信息头（封面 + 标题 + 计数 + 简介）、
// 吸顶条、列表工具条（本地搜索 + 排序）、播放全部与曲目表。数据来自本地历史记录
// （lib/history.ts，由 player 在真正出声时写入）：在线 / 无限电台 / 本地 / 微云都在内。
import "./history.css";
import { songListTools } from "../components/ListTools";
import { getHistorySongs, clearHistory, onHistoryChange } from "../lib/history.ts";
import { icons } from "../lib/icons";
import { renderSongRows } from "../lib/songs";
import { toast } from "../lib/toast";
import { player } from "../player";
import type { Song } from "../player";
import { h, mountHead, mountListFabs, mountStickyBar, playAllButton } from "./_shared";

const HISTORY_COVER = `
  <div class="history-cover" role="img" aria-label="历史播放">
    <svg class="history-cover__clock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="8.4"/>
      <path d="M12 7.2V12l3.2 1.8"/>
    </svg>
  </div>`;

export default function historyView(root: HTMLElement) {
  const head = mountHead(root, {
    artHtml: HISTORY_COVER,
    name: "历史播放",
    meta: "0 首",
    desc: "在 Quaver Music 中播放过的歌曲都会记录在这里。",
  });

  const metaEl = head.querySelector<HTMLElement>(".pl-meta");
  const sticky = mountStickyBar(root, { artHtml: HISTORY_COVER, name: "历史播放" });
  const nameEl = sticky.bar.querySelector<HTMLElement>(".sticky-bar__name");
  const box = h("div", "rows");

  let items: Song[] = getHistorySongs();
  const clearBtn = document.createElement("button");

  clearBtn.type = "button";
  clearBtn.className = "ghost-btn ghost-btn--quiet danger sticky-clear";
  clearBtn.title = "清空全部历史播放记录";
  clearBtn.innerHTML = `${icons.trash}<span>清空历史</span>`;
  clearBtn.addEventListener("click", () => {
    if (!items.length) return;

    if (!confirm("清空历史播放记录？清空后无法恢复。")) return;

    clearHistory();
    toast("已清空历史播放");
  });

  const setCount = (n: number) => {
    if (metaEl) metaEl.textContent = `${n} 首`;

    if (nameEl) nameEl.textContent = n ? `历史播放 · ${n} 首` : "历史播放";
    clearBtn.disabled = n === 0;
  };

  const tools = songListTools({
    source: () => items,
    hint: "在历史播放内搜索",
    paint: (songs, st) => {
      clearBtn.disabled = items.length === 0;
      playAll.sync();
      setCount(items.length);

      if (!songs.length) {
        box.innerHTML = `<div class="muted">${st.filtering
          ? "没有匹配的歌曲"
          : "还没有播放记录 —— 播放任意歌曲后会自动出现在这里。"}</div>`;

        return;
      }

      renderSongRows(box, songs, {
        showAlbum: true,
        onPlay: (_s, i, all) => player.playList(all, i),
      });
      player.markActive();
    },
  });

  sticky.right.append(tools.el);
  sticky.right.append(clearBtn);

  const playAll = playAllButton(() => tools.visible());

  sticky.right.append(playAll.el);
  root.append(box);

  const fabs = mountListFabs(root, () => [...box.querySelectorAll<HTMLElement>(".row[data-songkey]")]);

  // 播放新歌（或从别处继续播放）时记录会写入历史：打开中的本页即时跟进。
  const offHistory = onHistoryChange(() => {
    const next = getHistorySongs();

    items = next;
    tools.repaint();
  });

  tools.repaint();

  return () => { offHistory(); sticky.off(); fabs.off(); };
}
