// Quaver — 新建/重命名歌单浮窗（只收集歌单标题）。
//
// 视觉与交互沿用本地刮削校正弹窗（LocalImportDialog）那一族：.upd-overlay/.upd-dialog
// 玻璃壳 + .lmd-body/.lmd-row 表单行，body 常驻层、Esc/点遮罩/取消 = 放弃（resolve null）、
// Enter 在输入框内等同点主按钮、同屏只留一层、关闭带 .leaving 离场门闩。
//
// 字段边界：QQ 音乐 EditPlaylist 只改名称（其余设置由服务端读回原样回送），
// AddPlaylist 也只接受 dirName，上游没有封面选择 / 歌单标签 / 歌单简介的写接口，
// 所以这里不渲染这三项 —— 加了也无处提交，纯属让用户填一个不会保存的表单。
import "./dialog.css";

let layer: HTMLElement | null = null;

export interface PlaylistNameDialogOptions {
  heading?: string;
  ariaLabel?: string;
  confirmLabel?: string;
  initial?: string;
  maxLength?: number;
  placeholder?: string;
  hint?: string;
}

/** 打开歌单名称浮窗（新建/重命名共用）；确认返回 trim 后的非空名称，取消/关闭返回 null。 */
export function showPlaylistNameDialog(opts: PlaylistNameDialogOptions = {}): Promise<string | null> {
  if (layer) return Promise.resolve(null); // 同屏只留一层

  const heading = opts.heading ?? "新建歌单";
  const ariaLabel = opts.ariaLabel ?? heading;
  const confirmLabel = opts.confirmLabel ?? "创建";
  const maxLength = opts.maxLength ?? 50;

  layer = document.createElement("div");
  layer.className = "upd-overlay";
  layer.innerHTML = `
    <div class="upd-dialog cpd-dialog" role="dialog" aria-modal="true">
      <div class="upd-head">
        <h3 data-k="heading"></h3>
      </div>
      <div class="lmd-body">
        <label class="lmd-row"><span>标题</span>
          <input type="text" data-k="name" spellcheck="false"
                 placeholder="给歌单起个名字" autocomplete="off"/></label>
        <div class="lmd-hint muted" data-k="hint" hidden></div>
      </div>
      <div class="upd-foot">
        <button class="ghost-btn" data-act="cancel" type="button">取消</button>
        <span class="upd-spacer"></span>
        <button class="upd-primary" data-act="save" type="button" disabled></button>
      </div>
    </div>`;

  const dialog = layer.querySelector<HTMLElement>(".upd-dialog")!;
  dialog.setAttribute("aria-label", ariaLabel);
  layer.querySelector<HTMLElement>('[data-k="heading"]')!.textContent = heading;

  const input = layer.querySelector<HTMLInputElement>('input[data-k="name"]')!;
  const saveBtn = layer.querySelector<HTMLButtonElement>('[data-act="save"]')!;
  const cancelBtn = layer.querySelector<HTMLButtonElement>('[data-act="cancel"]')!;
  const hintEl = layer.querySelector<HTMLElement>('[data-k="hint"]')!;

  input.maxLength = maxLength;

  if (opts.placeholder) input.placeholder = opts.placeholder;

  if (opts.initial) input.value = opts.initial;

  if (opts.hint) {
    hintEl.hidden = false;
    hintEl.textContent = opts.hint;
  }

  saveBtn.textContent = confirmLabel;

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
    // 中文输入法组合期间 Enter/Esc 属于候选词操作，不能当成提交或关闭浮窗
    if (e.isComposing || e.keyCode === 229) return;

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

/** 打开新建歌单浮窗；确认返回 trim 后的非空名称，取消/关闭返回 null。 */
export function showCreatePlaylistDialog(): Promise<string | null> {
  return showPlaylistNameDialog();
}

/** 打开重命名歌单浮窗（预填当前标题，限制 20 字与后端校验一致）。 */
export function showRenamePlaylistDialog(currentTitle: string): Promise<string | null> {
  return showPlaylistNameDialog({
    heading: "重命名歌单",
    ariaLabel: "重命名歌单",
    confirmLabel: "保存",
    initial: currentTitle ?? "",
    maxLength: 20,
    placeholder: "输入新的歌单名称",
    hint: "歌单名称最长 20 个字",
  });
}
