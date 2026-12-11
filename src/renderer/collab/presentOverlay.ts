/**
 * Presenting from the editor tab, without an intermediate window.
 *
 * Browsers only grant fullscreen from a live user gesture, and a gesture does
 * not carry into a freshly opened popup — which is why Present used to land in
 * a plain window that needed a second click. Instead we mount the very same
 * present view in an iframe over the editor and fullscreen that element inside
 * the click handler, so the first click goes straight to fullscreen.
 *
 * With Speaker View the overlay takes the *speaker* role and a second window
 * carries the audience. That is the way round a browser can actually deliver:
 * the editor is already on the presenter's own screen, and the one window the
 * gesture is allowed to open is the one that has to travel to the projector.
 *
 * When the browser can see the projector (Chrome's Window Management API),
 * it opens the companion surface as a pop-up FIRST — never from a fullscreen
 * window, which fails on macOS Chrome (a pop-up opened from fullscreen becomes
 * a tab of that window) and on tiling Wayland compositors (Hyprland drops the
 * fullscreen). When the editor is on the laptop or a desk monitor, the
 * audience pop-up fills the projector and this tab shows Speaker View; when
 * the editor was left on the projector itself, the Speaker View pop-up fills
 * the laptop first and this tab presents the audience.
 */

import type { Deck } from '@shared/deck.js';
import { mediaVariantsSnapshot } from './mediaVariants.js';
import {
  audienceWindowFeatures,
  decideAfterScreenDetails,
  fillScreenFeatures,
  mayUseSecondScreen,
  planForPermission,
  sameScreen,
  type ScreenArea,
  type ScreenDetailsLike,
  type WindowManagementPermission,
} from './presentScreens.js';

/** What the editor tab already knows, so the presentation need not re-fetch it. */
export interface PresentSeed {
  deck: Deck;
  themeCss: string;
  /** The editor tab's own peer id: its person is presenting, so is never offered the remote. */
  hostClientId?: string;
}

export interface PresentOptions {
  /** Inclusive last slide index when presenting a multi-slide rail selection. */
  endSlideIndex?: number;
  /**
   * Speaker View on one screen: the audience in its own window, this tab the
   * Speaker View. With a second screen Speaker View comes regardless.
   */
  speakerView?: boolean;
  /** Somewhere to report a blocked pop-up or a screen question; presenting continues regardless. */
  onStatus?: (message: string) => void;
  /** The show ended, by any route, while showing this slide. */
  onEnd?: (slideId: string) => void;
}

let overlay: HTMLIFrameElement | null = null;
/** Whether the current overlay has been fullscreen: only then does leaving fullscreen end it. */
let overlayFullscreen = false;
/**
 * A presentation that has not said hello by now never loaded: the editor
 * thought the server was there (a browser takes a moment to notice a dead
 * connection) and nothing could answer for present.html. Without this the
 * overlay stayed up, black, until Escape.
 */
const PRESENT_LOAD_TIMEOUT_MS = 12_000;
let helloTimer = 0;
export const PRESENT_DID_NOT_LOAD = 'The presentation did not load: the server is not answering. '
  + 'Present again once it is back, or once this browser holds the talk (the status line says "Available offline").';
export const PRESENT_NEEDS_POPUP = 'Speaker View needs a second window — allow pop-ups for this site, then present again.';
export const PRESENT_ASKING_FOR_SCREENS = 'To present on the other screen, allow window management in the browser\'s prompt.';
export const PRESENT_SCREENS_ALLOWED = 'Window management allowed — press Present again to show the slides on the other screen.';
export const PRESENT_SCREENS_REFUSED = 'Window management was not allowed, so Present uses this screen — press Present again to start.';
export const PRESENT_ON_THIS_SCREEN = 'Presenting on this screen — allow window management for this site to use the other screen.';
export const PRESENT_SCREENS_BLOCKED = 'Window management is blocked for this site, so the slides stay on this screen. '
  + 'To use the other screen, allow it in the site settings (the icon left of the address), then present again.';
export const PRESENT_OTHER_SCREEN_REFUSED = 'The browser would not go fullscreen on the other screen, so the slides are on this one.';
export const PRESENT_ON_OTHER_SCREEN = 'The slides are on the other screen — click them once for fullscreen.';
export const PRESENT_SPEAKER_VIEW_HERE = 'Speaker View is here — drag the slides window to the projector and click it for fullscreen.';
let seedProvider: (() => PresentSeed) | null = null;
/**
 * The pop-up that is the presentation's other surface — the audience for a
 * one-screen Speaker View, Speaker View itself with two screens — so ending
 * here ends it too.
 */
let companionWindow: Window | null = null;
/** Bumped by every Present, so one that was overtaken while it waited gives up. */
let starts = 0;
/** The slide the presentation last reported showing, and who wants it at the end. */
let shownSlideId: string | null = null;
let onEnd: ((slideId: string) => void) | null = null;

function teardown(): void {
  // Ending the presentation must take both surfaces with it. The audience
  // window also hears the overlay's farewell on the presentation bus, but that
  // relies on the removed iframe getting a `pagehide`; closing it from here is
  // the direct route, and closing twice is harmless.
  if (companionWindow && !companionWindow.closed) companionWindow.close();
  companionWindow = null;
  clearTimeout(helloTimer);
  if (!overlay) return;
  overlay.remove();
  overlay = null;
  seedProvider = null;
  const ended = onEnd;
  const slideId = shownSlideId;
  onEnd = null;
  shownSlideId = null;
  window.removeEventListener('message', onMessage);
  document.removeEventListener('fullscreenchange', onFullscreenChange);
  if (ended && slideId) ended(slideId);
}

function onMessage(event: MessageEvent): void {
  if (event.origin !== location.origin) return;
  const type = (event.data as { type?: string } | null)?.type;
  // The presentation asks for the deck as soon as its script runs. Answering
  // from what this tab already holds is what makes it paint immediately: its
  // own WebSocket takes about a second to hand over a welcome, and until this
  // existed that second was a black screen.
  if (type === 'present-hello') {
    clearTimeout(helloTimer);
    const seed = seedProvider?.();
    if (seed && overlay?.contentWindow) {
      overlay.contentWindow.postMessage(
        {
          type: 'present-seed',
          deck: seed.deck,
          themeCss: seed.themeCss,
          mediaVariants: mediaVariantsSnapshot(),
          hostClientId: seed.hostClientId,
        },
        location.origin,
      );
    }
    return;
  }
  if (type === 'present-at') {
    const slideId = (event.data as { slideId?: unknown }).slideId;
    if (typeof slideId === 'string') shownSlideId = slideId;
    return;
  }
  if (type !== 'present-exit') return;
  if (document.fullscreenElement) void document.exitFullscreen();
  teardown();
}

function onFullscreenChange(): void {
  // Escape (or the browser's own exit control) leaves fullscreen; that ends the
  // presentation, matching how the popup used to close. Only a presentation
  // that was fullscreen itself ends so: leaving fullscreen is asynchronous,
  // and the previous show's exit, landing after Present was pressed again,
  // took the new show down with it.
  if (overlay && document.fullscreenElement === overlay) {
    overlayFullscreen = true;
    return;
  }
  if (!document.fullscreenElement && overlayFullscreen) teardown();
}

/** Whether a presentation is running over this tab. */
export function isPresenting(): boolean {
  return overlay !== null;
}

/** `present.html` query for one surface of a presentation. */
export function presentUrl(
  deckId: string,
  slideIndex: number,
  extra: { endSlideIndex?: number; role?: 'speaker'; embed?: boolean } = {},
): string {
  const params = new URLSearchParams({
    deck: deckId,
    slide: String(slideIndex + 1),
  });
  // Both bounds are 1-based in the URL, like `slide`.
  if (extra.endSlideIndex !== undefined) {
    params.set('endSlide', String(extra.endSlideIndex + 1));
  }
  if (extra.role) params.set('role', extra.role);
  if (extra.embed) params.set('embed', '1');
  return `present.html?${params.toString()}`;
}

/** The Window Management API, where the browser has it (Chrome, Edge). */
interface WindowManagement {
  getScreenDetails: () => Promise<ScreenDetailsLike<ScreenArea>>;
}

function windowManagement(): WindowManagement | null {
  const getScreenDetails = (window as { getScreenDetails?: WindowManagement['getScreenDetails'] }).getScreenDetails;
  const isExtended = (window.screen as { isExtended?: boolean } | undefined)?.isExtended;
  if (!mayUseSecondScreen({ hasApi: typeof getScreenDetails === 'function', isExtended })) return null;
  return { getScreenDetails: () => getScreenDetails!.call(window) };
}

async function windowManagementPermission(): Promise<WindowManagementPermission> {
  try {
    const status = await navigator.permissions.query({ name: 'window-management' as PermissionName });
    return status.state;
  } catch {
    // A browser that does not know the name (Chrome before 111 called it
    // window-placement): the prompt is the way to find out.
    return 'unknown';
  }
}

/**
 * Whether the click that pressed Present still counts. Chrome's lasts a few
 * seconds, so it survives the quick awaits of an allowed lookup, but not a
 * person reading a permission prompt.
 */
function clickStillCounts(): boolean {
  const activation = (navigator as { userActivation?: { isActive: boolean } }).userActivation;
  return activation ? activation.isActive : true;
}

/**
 * Present the deck. One screen (or a browser that cannot tell): synchronously,
 * inside the click, exactly as always. A second screen that the person has let
 * the site see: the audience fullscreen on it and Speaker View on this one.
 * The first time, the browser asks; a presentation never starts half-way.
 */
export async function startPresenting(
  deckId: string,
  slideIndex: number,
  seed?: () => PresentSeed,
  options: PresentOptions = {},
): Promise<void> {
  teardown();
  const start = ++starts;
  const screens = windowManagement();
  if (!screens) {
    presentOnThisScreen(deckId, slideIndex, seed, options);
    return;
  }
  const plan = planForPermission(await windowManagementPermission());
  if (start !== starts) return;
  if (plan === 'this-screen') {
    // A second screen is attached and the person once said no (or dismissed
    // the prompt until the browser stopped asking): say so, or Present just
    // looks broken on two screens.
    presentOnThisScreen(deckId, slideIndex, seed, options, PRESENT_SCREENS_BLOCKED);
    return;
  }
  if (plan === 'ask') options.onStatus?.(PRESENT_ASKING_FOR_SCREENS);
  let details: ScreenDetailsLike<ScreenArea> | null = null;
  let home: ScreenArea | null = null;
  try {
    details = await screens.getScreenDetails();
    // The screen the editor is on now. `currentScreen` is live and follows the
    // window once it goes fullscreen on the other screen.
    home = details.currentScreen;
  } catch {
    details = null;
  }
  if (start !== starts) return;
  const decision = decideAfterScreenDetails({ details, home, activationLive: clickStillCounts() });
  if (decision.kind === 'present-again') {
    options.onStatus?.(decision.allowed ? PRESENT_SCREENS_ALLOWED : PRESENT_SCREENS_REFUSED);
    return;
  }
  if (decision.kind === 'this-screen') {
    presentOnThisScreen(deckId, slideIndex, seed, options, details ? undefined
      : plan === 'ask' ? PRESENT_ON_THIS_SCREEN : PRESENT_SCREENS_BLOCKED);
    return;
  }
  presentOnTwoScreens(deckId, slideIndex, seed, options, home!, decision.audience, decision.speaker);
}

/**
 * Open the companion surface as a pop-up FIRST (never from a fullscreen
 * window), keeping Speaker View off the projector:
 * - Editor on laptop or desk monitor (`!sameScreen(home, audience)`): open
 *   the audience pop-up filling `audience`, mount Speaker View here.
 * - Editor left on the projector (`sameScreen(home, audience)`): open Speaker
 *   View pop-up filling `speaker` (the laptop) first, then mount the audience
 *   here and request same-screen fullscreen.
 * - Pop-ups refused: the click is unspent, so fullscreen the audience onto
 *   `audience` directly from this tab.
 */
function presentOnTwoScreens(
  deckId: string,
  slideIndex: number,
  seed: (() => PresentSeed) | undefined,
  options: PresentOptions,
  home: ScreenArea,
  audience: ScreenArea,
  speaker: ScreenArea,
): void {
  if (sameScreen(home, audience)) {
    const speakerWindow = window.open(
      presentUrl(deckId, slideIndex, { endSlideIndex: options.endSlideIndex, role: 'speaker' }),
      `deckwerk-speaker-${deckId}`,
      fillScreenFeatures(speaker),
    );
    if (speakerWindow) {
      companionWindow = speakerWindow;
      const frame = mountOverlay(deckId, slideIndex, seed, options, 'audience');
      frame.requestFullscreen().catch(() => {
        // Opening the pop-up may have spent activation; the overlay still fills
        // the projector tab and clicking or pressing F enters fullscreen.
      });
      return;
    }
  } else {
    const audienceWindow = window.open(
      presentUrl(deckId, slideIndex, { endSlideIndex: options.endSlideIndex }),
      `deckwerk-audience-${deckId}`,
      fillScreenFeatures(audience),
    );
    if (audienceWindow) {
      companionWindow = audienceWindow;
      mountOverlay(deckId, slideIndex, seed, options, 'speaker');
      options.onStatus?.(PRESENT_ON_OTHER_SCREEN);
      return;
    }
  }
  options.onStatus?.(PRESENT_NEEDS_POPUP);
  const frame = mountOverlay(deckId, slideIndex, seed, options, 'audience');
  frame.requestFullscreen({ screen: audience } as FullscreenOptions).catch(() => {
    // Refused: the audience still covers this tab, as on one screen.
    options.onStatus?.(PRESENT_OTHER_SCREEN_REFUSED);
  });
}

/** The screen this window is on, as far as every browser can say without asking. */
function thisScreen(): ScreenArea {
  const screen = window.screen as Screen & { availLeft?: number; availTop?: number };
  return {
    availLeft: screen.availLeft ?? 0,
    availTop: screen.availTop ?? 0,
    availWidth: screen.availWidth,
    availHeight: screen.availHeight,
  };
}

/**
 * Today's single-screen presentation, synchronously inside the click.
 * `reason` says why the other screen is not being used, when there is one.
 */
function presentOnThisScreen(
  deckId: string,
  slideIndex: number,
  seed: (() => PresentSeed) | undefined,
  options: PresentOptions,
  reason?: string,
): boolean {
  // Open the audience window first: it must happen synchronously inside the
  // gesture or the pop-up blocker takes it. A refusal is not fatal — fall back
  // to presenting in this tab, and say why Speaker View did not appear.
  let speakerView = false;
  if (options.speakerView) {
    const audience = window.open(
      presentUrl(deckId, slideIndex, { endSlideIndex: options.endSlideIndex }),
      `deckwerk-audience-${deckId}`,
      audienceWindowFeatures(thisScreen()),
    );
    if (audience) {
      speakerView = true;
      companionWindow = audience;
      const drag = 'drag the slides window to the projector and click it for fullscreen.';
      options.onStatus?.(reason ? `${reason} Or ${drag}` : PRESENT_SPEAKER_VIEW_HERE);
    } else {
      options.onStatus?.(PRESENT_NEEDS_POPUP);
    }
  } else if (reason) {
    options.onStatus?.(reason);
  }

  const frame = mountOverlay(deckId, slideIndex, seed, options, speakerView ? 'speaker' : 'audience');
  // Speaker View stays in the window: fullscreen would raise it over the
  // audience window just opened (on macOS, into a Space of its own), so the
  // two could never sit side by side.
  if (speakerView) return true;
  frame.requestFullscreen().catch(() => {
    // Fullscreen refused: the overlay still covers the tab, so presenting works
    // and the viewer can hit F for fullscreen once they interact.
  });
  return false;
}

/** The presentation over this tab, in the given role, ending when it says so. */
function mountOverlay(
  deckId: string,
  slideIndex: number,
  seed: (() => PresentSeed) | undefined,
  options: PresentOptions,
  role: 'audience' | 'speaker',
): HTMLIFrameElement {
  seedProvider = seed ?? null;
  onEnd = options.onEnd ?? null;
  const frame = document.createElement('iframe');
  frame.src = presentUrl(deckId, slideIndex, {
    endSlideIndex: options.endSlideIndex,
    role: role === 'speaker' ? 'speaker' : undefined,
    embed: true,
  });
  frame.allow = 'fullscreen';
  frame.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;border:0;'
    + 'background:#000;z-index:9999;';
  document.body.appendChild(frame);
  overlay = frame;
  overlayFullscreen = false;
  window.addEventListener('message', onMessage);
  document.addEventListener('fullscreenchange', onFullscreenChange);
  frame.focus();
  helloTimer = window.setTimeout(() => {
    if (overlay !== frame) return;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    teardown();
    options.onStatus?.(PRESENT_DID_NOT_LOAD);
  }, PRESENT_LOAD_TIMEOUT_MS);
  return frame;
}
