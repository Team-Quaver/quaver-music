// 共享 marquee：容器宽 < 文本宽才启用滚动；--mx 行程在溢出量外再补偿两端渐隐遮罩 ±10px，
// 保证每一字符都能完整滚进清晰区（右对齐文本溢出在左，故正向平移）。
// 文本没变不动 class/变量（notify 每帧跑，防止动画被重启）；ResizeObserver 覆盖窗口缩放重测。
export function marquee(box: HTMLElement) {
  const inner = box.querySelector<HTMLElement>(".mt")!;

  let sig: string | null = null;

  function measure() {
    const over = inner.scrollWidth - box.clientWidth;
    box.classList.toggle("over", over > 1);

    if (over > 1) {
      // 溢出在右：终点 = -(over+10)，让尾字完整滚进右缘清晰区（起点的 +10 见 CSS）
      box.style.setProperty("--mx", `${-(over + 10)}px`);
      box.style.setProperty("--md", `${Math.max(5, Math.round((over + 20) / 32))}s`);
    }
  }

  new ResizeObserver(measure).observe(box);

  return (text: string) => {
    if (text === sig) return;
    sig = text;
    inner.textContent = text;
    box.classList.remove("over");
    measure();
  };
}
