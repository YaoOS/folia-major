// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SoraBackground from '../../../src/components/visualizer/backgrounds/sora/SoraBackground';
import soraEntry from '../../../src/components/visualizer/backgrounds/sora/entry';
import { motionValue } from 'framer-motion';
import type { AudioBands, Theme } from '../../../src/types';
import { offlineRenderCapture } from '../../../src/stores/offlineRenderCapture';

// test/unit/visualizer/soraBackground.test.ts

const gpu = vi.hoisted(() => ({
    createProgramInfo: vi.fn(() => ({ program: {} })),
    drawBufferInfo: vi.fn(), setUniforms: vi.fn(), deleteProgram: vi.fn(), deleteBuffer: vi.fn(),
}));
vi.mock('twgl.js', () => ({
    getContext: (canvas: HTMLCanvasElement) => ({
        canvas, COLOR_BUFFER_BIT: 1, BLEND: 2, ONE: 3, ONE_MINUS_SRC_ALPHA: 4, POINTS: 5,
        viewport: vi.fn(), clearColor: vi.fn(), clear: vi.fn(), enable: vi.fn(), blendFunc: vi.fn(), useProgram: vi.fn(),
        deleteProgram: gpu.deleteProgram, deleteBuffer: gpu.deleteBuffer,
    }),
    createProgramInfo: gpu.createProgramInfo,
    createBufferInfoFromArrays: () => ({ attribs: { a_index: { buffer: {} } } }),
    resizeCanvasToDisplaySize: vi.fn(), setBuffersAndAttributes: vi.fn(),
    setUniforms: gpu.setUniforms, drawBufferInfo: gpu.drawBufferInfo,
}));

let root: Root;
let host: HTMLDivElement;
let frames: Map<number, FrameRequestCallback>;
let resize: () => void;
let disconnect: ReturnType<typeof vi.fn>;
// 组件按 performance.now() 走时钟（渲染录制时这里会被换成虚拟时钟），所以测试的假时钟也要喂它。
let clockNow = 0;
const theme = { primaryColor: '#ff0000', accentColor: '#00ff00' } as Theme;
const render = (paused: boolean, nextTheme = theme, strict = false) => act(() => {
    const component = createElement(SoraBackground, { theme: nextTheme, isDaylight: false, paused });
    root.render(strict ? createElement(StrictMode, null, component) : component);
});
// rAF 参数与 performance.now() 分开喂：渲染录制期间组件必须按 performance.now()（虚拟时钟）
// 走，而不是按 rAF 传进来的真实 timestamp。合成一个 tick 会掩盖这个区别。
const tick = (rafNow: number, clock = rafNow) => act(() => {
    clockNow = clock;
    const pending = [...frames.values()]; frames.clear(); for (const callback of pending) callback(rafNow);
});

beforeEach(() => {
    vi.clearAllMocks(); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    clockNow = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clockNow);
    frames = new Map(); let handle = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
        frames.set(++handle, callback); return handle;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
        constructor(callback: () => void) { resize = callback; }
        observe() {} disconnect = disconnect;
    });
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(() => {
    offlineRenderCapture.frameDriving = false;
    offlineRenderCapture.setActive(false);
    act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
});

describe('Sora background scheduling', () => {
    it('honors the shared static mode even while playback continues', () => {
        act(() => root.render(soraEntry.render({
            theme, isDaylight: false, paused: false, staticMode: true,
            audioPower: motionValue(0), audioBands: {} as AudioBands,
        })));
        tick(100); tick(200);
        expect(gpu.drawBufferInfo).toHaveBeenCalledTimes(1); expect(frames.size).toBe(0);
    });

    it('draws once while paused, then redraws only for palette and size changes', () => {
        render(true); tick(100); expect(gpu.drawBufferInfo).toHaveBeenCalledTimes(1); expect(frames.size).toBe(0);
        tick(200); expect(gpu.drawBufferInfo).toHaveBeenCalledTimes(1);
        render(true, { ...theme, accentColor: '#0000ff' }); tick(300);
        expect(gpu.drawBufferInfo).toHaveBeenCalledTimes(2); expect(frames.size).toBe(0);
        act(() => { resize(); resize(); }); expect(frames.size).toBe(1); tick(400);
        expect(gpu.drawBufferInfo).toHaveBeenCalledTimes(3); expect(gpu.createProgramInfo).toHaveBeenCalledTimes(1);
    });

    it('stops on pause and resumes without advancing by the idle time', () => {
        render(false); tick(100); tick(200);
        expect(gpu.setUniforms.mock.calls.at(-1)?.[1].u_time).toBeCloseTo(0.1);
        render(true); tick(300); expect(frames.size).toBe(0);
        render(false); tick(10000);
        expect(gpu.setUniforms.mock.calls.at(-1)?.[1].u_time).toBeCloseTo(0.1);
        tick(10100); expect(gpu.setUniforms.mock.calls.at(-1)?.[1].u_time).toBeCloseTo(0.2);
    });

    it('keeps drifting while the picture is paused for an offline render', () => {
        // 渲染录制时播放是停的，成片里的星空得跟着视频时间走：一帧 1/60 秒，不多不少。
        // 渲染器在暂停播放之前就把旗标立起来（见 usePreciseVideoExport），所以这里同样先立再渲染。
        offlineRenderCapture.setActive(true);
        render(true);
        // rAF 的参数是真实时间（每帧差 500ms），时钟是虚拟的：u_time 只能跟时钟走。
        tick(100, 100); tick(600, 100 + 1000 / 60); tick(1100, 100 + 2000 / 60);
        expect(frames.size).toBe(1);
        expect(gpu.setUniforms.mock.calls.at(-1)?.[1].u_time).toBeCloseTo(2 / 60);
    });

    it('wakes the stopped loop when the offline render starts', () => {
        // 暂停的循环不再排下一帧；导出是靠旗标翻转让它重新开跑的，
        // 窗口尺寸没变时 ResizeObserver 不会帮忙。
        render(true);
        tick(100);
        expect(frames.size).toBe(0);
        act(() => offlineRenderCapture.setActive(true));
        expect(frames.size).toBe(1);
        tick(200);
        expect(gpu.drawBufferInfo).toHaveBeenCalledTimes(2);
    });

    it('does not jump when the clock switches back from virtual to real', () => {
        // 收尾时虚拟时钟停在上千秒的虚拟值上，真实时钟继续往前走；
        // 直接相减会让星点相位瞬移一大截。切回真实时钟后单帧步长要被夹住。
        offlineRenderCapture.setActive(true);
        render(true);
        tick(100, 100); tick(200, 100 + 1000 / 60);
        const before = gpu.setUniforms.mock.calls.at(-1)?.[1].u_time as number;
        offlineRenderCapture.setActive(false);
        // 同一帧里旗标翻转：下一帧回到真实时钟（这里是 5000ms，比虚拟值大得多）。
        tick(5000, 5000);
        const after = gpu.setUniforms.mock.calls.at(-1)?.[1].u_time as number;
        expect(after - before).toBeLessThanOrEqual(0.1 + 1e-9);
    });

    it('releases observers, frames and GPU resources under StrictMode', () => {
        render(false, theme, true); expect(frames.size).toBe(1); tick(100);
        act(() => root.unmount()); expect(frames.size).toBe(0);
        expect(disconnect).toHaveBeenCalledTimes(2);
        expect(gpu.deleteProgram).toHaveBeenCalledTimes(2); expect(gpu.deleteBuffer).toHaveBeenCalledTimes(2);
        root = createRoot(host);
    });
});
