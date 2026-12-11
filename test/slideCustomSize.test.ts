// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  MAX_SLIDE_CANVAS,
  MIN_SLIDE_CANVAS,
  emptyDeck,
  parseDeck,
  sameCanvas,
  slideCanvas,
  type Deck,
  type Slide,
} from '../src/shared/deck.js';
import { addAudioClip } from '../src/shared/audio.js';
import { rewriteAssetSrcs } from '../src/shared/clipboard.js';
import { diffDecks } from '../src/shared/deckDiff.js';
import { applyOpsLenient } from '../src/shared/collabApply.js';
import { applyAgentOperations, authoredScene } from '../src/shared/agent.js';
import { applyNativeEdits } from '../src/shared/nativeEdits.js';
import { carrySlideState, pageBases, slidesFromMeasured, slidesToHtml } from '../src/shared/htmlSlides.js';
import { measureSlides } from '../src/shared/htmlMeasure.js';
import { EditorStore } from '../src/renderer/editor/store.js';
import { Inspector, fitSlideToContent } from '../src/renderer/editor/inspector.js';
import { SlideRail } from '../src/renderer/editor/slideRail.js';
import { showSearchDialog } from '../src/renderer/editor/searchDialog.js';
import { insertShape, insertText } from '../src/renderer/editor/elementCreation.js';
import { insertCode } from '../src/renderer/editor/codeInspector.js';
import { applyStageScale } from '../src/renderer/player/render.js';
import { renderAudioBody } from '../src/renderer/player/audioRender.js';
import { buildPrintPages, printPageRule } from '../src/renderer/print/pages.js';

function twoSlideDeck(): Deck {
  const deck = emptyDeck('Figures');
  deck.slides.push({
    id: 'slide-2',
    name: 'Figure 1',
    canvas: { w: 1200, h: 800 },
    background: { color: null, image: null },
    notes: '',
    elements: [],
    timeline: [],
  });
  return parseDeck(deck);
}

describe('per-slide custom canvas size', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('parses optional slide canvas and resolves effective size via slideCanvas', () => {
    const deck = twoSlideDeck();
    expect(deck.slides[0].canvas).toBeUndefined();
    expect(deck.slides[1].canvas).toEqual({ w: 1200, h: 800 });
    expect(slideCanvas(deck, deck.slides[0])).toEqual({ w: 1920, h: 1080 });
    expect(slideCanvas(deck, deck.slides[1])).toEqual({ w: 1200, h: 800 });
    expect(sameCanvas(slideCanvas(deck, deck.slides[0]), deck.canvas)).toBe(true);
    expect(sameCanvas(slideCanvas(deck, deck.slides[1]), deck.canvas)).toBe(false);

    expect(() => parseDeck({
      ...deck,
      slides: [{ ...deck.slides[0], canvas: { w: 0, h: 500 } }],
    })).toThrow();
  });

  it('diffs, applies, and clears slide.canvas across collab and agent operations', () => {
    const base = emptyDeck();
    const resized = structuredClone(base);
    resized.slides[0].canvas = { w: 1080, h: 1080 };

    const setOps = diffDecks(base, resized);
    expect(setOps).toHaveLength(1);
    expect(setOps[0].op).toBe('setSlideProperties');
    expect(applyOpsLenient(base, setOps).deck.slides[0].canvas).toEqual({ w: 1080, h: 1080 });
    expect(applyAgentOperations(base, setOps).slides[0].canvas).toEqual({ w: 1080, h: 1080 });

    // Concurrent notes edit survives a slide canvas resize.
    const withNotes = structuredClone(base);
    withNotes.slides[0].notes = 'Keep me';
    const merged = applyOpsLenient(withNotes, setOps).deck;
    expect(merged.slides[0].notes).toBe('Keep me');
    expect(merged.slides[0].canvas).toEqual({ w: 1080, h: 1080 });

    // Clearing slide.canvas sends `clear: ['canvas']` and restores inheritance.
    const resetOps = diffDecks(resized, base);
    expect(applyOpsLenient(resized, resetOps).deck.slides[0].canvas).toBeUndefined();
    expect(applyAgentOperations(resized, resetOps).slides[0].canvas).toBeUndefined();

    // Agent scene reports each slide's effective canvas.
    const mixed = twoSlideDeck();
    expect(authoredScene(mixed, mixed.slides[0], 0).canvas).toEqual({ w: 1920, h: 1080 });
    expect(authoredScene(mixed, mixed.slides[1], 1).canvas).toEqual({ w: 1200, h: 800 });
  });

  it('supports native edits for slide canvas, single-axis overrides, and null/unset reset', () => {
    const deck = emptyDeck();

    const widthOnly = applyNativeEdits(deck, [{
      target: 'slide',
      slideId: 'slide-1',
      set: { 'canvas.w': 1400 },
    }]);
    expect(widthOnly.deck.slides[0].canvas).toEqual({ w: 1400, h: 1080 });

    const both = applyNativeEdits(widthOnly.deck, [{
      target: 'slide',
      slideId: 'slide-1',
      set: { canvas: { w: 900, h: 1200 } },
    }]);
    expect(both.deck.slides[0].canvas).toEqual({ w: 900, h: 1200 });

    const resetViaNull = applyNativeEdits(both.deck, [{
      target: 'slide',
      slideId: 'slide-1',
      set: { canvas: null },
    }]);
    expect(resetViaNull.deck.slides[0].canvas).toBeUndefined();

    const resetViaUnset = applyNativeEdits(both.deck, [{
      target: 'slide',
      slideId: 'slide-1',
      unset: ['canvas'],
    }]);
    expect(resetViaUnset.deck.slides[0].canvas).toBeUndefined();
  });

  it('round-trips custom slide dimensions through HTML export and measurement', () => {
    const deck = twoSlideDeck();
    const html = slidesToHtml(deck.slides, deck.canvas);
    expect(html).toContain('data-canvas="1920x1080"');
    expect(html).toContain('data-canvas="1200x800"');
    expect(html).toContain('section.slide[data-canvas="1200x800"] { width: 1200px; height: 800px; }');

    const dom = new JSDOM(html);
    const measured = measureSlides(dom.window.document);
    expect(measured).toHaveLength(2);
    expect(measured[0].canvas).toEqual({ w: 1920, h: 1080 });
    expect(measured[1].canvas).toEqual({ w: 1200, h: 800 });

    const compiled = slidesFromMeasured(deck, measured);
    expect(compiled[0].canvas).toBeUndefined();
    expect(compiled[1].canvas).toEqual({ w: 1200, h: 800 });
  });

  it('edits, swaps, fits to content, and resets per-slide size in the Inspector', () => {
    const deck = emptyDeck();
    const store = new EditorStore(deck, '/tmp/custom-size');
    const host = document.createElement('div');
    document.body.appendChild(host);
    new Inspector(host, store);

    const preset = () => host.querySelector<HTMLSelectElement>('select[data-slide-size-preset="true"]')!;
    const widthInput = () => host.querySelector<HTMLInputElement>('input[data-slide-canvas-axis="w"]')!;
    const heightInput = () => host.querySelector<HTMLInputElement>('input[data-slide-canvas-axis="h"]')!;
    const buttonByText = (label: string) =>
      [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label);

    expect(preset().value).toBe('__default__');
    expect(widthInput().value).toBe('1920');
    expect(heightInput().value).toBe('1080');
    expect(buttonByText('Reset')).toBeUndefined();

    // Pick a preset.
    preset().value = '1200x800';
    preset().dispatchEvent(new Event('change', { bubbles: true }));
    expect(store.slide!.canvas).toEqual({ w: 1200, h: 800 });
    expect(widthInput().value).toBe('1200');
    expect(heightInput().value).toBe('800');
    expect(buttonByText('Reset')).toBeDefined();

    // Type custom width/height with clamping.
    widthInput().value = '10';
    widthInput().dispatchEvent(new Event('change', { bubbles: true }));
    expect(store.slide!.canvas).toEqual({ w: MIN_SLIDE_CANVAS, h: 800 });

    heightInput().value = '99999';
    heightInput().dispatchEvent(new Event('change', { bubbles: true }));
    expect(store.slide!.canvas).toEqual({ w: MIN_SLIDE_CANVAS, h: MAX_SLIDE_CANVAS });

    // Swap W/H.
    buttonByText('Swap W/H')!.click();
    expect(store.slide!.canvas).toEqual({ w: MAX_SLIDE_CANVAS, h: MIN_SLIDE_CANVAS });

    // Reset back to deck default.
    buttonByText('Reset')!.click();
    expect(store.slide!.canvas).toBeUndefined();
    expect(preset().value).toBe('__default__');
  });

  it('fits slide canvas tightly around elements including curved arrows and shifts coordinates', () => {
    const slide: Slide = {
      id: 'fig-1',
      name: 'Diagram',
      background: { color: null, image: null },
      notes: '',
      elements: [
        {
          id: 'box-1',
          type: 'shape',
          x: 300,
          y: 200,
          w: 400,
          h: 250,
          rot: 0,
          z: 1,
          opacity: 1,
          class: [],
          style: {},
          shape: 'rect',
          fill: '#3366ff',
          stroke: null,
          strokeWidth: 2,
          radius: 8,
          path: null,
          pathSize: null,
          arrowStart: false,
          arrowEnd: false,
        },
        {
          id: 'arrow-1',
          type: 'shape',
          x: 700,
          y: 300,
          w: 200,
          h: 4,
          rot: 0,
          z: 2,
          opacity: 1,
          class: [],
          style: {},
          shape: 'arrow',
          fill: null,
          stroke: '#111111',
          strokeWidth: 4,
          radius: 0,
          path: null,
          pathSize: null,
          arrowStart: false,
          arrowEnd: true,
          control: { x: 800, y: 120 },
        },
      ],
      timeline: [],
    };

    expect(fitSlideToContent(slide, { w: 1920, h: 1080 }, 32)).toBe(true);
    expect(slide.canvas).toBeDefined();
    // Min x was 300, max x was 900 -> width 600 + 64 = 664.
    expect(slide.canvas!.w).toBe(664);
    // Box was shifted by (32 - 300) = -268 in x.
    expect(slide.elements[0].x).toBe(32);
    // Curved arrow control point was shifted by the exact same delta.
    const arrow = slide.elements[1];
    expect(arrow.type === 'shape' && arrow.control).toBeTruthy();
    if (arrow.type === 'shape' && arrow.control) {
      expect(arrow.control.x).toBe(800 + (32 - 300));
    }
  });

  it('applies per-slide aspect ratios in SlideRail, Player stage scaling, and element creation', () => {
    HTMLElement.prototype.scrollIntoView = () => {};
    const deck = twoSlideDeck();
    const store = new EditorStore(deck, '/tmp/rail-custom');

    const railHost = document.createElement('div');
    document.body.appendChild(railHost);
    new SlideRail(railHost, store);
    const thumbs = [...railHost.querySelectorAll<HTMLElement>('.rail-thumb')];
    expect(thumbs).toHaveLength(2);
    expect(thumbs[0].dataset.canvasWidth).toBe('1920');
    expect(thumbs[0].style.getPropertyValue('--rail-thumb-aspect')).toBe('1920 / 1080');
    expect(thumbs[1].dataset.canvasWidth).toBe('1200');
    expect(thumbs[1].style.getPropertyValue('--rail-thumb-aspect')).toBe('1200 / 800');

    // Player stage scales per slide.
    const stage = document.createElement('div');
    applyStageScale(stage, deck, { w: 600, h: 400 }, deck.slides[1]);
    expect(stage.style.width).toBe('1200px');
    expect(stage.style.height).toBe('800px');
    expect(stage.style.transform).toBe('scale(0.5)');

    // New elements created on slide 2 position inside 1200x800, not 1920x1080.
    store.selectSlide(1);
    const text = insertText(store);
    expect(text.x).toBe(Math.round(1200 * 0.1));
    expect(text.y).toBe(Math.round(800 * 0.4));
    const rect = insertShape(store, 'rect');
    expect(rect.x).toBe(Math.round(1200 * 0.4));
    expect(rect.y).toBe(Math.round(800 * 0.4));
    const code = insertCode(store);
    expect(code.w).toBe(Math.round(1200 * 0.6));
  });

  it('emits named @page rules and per-slide page dimensions for PDF printing', () => {
    const deck = twoSlideDeck();

    // Mixed-size deck gets base @page plus named @page for custom size.
    const mixedCss = printPageRule(deck);
    expect(mixedCss).toContain('@page { size: 1920px 1080px; margin: 0; }');
    expect(mixedCss).toContain('@page deckwerk-size-1200x800 { size: 1200px 800px; margin: 0; }');

    // Single-slide filtered custom slide gets direct @page rule.
    const singleCss = printPageRule(deck, { slideFilter: 'slide-2' });
    expect(singleCss).toBe('@page { size: 1200px 800px; margin: 0; }');

    // Rendered print pages carry exact per-slide dimensions and named page assignment.
    const container = document.createElement('div');
    const pages = buildPrintPages(container, {
      deck,
      mode: 'final',
      resolveSrc: (src) => src,
    });
    expect(pages).toHaveLength(2);
    expect(pages[0].page.style.width).toBe('1920px');
    expect(pages[0].page.style.height).toBe('1080px');
    expect(pages[0].page.style.getPropertyValue('page')).toBe('');
    expect(pages[1].page.style.width).toBe('1200px');
    expect(pages[1].page.style.height).toBe('800px');
    expect(pages[1].page.style.getPropertyValue('page')).toBe('deckwerk-size-1200x800');
  });

  it('centers and fits addAudioClip inside small custom slides and sizes search thumbnails per slide', () => {
    const deck = parseDeck({
      ...emptyDeck('Small'),
      slides: [
        { id: 's1', name: 'Default', elements: [{ id: 't1', type: 'text', x: 10, y: 10, w: 200, h: 40, html: '<p>needle</p>' }] },
        { id: 's2', name: 'Tiny', canvas: { w: 320, h: 240 }, elements: [{ id: 't2', type: 'text', x: 10, y: 10, w: 200, h: 40, html: '<p>needle</p>' }] },
      ],
    });
    const el = addAudioClip(deck, deck.slides[1], {
      id: 'aud-small',
      src: 'assets/beep.wav',
      waveform: { max: [32, 60], min: [32, 60], rms: [20, 40] },
    });
    expect(el.w).toBeLessThanOrEqual(320);
    expect(el.h).toBeLessThanOrEqual(240);
    expect(el.x).toBeGreaterThanOrEqual(0);
    expect(el.y).toBeGreaterThanOrEqual(0);
    expect(el.x + el.w).toBeLessThanOrEqual(320);
    expect(el.y + el.h).toBeLessThanOrEqual(240);

    (window as unknown as { api: unknown }).api = { assetUrl: (s: string) => s };
    const store = new EditorStore(deck, '/tmp/search-custom');
    showSearchDialog(store);
    const searchInput = document.querySelector<HTMLInputElement>('#deckwerk-search input')!;
    searchInput.value = 'needle';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    // Search debounces 120ms; wait briefly or trigger via Enter? Let's use fake timers or check with vi.waitFor.
    return vi.waitFor(() => {
      const thumbs = [...document.querySelectorAll<HTMLElement>('.light-table-thumb')];
      expect(thumbs).toHaveLength(2);
      expect(thumbs[0].style.width).toBe('176px');
      expect(thumbs[0].style.height).toBe(`${Math.round(1080 * (176 / 1920))}px`);
      expect(thumbs[1].style.width).toBe('176px');
      expect(thumbs[1].style.height).toBe(`${Math.round(240 * (176 / 320))}px`);
      document.getElementById('deckwerk-search')?.remove();
    });
  });

  it('hides video speed controls for YouTube embeds while showing them for direct linked videos', () => {
    const deck = parseDeck({
      ...emptyDeck('Video'),
      slides: [{
        id: 's1',
        name: 'Media',
        elements: [
          { id: 'yt', type: 'video', x: 0, y: 0, w: 640, h: 360, src: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
          { id: 'mp4', type: 'video', x: 0, y: 400, w: 640, h: 360, src: 'https://cdn.example.com/demo.mp4' },
        ],
      }],
    });
    const store = new EditorStore(deck, '/tmp/video-speed');
    const host = document.createElement('div');
    document.body.appendChild(host);
    new Inspector(host, store);

    store.select(['yt']);
    expect(host.querySelector('.video-playback-options .video-speed-field input')).toBeNull();

    store.select(['mp4']);
    expect(host.querySelector('.video-playback-options .video-speed-field input')).not.toBeNull();
  });

  it('preserves linked media on cross-deck paste, blocks external audio in HTML compile, and suppresses print audio fetches', () => {
    const srcSlide = parseDeck({
      ...emptyDeck('Clip'),
      slides: [{
        id: 's1',
        name: 'One',
        elements: [
          { id: 'img', type: 'image', x: 0, y: 0, w: 100, h: 100, src: 'https://example.com/fig.png' },
          { id: 'aud', type: 'audio', x: 0, y: 120, w: 72, h: 72, src: 'assets/missing.wav' },
          { id: 'txt', type: 'text', x: 0, y: 200, w: 100, h: 50, html: '<p>Hi</p>' },
        ],
        timeline: [
          { id: 'b1', trigger: { on: 'click', ref: null, delay: 0 }, action: { type: 'play', target: 'aud', value: null } },
          { id: 'b2', trigger: { on: 'afterPrev', ref: 'aud', delay: 0 }, action: { type: 'appear', target: 'txt', value: null } },
        ],
      }],
    }).slides[0];

    const payload = { kind: 'slides' as const, slides: [srcSlide] };
    const dropped = rewriteAssetSrcs(payload, new Map(), { dropUnmapped: true });
    expect(dropped).toBe(1);
    expect(payload.slides[0].elements.map((e) => e.id)).toEqual(['img', 'txt']);
    expect(payload.slides[0].timeline).toEqual([]);

    // External audio is always dropped in HTML compilation, even if the URL was linked on an image.
    const deckWithLinked = parseDeck({
      ...emptyDeck('ExtAudio'),
      slides: [{
        id: 's1', name: 'One',
        elements: [{ id: 'e0', type: 'image', x: 0, y: 0, w: 100, h: 100, src: 'https://example.com/media' }],
      }],
    });
    const compiled = slidesFromMeasured(deckWithLinked, [{
      id: 's1', name: 'One', notes: '', background: { color: null, image: null }, morphFromPrevious: false,
      nodes: [{
        tag: 'div', elementId: 'e0', classes: [], dataset: { element: 'audio', src: 'https://example.com/media' },
        rect: { x: 0, y: 0, w: 72, h: 72 }, rotation: 0, opacity: 1, style: {}, html: '', attrs: {},
      }],
    } as any]);
    expect(compiled[0].elements).toEqual([]);

    // Print audio rendering uses preload="none" and never fetches fallback audio.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('fetch must not run during print');
    });
    try {
      const audioEl = parseDeck({
        ...emptyDeck('PrintAud'),
        slides: [{ id: 's1', name: 'One', elements: [{ id: 'a1', type: 'audio', x: 0, y: 0, w: 300, h: 80, src: 'assets/clip.wav', display: 'waveform' }] }],
      }).slides[0].elements[0];
      if (audioEl.type !== 'audio') throw new Error('expected audio');
      const box = renderAudioBody(audioEl, { resolveSrc: (s) => s, live: true, printing: true });
      const tag = box.querySelector('audio')!;
      expect(tag.preload).toBe('none');
      expect(box.dataset.audioLive).toBe('true');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('uses data-canvas as single source of truth in HTML and preserves concurrent HTML rename + editor canvas resize', () => {
    const deck = twoSlideDeck();
    const html = slidesToHtml(deck.slides, deck.canvas);
    // Editing ONLY data-canvas on slide 2's <section> (leaving <style> untouched) changes its measured size.
    const editedHtml = html.replace(/(<section\b[^>]*?)data-canvas="1200x800"/, '$1data-canvas="1600x900"');
    const measuredEdited = measureSlides(new JSDOM(editedHtml).window.document);
    expect(measuredEdited[1].canvas).toEqual({ w: 1600, h: 900 });
    expect(slidesFromMeasured(deck, measuredEdited)[1].canvas).toEqual({ w: 1600, h: 900 });

    // Concurrent HTML rename + live editor canvas resize both survive merge via carrySlideState.
    const renamedHtml = html.replace('data-name="Figure 1"', 'data-name="Renamed Figure"');
    const liveDeck = parseDeck({
      ...deck,
      slides: [deck.slides[0], { ...deck.slides[1], canvas: { w: 1000, h: 700 } }],
    });
    const measuredRenamed = measureSlides(new JSDOM(renamedHtml).window.document);
    const compiledRenamed = slidesFromMeasured(liveDeck, measuredRenamed);
    const bases = pageBases(measuredRenamed);
    const merged = carrySlideState(liveDeck.slides[1], compiledRenamed[1], bases.get('slide-2'));
    expect(merged.name).toBe('Renamed Figure');
    expect(merged.canvas).toEqual({ w: 1000, h: 700 });
  });
});
