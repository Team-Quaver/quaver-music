// Quaver — 新建歌单浮窗（只收集歌单标题）。
//
// 视觉与交互沿用本地刮削校正弹窗（LocalImportDialog）那一族：.upd-overlay/.upd-dialog
// 玻璃壳 + .lmd-body/.lmd-row 表单行，body 常驻层、Esc/点遮罩/取消 = 放弃（resolve null）、
// Enter 在输入框内等同点「创建」、同屏只留一层、关闭带 .leaving 离场门闩。
//
// 字段边界：QQ 音乐 AddPlaylist CGI（music.musicasset.PlaylistBaseWrite）只接受 dirName，
// 上游 QQMusicApi 与 Typhoeus-Go 均无封面选择 / 歌单标签 / 歌单简介的写接口，所以这里
// 不渲染这三项 —— 加了也无处提交，纯属让用户填一个不会保存的表单。
import "./dialog.css";

let layer: HTMLElement | null = null;

/** 打开新建歌单浮窗；确认返回 trim 后的非空名称，取消/关闭返回 null。 */
export function showCreatePlaylistDialog(): Promise<string | null> {
  if (layer) return Promise.resolve(null); // 同屏只留一层

  layer = document.createElement("div");
  layer.className = "upd-overlay";
  layer.innerHTML = `
    <div class="upd-dialog cpd-dialog" role="dialog" aria-modal="true" aria-label="新建歌单">
      <div class="upd-head">
        <h3>新建歌单</h3>
      </div>
      <div class="lmd-body">
        <label class="lmd-row"><span>标题</span>
          <input type="text" data-k="name" spellcheck="false" maxlength="50"
                 placeholder="给歌单起个名字" autocomplete="off"/></label>
      </div>
      <div class="upd-foot">
        <button class="ghost-btn" data-act="cancel" type="button">取消</button>
        <span class="upd-spacer"></span>
        <button class="upd-primary" data-act="save" type="button" disabled>创建</button>
      </div>
    </div>`;

  const input = layer.querySelector<HTMLInputElement>('input[data-k="name"]')!;
  const saveBtn = layer.querySelector<HTMLButtonElement>('[data-act="save"]')!;
  const cancelBtn = layer.querySelector<HTMLButtonElement>('[data-act="cancel"]')!;

  // 空名不允许提交：实时点亮/禁用主按钮（Enter 路径也据此拦截）。
  const syncSave = () => { saveBtn.disabled = input.value.trim().length === 0; };

  let closing = false;
  let resolveFn: (v: string | null) => void = () => {};
  const promise = new Promise<string | null>((res) => (resolveFn = res));

  const close = (result: string | null) => {
    if (closing) return;
    closing = true;
    window.removeEventListener("keydown", onKey);
    const el = layer;
    layer = null;
    resolveFn(result);

    if (!el) return;
    const fin = () => el.remove();
    el.addEventListener("animationend", fin, { once: true });
    window.setTimeout(fin, 240);
    el.classList.add("leaving");
  };

  const submit = () => {
    const name = input.value.trim();

    if (name) close(name);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") { close(null); return; }

    if (e.key === "Enter" && e.target instanceof HTMLElement && e.target.tagName === "INPUT") {
      e.preventDefault();

      if (!saveBtn.disabled) {
        submit();
      }
    }
  };

  input.addEventListener("input", syncSave);
  window.addEventListener("keydown", onKey);
  layer.addEventListener("mousedown", (e) => { if (e.target === layer) close(null); });
  cancelBtn.onclick = () => close(null);
  saveBtn.onclick = submit;

  document.body.append(layer);
  input.focus();
  syncSave();

  return promise;
}
