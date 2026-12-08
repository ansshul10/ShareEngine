# ShareEngine Design System — Nike Editorial Monochrome + Signal Orange

## Overview

ShareEngine adopts Nike's athletic-editorial commerce system augmented with a single surgical industrial accent (**Signal Orange `#F86939`**). The system is built on a single, almost violently simple idea: content and telemetry speak, the chrome doesn't. Every screen reads as a physical specification sheet — towering uppercase display lockups (`{typography.display-campaign}`) paired with neutral typography and pill geometry on `{colors.canvas}` and `{colors.soft-cloud}`.

There is **no** decorative gradient, **no** soft shadow nostalgia, **no** glassmorphism, and **no** accent color used for "tone." ~95% of the chrome surface area stays strictly within `{colors.ink}` (`#111111`), `{colors.canvas}` (`#ffffff`), and `{colors.soft-cloud}` (`#f5f5f5`), reserving chromatic energy strictly for real operational signals: live transfer telemetry (`#F86939`), errors/burn alerts (`{colors.sale}`), and verified integrity (`{colors.success}`).

**Key Characteristics:**
- Editorial hero lockup with `{typography.display-campaign}` (`Bebas Neue`, 64px–96px desktop / 48px mobile, line-height `0.9`, uppercase)
- Pure black/white/single-gray UI palette: `{colors.ink}`, `{colors.canvas}`, and `{colors.soft-cloud}` carry ~95% of the surface area
- Surgical third brand accent: **Signal Orange (`#F86939`)** used exclusively for live transfer progress bars, active P2P/Stealth status dots, speed peaks, and primary kinetic highlights — never as a full-page background
- Pill geometry for all controls: every CTA button, filter chip, and badge uses `{rounded.lg}` (`30px`) or `{rounded.full}` (`9999px`); inputs use `{rounded.md}` (`24px`) — there are no sharp-cornered buttons
- Zero-radius containers: all cards, panels, drop zones, navbars, and sidebars have `{rounded.none}` (`0px`) and zero drop shadows — depth comes strictly from `1px solid {colors.hairline}` and surface contrast
- Two-tone CTA hierarchy: `{component.button-primary}` (`#111111` pill) versus `{component.button-secondary}` (`#f5f5f5` pill) — never two primary black CTAs competing in the same fold
- 8px spacing system with section rhythm at `{spacing.section}` (`48px`) creating consistent vertical breathing across views
- Tabular numeric alignment (`font-variant-numeric: tabular-nums`) on all PINs, speeds, progress percentages, chunk counters, and byte sizes

---

## Anti-AI-UI Hard Rules (Non-Negotiable)

The UI must look handcrafted by a senior Swiss/industrial product designer — NEVER like an AI-generated SaaS template.

1. **NO Drop Shadows:** `box-shadow` is strictly banned across the entire CSS codebase except `inset 0 -1px 0 #e5e5e5` on sticky bars and tab strips.
2. **NO Neon Glows or Glassmorphism:** No `backdrop-filter: blur(...)`, no glowing rings around status dots, no colored box-shadows.
3. **NO Gradients:** All backgrounds, buttons, and progress fills must be flat solid colors.
4. **NO Rounded-Corner Cards:** Drop zones, telemetry panels, transfer cards, modals, and drawers must be crisp `0px` corners.
5. **NO Floating Emojis or Blobs:** Zero decorative blobs, hero illustrations, or UI emojis. Use clean geometric iconography or pure typography.
6. **Snappy Tap Feedback Only:** Active button press uses crisp scale compression (`transform: scale(0.97)` or Nike's tap-collapse feedback) — no sluggish hover glow transitions.

---

## Colors

### Brand & Accent
- **Nike Black** (`{colors.ink}` / `--color-ink`: `#111111`): The brand's primary structural color — primary CTA pills, active filter chips, active nav indicators, headlines, and primary body text.
- **Pure White** (`{colors.on-primary}`, `{colors.canvas}` / `--color-canvas`: `#ffffff`): Main page background, inverse text on `#111111` surfaces, and crisp white pill overlays.
- **Signal Orange** (`{colors.signal-orange}` / `--color-signal-orange`: `#F86939`): **ShareEngine Third Brand Accent.** Used sparingly and purposefully for live transfer progress fills, active P2P / LAN / Stealth status dots, peak transfer speed readouts, and primary kinetic highlights. **NEVER** use as a full-page background, large panel fill, or decorative tint.

### Surface
- **Soft Cloud** (`{colors.soft-cloud}` / `--color-soft-cloud`: `#f5f5f5`): Most-used non-white surface — drop zones, search/PIN input pills, secondary CTA pills, top utility bar, and neutral data cells.
- **Hairline** (`{colors.hairline}` / `--color-hairline`: `#cacacb`): 1px structural dividers between workspace columns, disclosure rows, mobile bottom bar top border, and chip borders.
- **Hairline Soft** (`{colors.hairline-soft}` / `--color-hairline-soft`: `#e5e5e5`): `inset 0 -1px 0 #e5e5e5` under sticky navigation bars and tab strips — the only "shadow" the system allows.

### Text
- **Ink** (`{colors.ink}` / `--color-ink`: `#111111`): Primary text on light surfaces — headlines, file names, speeds, nav links.
- **Charcoal** (`{colors.charcoal}` / `--color-charcoal`: `#39393b`): Slightly softer long-form body copy where pure `#111111` is too heavy.
- **Ash** (`{colors.ash}` / `--color-ash`: `#4b4b4d`): Disabled secondary borders on dark surfaces and very low-emphasis utility text.
- **Mute** (`{colors.mute}` / `--color-mute`: `#707072`): Metadata subtitles, byte sizes, helper captions, footer links.
- **Stone** (`{colors.stone}` / `--color-stone`: `#9e9ea0`): Inverse secondary text on dark surfaces and lowest-emphasis placeholders.

### Semantic
- **Sale / Alert** (`{colors.sale}` / `--color-sale`: `#d30005`): Destructive actions, transfer errors, disconnects, and Burn-After-Read alert indicator.
- **Sale Deep** (`{colors.sale-deep}` / `--color-sale-deep`: `#780700`): Pressed state for destructive/error actions.
- **Success** (`{colors.success}` / `--color-success`: `#007d48`): Verified BLAKE3 integrity check, E2EE verified state, transfer complete confirmation.
- **Success Bright** (`{colors.success-bright}` / `--color-success-bright`: `#1eaa52`): Inverse success indicator on `#111111` dark surfaces.
- **Info** (`{colors.info}` / `--color-info`: `#1151ff`): Informational callouts / secondary telemetry links.
- **Info Deep** (`{colors.info-deep}` / `--color-info-deep`: `#0034e3`): Pressed state for info links.

### Category Accents (Reference Palette — Sparingly Used)
Reserved strictly for small swatch dots or collection/protocol tags if ever needed; never used as text or primary CTA color:
- **Accent Pink** (`#ed1aa0`) · **Accent Pink Soft** (`#ffb0dd`) · **Accent Purple Soft** (`#beaffd`) · **Accent Purple Pale** (`#d6d1ff`) · **Accent Teal** (`#0a7281`) · **Accent Pink Deep** (`#4c012d`)

### Semantic Light & Dark Mode Token Table (`app.css`)
Theme switching uses crisp semantic variables (`0ms` canvas/surface swap, max `100ms` on buttons only) with zero-FOUC `<head>` initialization on `data-theme`:

| Semantic Token | Light Mode (`:root` / `[data-theme="light"]`) | Dark Mode (`[data-theme="dark"]`) | Role |
|---|---|---|---|
| `--bg-canvas` | `#ffffff` | `#111111` | Main page canvas (Pure White / True Nike Black) |
| `--bg-surface` | `#f5f5f5` | `#1c1c1e` | Drop zones, utility bar, inputs, toggle circles |
| `--bg-surface-hover` | `#eaeaea` | `#262628` | Hover state for secondary / icon surfaces |
| `--text-primary` | `#111111` | `#ffffff` | Headlines, strong labels, active nav tabs |
| `--text-secondary` | `#39393b` | `#d4d4d6` | Body descriptions and secondary copy |
| `--text-muted` | `#707072` | `#9e9ea0` | Metadata, subtitles, placeholders, footer links |
| `--border-hairline` | `#cacacb` | `#39393b` | `1px` structural dividers and outline borders |
| `--border-hairline-soft` | `#e5e5e5` | `#262628` | `1px` inset sticky bar line & progress track |
| `--btn-primary-bg` | `#111111` | `#ffffff` | Primary pill CTA & active filter chip fill |
| `--btn-primary-text` | `#ffffff` | `#111111` | Text on primary pill CTA |
| `--btn-secondary-bg` | `#f5f5f5` | `#1c1c1e` | Secondary pill CTA surface |
| `--btn-secondary-text` | `#111111` | `#ffffff` | Text on secondary pill CTA |
| `--accent-orange` | `#F86939` | `#F86939` | Progress bar, Stealth Relay dot, speed telemetry |
| `--status-success` | `#007d48` | `#1eaa52` | Local LAN dot, BLAKE3 verified, completion |
| `--status-danger` | `#d30005` | `#ff3b30` | Errors, disconnects, Burn-After-Read alert |

---

## Typography

### Font Family
- **Display / Campaign Headers:** `'Bebas Neue', sans-serif` — geometric condensed open-source substitute for Nike Futura ND, set in uppercase at `0.9` line-height and `0` letter-spacing (`-0.5%` optional optical tightening at 96px).
- **UI, Headings & Body:** `'Inter', -apple-system, BlinkMacSystemFont, sans-serif` — clean neo-grotesque substitute for Helvetica Now, strictly weights `400` (regular body) and `500` (medium UI, headings, buttons, strong labels). Do NOT use weights 600, 700, 800, or 900 in Inter.
- **Technical Metrics:** Apply `font-variant-numeric: tabular-nums` on every 6-digit PIN, transfer speed (`MB/s`), byte progress, chunk index, and ETA countdown so digits never jitter during live updates.

### Hierarchy

| Token | Size | Weight | Line Height | Letter Spacing | Use |
|---|---|---|---|---|---|
| `{typography.display-campaign}` | 64px–96px (desktop) / 48px (mobile) | 500 (Bebas Neue 400) | 0.9 | 0 | Editorial campaign headline (`SHAREENGINE`) |
| `{typography.heading-xl}` | 32px | 500 | 1.2 | 0 | Major section headers, active room PIN display |
| `{typography.heading-lg}` | 24px | 500 | 1.2 | 0 | Subsection headers, transfer panel titles, large metrics |
| `{typography.heading-md}` | 16px | 500 | 1.75 | 0 | Card title, accordion row label, filter group header |
| `{typography.body-md}` | 16px | 400 | 1.5 | 0 | Body copy, input placeholder, file descriptions |
| `{typography.body-strong}` | 16px | 500 | 1.5 | 0 | File names, primary nav links, telemetry labels |
| `{typography.button-lg}` | 24px | 500 | 1.2 | 0 | Large campaign action CTA |
| `{typography.button-md}` | 16px | 500 | 1.5 | 0 | Standard pill CTAs across desktop and mobile |
| `{typography.button-sm}` | 14px | 500 | 1.5 | 0 | Compact pill CTA, status pill, utility controls |
| `{typography.link-md}` | 16px | 500 | 1.75 | 0 | Underlined inline action links |
| `{typography.caption-md}` | 14px | 500 | 1.5 | 0 | Secondary metadata (file count, protocol label, footer link) |
| `{typography.caption-sm}` | 12px | 500 | 1.5 | 0 | Utility bar items, chip labels, status badges |
| `{typography.utility-xs}` | 9px | 500 | 1.75 | 0 | Legal / fine-print footer row |

### Principles
The system runs on extreme typographic contrast: a single towering uppercase `Bebas Neue` display tier reserved for editorial hero lockups, and a quiet `12px–16px` `Inter` (400/500) tier carrying everything else. The sharp jump from `32px` directly to `16px` creates the signature "billboard above, precision instrument below" hierarchy.

---

## Layout & Spacing

### Spacing System
- **Base unit:** `8px`
- **Scale Tokens:**
  - `--space-xxs`: `2px`
  - `--space-xs`: `4px`
  - `--space-sm`: `8px`
  - `--space-md`: `12px`
  - `--space-lg`: `18px`
  - `--space-xl`: `24px`
  - `--space-xxl`: `30px`
  - `--space-section`: `48px` (32px tablet, 24px mobile)

### Grid & Dual-Shell Containers
- **Max width:** `1440px` centered content area with responsive outer gutters (`24px` to `48px` desktop, `80px` ultrawide 1920px+).
- **Desktop (`>= 768px`) — `DesktopShell.svelte`:**
  - `36px` `#F86939` Signal Orange utility bar at top with `#111111` ink text & ringed indicator dots (System operational status, Stealth Mode indicator, LAN radar peer count).
  - `56px` `#ffffff` primary navbar with `inset 0 -1px 0 #e5e5e5` bottom hairline (`SHAREENGINE` left, `SEND · RECEIVE · TEXT SYNC` center with `2px solid #111111` active bottom border, live connection badge right).
  - Asymmetric 2-column workspace grid separated cleanly by whitespace / `1px solid #cacacb` hairlines (Drop Zone / Active Room left, Live Telemetry & Security Toggles right).
- **Mobile (`< 768px`) — `MobileShell.svelte`:**
  - `52px` `#ffffff` compact top header with `inset 0 -1px 0 #e5e5e5` (`SHAREENGINE` wordmark left + Stealth / Connection status pill right).
  - Thumb-friendly full-width stacked workspace (`16px` side gutters) where every interactive row and button meets `48px` minimum height.
  - Fixed bottom navigation bar (`60px` + `env(safe-area-inset-bottom)`) on `#ffffff` with `1px solid #cacacb` top hairline (`SEND`, `RECEIVE`, `NEARBY`, `TEXT`) and crisp `#111111` active top-line / ink label.

---

## Elevation & Depth

| Level | Treatment | Use |
|---|---|---|
| 0 — Flat | `box-shadow: none; border-radius: 0px;` | Default for drop zones, telemetry panels, cards, sections |
| 1 — Hairline divider | `1px solid #cacacb` | Workspace dividers, disclosure rows, mobile bottom bar top border, badge borders |
| 2 — Inset bottom-line | `box-shadow: inset 0 -1px 0 #e5e5e5` | Sticky utility/primary nav bars and tab strips ONLY |

---

## Shapes & Border Radius Scale

| Token | Value | Use |
|---|---|---|
| `{rounded.none}` | `0px` | Outer drop zones, panels, transfer cards, utility bar, navbar, footer, QR box |
| `{rounded.sm}` | `18px` | Small avatar / square-icon lockup containers |
| `{rounded.md}` | `24px` | PIN inputs, text inputs, inner textareas, telemetry drawer, receipt cards |
| `{rounded.lg}` | `30px` | CTA buttons, filter chips, multi-line inner status banners & empty boxes |
| `{rounded.full}` | `9999px` | Circular icon buttons, status badges, nearby device rows, queue rows, share URL pill |

---

## Core Components

### Buttons
- **`button-primary`**: Background `#111111`, text `#ffffff`, `16px` weight `500`, height `48px`, padding `0 32px`, `border-radius: 30px`, border `none`. Active tap: `transform: scale(0.97); opacity: 0.85;`.
- **`button-secondary`**: Background `#f5f5f5`, text `#111111`, `16px` weight `500`, height `48px`, padding `0 32px`, `border-radius: 30px`, border `none`. Active tap: `transform: scale(0.97);`.
- **`button-outline`**: Background `#ffffff`, text `#111111`, `1px solid #cacacb`, `14px–16px` weight `500`, height `40px–48px`, `border-radius: 30px`.
- **`button-icon-circular`**: Background `#f5f5f5` or `transparent`, icon `#111111`, `40px × 40px` (with `>= 48px` mobile hit target), `border-radius: 9999px`.
- **`filter-chip` / toggle pill**: Default `#ffffff` with `1px solid #cacacb` text `#111111`; Active flips completely to `#111111` fill with `#ffffff` text.

### Inputs
- **`pin-input` / `text-pill`**: Background `#f5f5f5`, text `#111111`, `border-radius: 24px`, height `48px`, `padding: 0 20px`, `border: 2px solid transparent`. Focused state: `#ffffff` background + `2px solid #111111` border.

### Live Transfer Telemetry & Signal Orange Rules
- **Progress Track:** `0px` radius, `4px` height, `#e5e5e5` background track, `#F86939` solid Signal Orange fill (transitions to `#007d48` upon verified BLAKE3 completion).
- **Status Dot:** `8px × 8px` solid circle (`9999px`). `#F86939` when actively transferring or Stealth Relay engaged; `#007d48` when ready / verified; `#d30005` on error / cap reached. Zero CSS glow or pulse blur — clean solid color only (optional crisp geometric opacity step if active).
- **Drop Zone:** `0px` radius, `#f5f5f5` flat surface, `1px dashed #cacacb` or clean `#f5f5f5` block with `1px solid #111111` border on active file drag-over. Never rounded corners, never drop shadows.

### QR Code Scannability Rule
- **Always Dark-on-White Modules:** Phone camera scanners struggle with inverted (white-on-black) QR codes. Even when `[data-theme="dark"]` is active, `.qr-box` in `PinDisplay.svelte` MUST render inside a crisp flat `#ffffff` quiet-zone container (`padding: 12px`, `border-radius: 0px`, `1px solid var(--border-hairline)`) with `#111111` QR modules.

### Disclosure & Telemetry Rows
- Stacked rows separated by `1px solid var(--border-hairline)` bottom hairline, `18px–24px` vertical padding, label in `var(--text-primary)` (`16px` / `500`) left-aligned, value or toggle control right-aligned in tabular numbers.

---

## Do's and Don'ts

### Do
- Keep `#111111` primary CTAs scarce — at most one solid black primary CTA per fold/panel.
- Stage drop zones and technical panels on `#f5f5f5` (`--color-soft-cloud`) or `#ffffff` (`--color-canvas`) separated by `1px solid #cacacb`.
- Use `#F86939` strictly as an operational signal (transfer progress bar, active relay/P2P dot, live throughput highlight).
- Apply `font-variant-numeric: tabular-nums` to PIN codes, chunk indices, speeds, and sizes.
- Maintain separate Desktop (`DesktopShell`) and Mobile (`MobileShell`) ergonomics.

### Don't
- Don't add `box-shadow` to cards, buttons, modals, or status indicators.
- Don't add `border-radius` to cards, drop zones, panels, or navbars.
- Don't use `#F86939` as a page background, hero fill, or large button fill (primary buttons are always `#111111`).
- Don't introduce extra fonts or weights beyond `Bebas Neue` (400) and `Inter` (400, 500).
- Don't put underlines on buttons, headings, or metrics — reserve underlines solely for active nav tabs (`2px solid #111111`) and inline links.

