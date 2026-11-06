import { describe, expect, it } from 'vitest';
import { isVisualizerRenderable } from '../../../src/components/visualizer/visualizerRenderVisibility';

// test/unit/visualizer/visualizerRenderVisibility.test.ts
// Pixi 的 ticker 不会因为 CSS 隐藏而停下，所以帧入口的这道判定必须只在真的看不到时才拦。

describe('isVisualizerRenderable', () => {
    it('renders when the host is laid out and visible', () => {
        expect(isVisualizerRenderable({ offsetWidth: 1280, offsetHeight: 720 }, { hidden: false })).toBe(true);
        expect(isVisualizerRenderable({
            offsetWidth: 1280,
            offsetHeight: 720,
            checkVisibility: () => true,
        }, { hidden: false })).toBe(true);
    });

    it('skips the frame while the document is hidden', () => {
        expect(isVisualizerRenderable({ offsetWidth: 1280, offsetHeight: 720 }, { hidden: true })).toBe(false);
    });

    it('skips the frame when the host has no layout box', () => {
        expect(isVisualizerRenderable({ offsetWidth: 0, offsetHeight: 0 }, { hidden: false })).toBe(false);
        // 只在一个方向塌掉不算不可见（例如收窄到 0 宽的过渡帧）。
        expect(isVisualizerRenderable({ offsetWidth: 0, offsetHeight: 720 }, { hidden: false })).toBe(true);
    });

    it('trusts checkVisibility for the hidden-ancestor case', () => {
        expect(isVisualizerRenderable({
            offsetWidth: 1280,
            offsetHeight: 720,
            checkVisibility: () => false,
        }, { hidden: false })).toBe(false);
    });

    it('falls back to drawing when the host is unknown or checkVisibility throws', () => {
        expect(isVisualizerRenderable(null, { hidden: false })).toBe(true);
        expect(isVisualizerRenderable(undefined, { hidden: false })).toBe(true);
        expect(isVisualizerRenderable({
            offsetWidth: 1280,
            offsetHeight: 720,
            checkVisibility: () => { throw new Error('unsupported option'); },
        }, { hidden: false })).toBe(true);
    });
});
