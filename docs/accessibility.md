# Accessibility

This page states what the library guarantees to people who use a keyboard, a screen reader,
magnification or reduced motion, and what only the app can do. Every UI-facing change names who
it could exclude before it is built (see "Definition of done" below). The open items are in
[ROADMAP.md](../ROADMAP.md).

## What the library does

- **Commands keep focus.** `v-vc-command` marks a control busy with `aria-disabled`. It never
  uses `disabled`, which sends keyboard focus to `<body>`, and never `aria-busy`, which can hide
  a button's name. A guard blocks presses while in flight, never focus.[^focus]
- **Keyboard on a non-native button.** On `role="button"` the directive makes the element
  focusable. It answers Enter on key down and Space on key up.[^keyboard]
- **Failures are said, not only coloured.** A failed command is announced in words through one
  shared pair of live regions per document (`announce()`, `src/a11y.ts`). `vc-error` stays for
  styling.[^errors]
- **Navigation is announced.** The router announces each client-side page change. It can move
  focus to an element the app names (`focusOnNavigate`), and adds `tabindex="-1"` only when that
  element is not focusable. A query-only change moves no focus and says nothing
  (`src/router/announce.ts`).
- **The current link is marked.** `stampActiveLinks` sets `aria-current="page"` on the exact
  match only, and leaves another `aria-current` value alone. Bind it to `MenuItem.exactActive` or
  `Breadcrumb.current`. `MenuItem.active` also lights a parent.[^router-dom]
- **Form errors point at their field.** FormBus takes a failure's field errors and gives each
  field its `aria` facts, an `errorId` and `firstInvalid`.[^form] An input with its own hint
  passes the hint's id in place of a static `aria-describedby`:
  `v-bind="form.aria('email', 'email-hint')"`. The hint stays named, and the error's id follows
  it while the error shows. A render that binds it follows the error, in both
  renderers.[^form-render] A form created in a component's setup takes its ids from Vue's
  `useId()`, so a page server-rendered by any request hydrates with the ids it carries. A form
  created outside a component numbers its ids, unique on the page.[^form-ids]
- **Undo is honest.** Both histories move their stacks back when an undo or a redo does not
  land.[^undo]
- **Plain HTML gets the same.** `bindCommands(root, { bus })` mounts the directive's interaction
  on every `[data-vc-command]`. A page with no Vue keeps focus, answers the keyboard and
  announces failures the same way.[^bind]

[^focus]: `tests/browser/command-focus.browser.test.ts`.

[^keyboard]: `tests/browser/command-keyboard.browser.test.ts`.

[^errors]: `tests/a11y-announce.test.ts`, `tests/browser/command-errors.browser.test.ts`.

[^router-dom]: `tests/router/dom.test.ts`.

[^form]: `tests/form-a11y.test.ts`, `tests/browser/form-errors.browser.test.ts`.

[^form-ids]: `tests/form-ids-ssr.test.ts`, vDOM and Vapor, log 36.F61. Before, a module counter gave the second request's page `vc-<id>-2-...` and the client `vc-<id>-1-...`.

[^form-render]: `tests/form-aria-render.test.ts`.

[^undo]: `tests/history-undo-lands.test.ts`.

[^bind]: `tests/browser/bind-commands.browser.test.ts`.

## A busy display that waits

`aria-disabled` and the in-flight guard apply at once. Whether a spinner shows at once is a
display choice, and it belongs to the app, so the library has no option for it. `vc-loading` is
set from the press to the answer, by `v-vc-command`, by `bindCommands` and by
`data-vc-pending`. A CSS delay keeps a fast answer from flashing a spinner:

```css
.vc-loading .busy { visibility: hidden; animation: vc-busy-after 0s 120ms forwards; }
@keyframes vc-busy-after { to { visibility: visible; } }
```

The `.busy` child stays hidden for the first 120 ms and shows after. It goes with the class when
the answer lands.[^busy]

[^busy]: `tests/browser/busy-recipe.browser.test.ts`.

On Vapor, a placeholder that waits is `VcTransition` (`vapor-chamber/transitions/vapor`) with
`:show` bound to `pending`, and nothing more from the library.

- The transition inserts its content as soon as `show` turns true, so the placeholder starts
  hidden in its own style.
- The app's `<ns>Enter` handler shows it after its delay. `<ns>EnterCancelled` clears that delay
  when the answer comes first.
- The content leaves only when `<ns>Leave` answers, on an async bus.
- Give the transition a bus of its own. On the app's bus its commands would count in
  `anyPending` and `errors`.

The CartPanel in `examples/apps/vapor-sfc` shows it.[^placeholder]

[^placeholder]: `tests/vapor/busy-placeholder.test.ts` pins that a fast command never shows the placeholder, and a slow one shows it until Leave answers.

The library holds no words of its own beyond a failure's message, and a backend's `detail`
arrives localized. An app that wants other words, or its own status bar, replaces the announcer
with `setAnnouncer`.

## What only the app can do

The words, headings and page titles (the router's `meta.title` is an i18n key the app turns into
`document.title`), a skip link (`focusOnNavigate` can target it), images' text alternatives and
colour contrast.

## Definition of done

A UI-facing feature is done when its WCAG criterion has a test. Where the platform matters, that
is a browser test with an accessibility-tree assertion (Playwright's role engine: name, role,
state). The browser suite runs in CI, in production and development mode.

Automation finds about half the barriers, so the main flows also get manual passes with NVDA and
VoiceOver.[^gds]

[^gds]: GDS tested tools on a deliberately inaccessible page, and the best found about half: https://accessibility.blog.gov.uk/2017/02/24/what-we-found-when-we-tested-tools-on-the-worlds-least-accessible-webpage/

## Criteria the library touches

From WCAG 2.1 AA. Page content is the app's. These are the criteria a library feature can meet
or break.

| Criterion | Library piece | Status | Test |
|---|---|---|---|
| 2.1.2 no keyboard trap | the directive's in-flight guard blocks presses only, never focus | holds | command-focus.browser |
| 2.4.2 page titled | the app sets `document.title`, the announcer reads it | app | router announce tests |
| 2.4.1 bypass blocks | `focusOnNavigate` can target a skip link | app gives the link | announce test (skip link kept focusable) |
| 1.1.1, 4.1.2, 2.5.3 name kept | the directive keeps the name in flight (no `aria-busy`) | holds | command-focus.browser |
| 4.1.2 role and state | `aria-disabled` in flight, `aria-current`, FormBus `aria(field)` | holds | browser, router/dom, form-a11y |
| 2.1.1 keyboard | the directive on `role="button"` | holds | command-keyboard.browser |
| 2.5.2 action on release | the directive listens to `click` | holds | directive tests |
| 3.2.1, 3.2.2 no change on focus or input | preheat on hover or focus never navigates, and a query-only navigation moves no focus | holds | announce test (query-only), router/preheat-gate (a warm-up never navigates) |
| 2.2.1 timing adjustable | a 419 refreshes the CSRF token and resends, so no user-facing expiry | holds | transport tests |
| 4.1.3 status messages | `announce()`: the directive's failures, the router's page changes | holds for commands and the router | a11y-announce, command-errors.browser |
| 3.3.1, 3.3.3 error identified and suggested | a failure's `detail` and field. FormBus `setErrors`, `aria`, `errorId`, `firstInvalid` | holds for FormBus. Focusing the first invalid field is open | form-a11y, form-errors.browser |
| 3.3.4 error prevention | both histories move back when an undo or redo does not land | holds | history-undo-lands |
| 1.4.1 not by colour alone | `vc-error` for styling, the failure also announced | holds | command-errors.browser |
| 2.2.2 pause, stop, hide | revalidation, polling and SSE update what is on screen | open: does the app get a pause? | none |
