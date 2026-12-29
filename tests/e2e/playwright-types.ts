// The slice of Playwright's API that the e2e helpers and checks use, typed by
// hand.
//
// Playwright is a machine-wide install here, not a dependency of
// tests/package.json, so `tsc` cannot see its own declarations. These
// interfaces cover the everyday calls — a forgotten `await`, a wrong argument
// or a misread return value is still a type error — and leave the rest of the
// API reachable but untyped: every interface ends in an index signature, so
// `page.somethingNotListedHere()` compiles and is `any`.
//
// Signatures follow Playwright 1.63. If Playwright ever becomes a real dev
// dependency, replace the body of this file with
// `export type { Browser, BrowserContext, Page, Locator, … } from "playwright"`.

/** Declared options are checked; options not listed here are let through. */
type Options<T> = T & { [option: string]: unknown };
type Timeout = Options<{ timeout?: number }>;
type TextMatch = string | RegExp;
type UrlMatch = string | RegExp | ((url: URL) => boolean);
type Rect = { x: number; y: number; width: number; height: number };
type FilePayload = { name: string; mimeType: string; buffer: Buffer };

export type ClickOptions = Options<{
  button?: "left" | "right" | "middle";
  clickCount?: number;
  delay?: number;
  force?: boolean;
  position?: { x: number; y: number };
  timeout?: number;
  trial?: boolean;
}>;

export type RoleOptions = Options<{
  name?: TextMatch;
  exact?: boolean;
  level?: number;
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  pressed?: boolean;
  selected?: boolean;
  includeHidden?: boolean;
}>;

export type ScreenshotOptions = Options<{
  path?: string;
  fullPage?: boolean;
  animations?: "disabled" | "allow";
  caret?: "hide" | "initial";
  clip?: Rect;
  mask?: Locator[];
  omitBackground?: boolean;
  scale?: "css" | "device";
  type?: "png" | "jpeg";
  quality?: number;
  timeout?: number;
}>;

type FilterOptions = Options<{ has?: Locator; hasNot?: Locator; hasText?: TextMatch; hasNotText?: TextMatch }>;

/** The ways to find elements, shared by Page and Locator. */
interface Finders {
  locator(selector: string | Locator, options?: FilterOptions): Locator;
  getByRole(role: string, options?: RoleOptions): Locator;
  getByText(text: TextMatch, options?: Options<{ exact?: boolean }>): Locator;
  getByLabel(text: TextMatch, options?: Options<{ exact?: boolean }>): Locator;
  getByPlaceholder(text: TextMatch, options?: Options<{ exact?: boolean }>): Locator;
  getByTitle(text: TextMatch, options?: Options<{ exact?: boolean }>): Locator;
  getByAltText(text: TextMatch, options?: Options<{ exact?: boolean }>): Locator;
  getByTestId(testId: TextMatch): Locator;
}

export interface Locator extends Finders {
  filter(options?: FilterOptions & { visible?: boolean }): Locator;
  first(): Locator;
  last(): Locator;
  nth(index: number): Locator;
  and(locator: Locator): Locator;
  or(locator: Locator): Locator;
  all(): Promise<Locator[]>;
  count(): Promise<number>;

  /** Resolves when the element reaches `state` (default "visible"); rejects on timeout. */
  waitFor(options?: Options<{ state?: "attached" | "detached" | "visible" | "hidden"; timeout?: number }>): Promise<void>;
  isVisible(options?: Timeout): Promise<boolean>;
  isHidden(options?: Timeout): Promise<boolean>;
  isEnabled(options?: Timeout): Promise<boolean>;
  isDisabled(options?: Timeout): Promise<boolean>;
  isChecked(options?: Timeout): Promise<boolean>;
  isEditable(options?: Timeout): Promise<boolean>;

  textContent(options?: Timeout): Promise<string | null>;
  innerText(options?: Timeout): Promise<string>;
  innerHTML(options?: Timeout): Promise<string>;
  inputValue(options?: Timeout): Promise<string>;
  getAttribute(name: string, options?: Timeout): Promise<string | null>;
  allTextContents(): Promise<string[]>;
  allInnerTexts(): Promise<string[]>;
  boundingBox(options?: Timeout): Promise<Rect | null>;
  ariaSnapshot(options?: Timeout): Promise<string>;

  click(options?: ClickOptions): Promise<void>;
  dblclick(options?: ClickOptions): Promise<void>;
  tap(options?: Options<{ force?: boolean; position?: { x: number; y: number }; timeout?: number; trial?: boolean }>): Promise<void>;
  hover(options?: Options<{ force?: boolean; position?: { x: number; y: number }; timeout?: number; trial?: boolean }>): Promise<void>;
  focus(options?: Timeout): Promise<void>;
  blur(options?: Timeout): Promise<void>;
  fill(value: string, options?: Options<{ force?: boolean; timeout?: number }>): Promise<void>;
  clear(options?: Options<{ force?: boolean; timeout?: number }>): Promise<void>;
  press(key: string, options?: Options<{ delay?: number; timeout?: number }>): Promise<void>;
  pressSequentially(text: string, options?: Options<{ delay?: number; timeout?: number }>): Promise<void>;
  check(options?: ClickOptions): Promise<void>;
  uncheck(options?: ClickOptions): Promise<void>;
  setChecked(checked: boolean, options?: ClickOptions): Promise<void>;
  selectOption(
    values: null | string | readonly string[] | { value?: string; label?: string; index?: number },
    options?: Options<{ force?: boolean; timeout?: number }>,
  ): Promise<string[]>;
  setInputFiles(files: string | readonly string[] | FilePayload | readonly FilePayload[], options?: Timeout): Promise<void>;
  scrollIntoViewIfNeeded(options?: Timeout): Promise<void>;
  dispatchEvent(type: string, eventInit?: object, options?: Timeout): Promise<void>;

  /** Runs in the page with the matched element. The function is serialized: it cannot use variables of the test. */
  evaluate<R, Arg = undefined>(pageFunction: (element: HTMLElement | SVGElement, arg: Arg) => R | Promise<R>, arg?: Arg): Promise<R>;
  evaluateAll<R, Arg = undefined>(pageFunction: (elements: Array<HTMLElement | SVGElement>, arg: Arg) => R | Promise<R>, arg?: Arg): Promise<R>;
  screenshot(options?: ScreenshotOptions): Promise<Buffer>;
  page(): Page;

  [other: string]: any;
}

export interface ConsoleMessage {
  /** "log", "debug", "info", "error", "warning", … */
  type(): string;
  text(): string;
  location(): { url: string; lineNumber: number; columnNumber: number };
  page(): Page | null;
  [other: string]: any;
}

export interface PageRequest {
  url(): string;
  method(): string;
  resourceType(): string;
  headers(): Record<string, string>;
  postData(): string | null;
  postDataJSON(): any;
  isNavigationRequest(): boolean;
  failure(): { errorText: string } | null;
  response(): Promise<PageResponse | null>;
  [other: string]: any;
}

export interface PageResponse {
  url(): string;
  status(): number;
  statusText(): string;
  ok(): boolean;
  headers(): Record<string, string>;
  json(): Promise<any>;
  text(): Promise<string>;
  body(): Promise<Buffer>;
  request(): PageRequest;
  [other: string]: any;
}

export interface Route {
  request(): PageRequest;
  abort(errorCode?: string): Promise<void>;
  continue(options?: Options<{ url?: string; method?: string; headers?: Record<string, string>; postData?: string | Buffer | object }>): Promise<void>;
  fallback(options?: Options<{ url?: string; method?: string; headers?: Record<string, string>; postData?: string | Buffer | object }>): Promise<void>;
  fulfill(
    options?: Options<{ status?: number; headers?: Record<string, string>; contentType?: string; body?: string | Buffer; json?: unknown; path?: string }>,
  ): Promise<void>;
  [other: string]: any;
}

type RouteHandler = (route: Route, request: PageRequest) => unknown;

export interface Dialog {
  /** "alert", "beforeunload", "confirm" or "prompt". */
  type(): string;
  message(): string;
  defaultValue(): string;
  accept(promptText?: string): Promise<void>;
  dismiss(): Promise<void>;
  [other: string]: any;
}

export interface Keyboard {
  press(key: string, options?: Options<{ delay?: number }>): Promise<void>;
  type(text: string, options?: Options<{ delay?: number }>): Promise<void>;
  insertText(text: string): Promise<void>;
  down(key: string): Promise<void>;
  up(key: string): Promise<void>;
  [other: string]: any;
}

export interface Mouse {
  click(x: number, y: number, options?: Options<{ button?: "left" | "right" | "middle"; clickCount?: number; delay?: number }>): Promise<void>;
  move(x: number, y: number, options?: Options<{ steps?: number }>): Promise<void>;
  down(options?: Options<{ button?: "left" | "right" | "middle"; clickCount?: number }>): Promise<void>;
  up(options?: Options<{ button?: "left" | "right" | "middle"; clickCount?: number }>): Promise<void>;
  wheel(deltaX: number, deltaY: number): Promise<void>;
  [other: string]: any;
}

/** The page's own clock (Date, timers). The server's clock is not affected. */
export interface Clock {
  install(options?: Options<{ time?: number | string | Date }>): Promise<void>;
  setFixedTime(time: number | string | Date): Promise<void>;
  setSystemTime(time: number | string | Date): Promise<void>;
  fastForward(ticks: number | string): Promise<void>;
  runFor(ticks: number | string): Promise<void>;
  pauseAt(time: number | string | Date): Promise<void>;
  resume(): Promise<void>;
  [other: string]: any;
}

export interface Page extends Finders {
  goto(url: string, options?: Options<{ waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit"; timeout?: number }>): Promise<PageResponse | null>;
  reload(options?: Options<{ waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit"; timeout?: number }>): Promise<PageResponse | null>;
  url(): string;
  title(): Promise<string>;
  content(): Promise<string>;
  close(options?: Options<{ runBeforeUnload?: boolean }>): Promise<void>;
  isClosed(): boolean;
  context(): BrowserContext;
  bringToFront(): Promise<void>;

  viewportSize(): { width: number; height: number } | null;
  setViewportSize(viewportSize: { width: number; height: number }): Promise<void>;
  emulateMedia(
    options?: Options<{
      colorScheme?: null | "light" | "dark" | "no-preference";
      reducedMotion?: null | "reduce" | "no-preference";
      media?: null | "screen" | "print";
    }>,
  ): Promise<void>;
  screenshot(options?: ScreenshotOptions): Promise<Buffer>;

  /** Runs in the page. The function is serialized: pass what it needs through `arg`. */
  evaluate<R, Arg>(pageFunction: (arg: Arg) => R | Promise<R>, arg: Arg): Promise<R>;
  evaluate<R>(pageFunction: string | (() => R | Promise<R>)): Promise<R>;
  waitForFunction<Arg>(pageFunction: (arg: Arg) => unknown, arg: Arg, options?: Options<{ timeout?: number; polling?: number | "raf" }>): Promise<unknown>;
  waitForFunction(pageFunction: string | (() => unknown), arg?: undefined, options?: Options<{ timeout?: number; polling?: number | "raf" }>): Promise<unknown>;
  addInitScript<Arg>(script: string | ((arg: Arg) => unknown) | { path?: string; content?: string }, arg?: Arg): Promise<unknown>;
  /** A fixed pause. Prefer waiting for what the pause is for (`locator.waitFor()`, `waitForFunction`). */
  waitForTimeout(timeout: number): Promise<void>;
  waitForLoadState(state?: "load" | "domcontentloaded" | "networkidle", options?: Timeout): Promise<void>;
  waitForRequest(urlOrPredicate: string | RegExp | ((request: PageRequest) => boolean | Promise<boolean>), options?: Timeout): Promise<PageRequest>;
  waitForResponse(urlOrPredicate: string | RegExp | ((response: PageResponse) => boolean | Promise<boolean>), options?: Timeout): Promise<PageResponse>;
  waitForEvent(event: string, optionsOrPredicate?: unknown): Promise<any>;

  route(url: UrlMatch, handler: RouteHandler, options?: Options<{ times?: number }>): Promise<unknown>;
  unroute(url: UrlMatch, handler?: RouteHandler): Promise<void>;

  on(event: "console", listener: (message: ConsoleMessage) => unknown): this;
  on(event: "pageerror", listener: (error: Error) => unknown): this;
  on(event: "request" | "requestfinished" | "requestfailed", listener: (request: PageRequest) => unknown): this;
  on(event: "response", listener: (response: PageResponse) => unknown): this;
  on(event: "dialog", listener: (dialog: Dialog) => unknown): this;
  on(event: "popup" | "load" | "domcontentloaded" | "close" | "crash", listener: (page: Page) => unknown): this;
  on(event: string, listener: (payload: any) => unknown): this;
  once(event: string, listener: (payload: any) => unknown): this;
  off(event: string, listener: (payload: any) => unknown): this;

  keyboard: Keyboard;
  mouse: Mouse;
  clock: Clock;

  [other: string]: any;
}

export type ContextOptions = Options<{
  viewport?: { width: number; height: number } | null;
  deviceScaleFactor?: number;
  isMobile?: boolean;
  hasTouch?: boolean;
  colorScheme?: null | "light" | "dark" | "no-preference";
  reducedMotion?: null | "reduce" | "no-preference";
  locale?: string;
  timezoneId?: string;
  userAgent?: string;
  offline?: boolean;
  permissions?: string[];
  geolocation?: { latitude: number; longitude: number; accuracy?: number };
  extraHTTPHeaders?: Record<string, string>;
  serviceWorkers?: "allow" | "block";
}>;

export interface BrowserContext {
  newPage(): Promise<Page>;
  pages(): Page[];
  close(options?: Options<{ reason?: string }>): Promise<void>;
  route(url: UrlMatch, handler: RouteHandler, options?: Options<{ times?: number }>): Promise<unknown>;
  unroute(url: UrlMatch, handler?: RouteHandler): Promise<void>;
  addInitScript<Arg>(script: string | ((arg: Arg) => unknown) | { path?: string; content?: string }, arg?: Arg): Promise<unknown>;
  setOffline(offline: boolean): Promise<void>;
  grantPermissions(permissions: string[], options?: Options<{ origin?: string }>): Promise<void>;
  clearPermissions(): Promise<void>;
  clock: Clock;
  [other: string]: any;
}

export interface Browser {
  newContext(options?: ContextOptions): Promise<BrowserContext>;
  newPage(options?: ContextOptions): Promise<Page>;
  contexts(): BrowserContext[];
  close(options?: Options<{ reason?: string }>): Promise<void>;
  isConnected(): boolean;
  version(): string;
  [other: string]: any;
}

export interface BrowserType {
  launch(options?: Options<{ headless?: boolean; args?: string[]; slowMo?: number; timeout?: number; executablePath?: string }>): Promise<Browser>;
  name(): string;
  executablePath(): string;
  [other: string]: any;
}

/** What `require("playwright")` returns, as far as the e2e helpers need it. */
export interface PlaywrightModule {
  chromium: BrowserType;
  devices: Record<string, ContextOptions>;
  errors: { TimeoutError: new (message?: string) => Error };
  [other: string]: any;
}
