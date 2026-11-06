// src/components/visualizer/visualizerRenderVisibility.ts
// 可视化器运行时的「这一帧要不要画」判定。
//
// Pixi 的 ticker 只挂在 requestAnimationFrame 上，浏览器不会因为它被 CSS 隐藏就停下：被切走的
// 播放页、收起的面板、visibility:hidden 的容器里的可视化器仍然满帧跑 WebGL（实测隐藏状态下
// 每 8 秒仍占约 54% 渲染 + 49% GPU）。这里在帧入口拦一道，不可见时整帧跳过——连同受尺寸驱动的
// 场景重建一起跳过，重新可见时第一帧自然补上。

type VisibilityDocument = { hidden?: boolean };

type VisibilityHost = {
    offsetWidth?: number;
    offsetHeight?: number;
    checkVisibility?: (options?: { checkOpacity?: boolean; checkVisibilityCSS?: boolean }) => boolean;
};

const currentDocument = (): VisibilityDocument | null => (
    typeof document === 'undefined' ? null : document
);

export const isVisualizerRenderable = (
    host: VisibilityHost | null | undefined,
    doc: VisibilityDocument | null = currentDocument(),
): boolean => {
    // 后台标签/最小化时 rAF 本来就被节流，这里再省掉那一帧的解码与绘制。
    if (doc?.hidden) return false;
    // 拿不到宿主元素时不替调用方做决定。
    if (!host) return true;
    // 尺寸归零：布局里已经不占位（display:none、面板收起），画出来也没有人看。
    if ((host.offsetWidth ?? 1) === 0 && (host.offsetHeight ?? 1) === 0) return false;
    if (typeof host.checkVisibility === 'function') {
        try {
            return host.checkVisibility({ checkVisibilityCSS: true });
        } catch {
            // 老版本实现参数不认时按可见处理，宁可多画一帧。
            return true;
        }
    }
    return true;
};
