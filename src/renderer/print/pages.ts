import { sameCanvas, slideCanvas, type Canvas, type Deck, type Slide } from '@shared/deck.js';
import type { PdfBuildMode } from '@shared/ipc.js';
import { resolveState, stepCount, type SlideState } from '@shared/timeline.js';
import { pdfSteps } from '@shared/pdfExport.js';
import { renderSlide } from '../player/render.js';
import { applyStaticSlideState } from '../player/staticState.js';
import { linkedVideoWatchUrl } from '@shared/linkedMedia.js';
import { holdVideoSource, showWebPagesAtStep } from './readiness.js';
import { prepareCodeBlocks } from '../player/codeRender.js';

/**
 * Building the printable pages for a deck, shared by the two ways a PDF is
 * produced: Electron's hidden `printToPDF` window, and the browser collab
 * client's print tab. Both must lay out identically — a deck that exports one
 * way should be byte-for-byte the same document as the other.
 */

export interface PrintPage {
  page: HTMLElement;
  slide: Slide;
  state: SlideState;
}

export interface PrintPagesOptions {
  deck: Deck;
  mode: PdfBuildMode;
  includeHidden?: boolean;
  /** Restrict the document to a single slide id. */
  slideFilter?: string | null;
  resolveSrc: (src: string) => string;
}

export interface PrintPageRuleOptions {
  includeHidden?: boolean;
  slideFilter?: string | null;
}

function pageSizeName(canvas: Canvas): string {
  const token = (n: number) => String(n).replace(/[^0-9A-Za-z-]/g, 'p');
  return `deckwerk-size-${token(canvas.w)}x${token(canvas.h)}`;
}

function printableSlides(deck: Deck, options: PrintPageRuleOptions = {}): Slide[] {
  const { includeHidden = false, slideFilter = null } = options;
  return deck.slides.filter((slide) => {
    if (slide.skipped && !includeHidden) return false;
    if (slideFilter && slide.id !== slideFilter) return false;
    return true;
  });
}

/**
 * The `@page` rules for a deck, as a CSS string.
 *
 * Print at each slide's native CSS-pixel canvas. Scaling a 1920×1080 stage into
 * an inch-sized page made Chromium apply the display scale twice on Retina
 * systems, leaving the slide in only the top half of the PDF page. CSS-pixel
 * page dimensions keep the print and Player coordinate systems identical while
 * Chromium still retains vector text and shapes.
 *
 * Slides with custom dimensions get named `@page` rules so a single PDF can
 * carry mixed page sizes (e.g. a compact figure slide alongside 16:9 slides).
 */
export function printPageRule(deck: Deck, options: PrintPageRuleOptions = {}): string {
  const slides = printableSlides(deck, options);
  const firstCanvas = slides.length > 0 ? slideCanvas(deck, slides[0]) : deck.canvas;
  const allSame = slides.every((slide) => sameCanvas(slideCanvas(deck, slide), firstCanvas));
  if (allSame) {
    return `@page { size: ${firstCanvas.w}px ${firstCanvas.h}px; margin: 0; }`;
  }
  const rules = [`@page { size: ${deck.canvas.w}px ${deck.canvas.h}px; margin: 0; }`];
  const seen = new Set<string>();
  for (const slide of slides) {
    const sc = slideCanvas(deck, slide);
    if (sameCanvas(sc, deck.canvas)) continue;
    const name = pageSizeName(sc);
    if (seen.has(name)) continue;
    seen.add(name);
    rules.push(`@page ${name} { size: ${sc.w}px ${sc.h}px; margin: 0; }`);
  }
  return rules.join('\n');
}

/** Render one `.pdf-page` per printable player state into `container`. */
export function buildPrintPages(
  container: HTMLElement,
  options: PrintPagesOptions,
): PrintPage[] {
  const { deck, mode, includeHidden = false, slideFilter = null, resolveSrc } = options;
  prepareCodeBlocks(deck);
  const slides = printableSlides(deck, { includeHidden, slideFilter });
  const firstCanvas = slides.length > 0 ? slideCanvas(deck, slides[0]) : deck.canvas;
  const mixedSizes = slides.some((slide) => !sameCanvas(slideCanvas(deck, slide), firstCanvas));
  const pages: PrintPage[] = [];
  for (const slide of slides) {
    const sc = slideCanvas(deck, slide);
    for (const step of pdfSteps(slide, mode)) {
      const page = document.createElement('section');
      page.className = 'pdf-page';
      page.style.width = `${sc.w}px`;
      page.style.height = `${sc.h}px`;
      if (mixedSizes && !sameCanvas(sc, deck.canvas)) {
        page.style.setProperty('page', pageSizeName(sc));
      }
      const stage = document.createElement('div');
      stage.className = 'pdf-stage';
      stage.style.width = `${sc.w}px`;
      stage.style.height = `${sc.h}px`;
      // Full preload, deliberately, for a video readiness ends up playing
      // here: it pins the frame under a timeout, and 'metadata' would leave
      // that seek racing the network — nondeterministic frames in the
      // PDF-vs-player pixel test. The source itself is held back below.
      stage.appendChild(renderSlide(slide, { resolveSrc, printing: true }));
      const state = resolveState(slide, step);
      applyStaticSlideState(stage, slide, state);
      linkPrintedVideos(stage, slide);
      for (const video of stage.querySelectorAll('video')) holdVideoSource(video);
      page.appendChild(stage);
      container.appendChild(page);
      showWebPagesAtStep(page, step, stepCount(slide));
      pages.push({ page, slide, state });
    }
  }
  return pages;
}

/**
 * A video cannot play on a PDF page, so a linked one (a YouTube, Vimeo or
 * other web address) becomes a click-through: a link the size of the element,
 * laid over its still, opens the video at its in-point. Both PDF paths keep
 * `<a href>` as a link annotation (Chromium's printToPDF and Save as PDF).
 * Videos stored in the deck have no address outside it and stay plain stills.
 */
function linkPrintedVideos(stage: HTMLElement, slide: Slide): void {
  const nodes = new Map<string, HTMLElement>();
  for (const node of stage.querySelectorAll<HTMLElement>('[data-element-id]')) {
    if (node.dataset.elementId) nodes.set(node.dataset.elementId, node);
  }
  for (const el of slide.elements) {
    if (el.type !== 'video') continue;
    const href = linkedVideoWatchUrl(el.src, el.start);
    if (!href) continue;
    const node = nodes.get(el.id);
    if (!node) continue;
    const link = document.createElement('a');
    link.className = 'pdf-video-link';
    link.href = href;
    link.title = 'Play video';
    link.setAttribute('aria-label', 'Play video');
    Object.assign(link.style, { position: 'absolute', inset: '0', display: 'block', zIndex: '1' });
    node.appendChild(link);
  }
}
