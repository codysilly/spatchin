# Spatchin UI design baseline

**SPA-116: compact UI first pass, owner approved 27 November 2026.**

This is the **current** dashboard appearance contract, not a new mockup. The previous functional UI redesign was [SPA-65 / PR #50](https://github.com/codysilly/spatchin/pull/50), merged as `79259221a774436c2a6bae0e8112a1f97eb2aa64`. It supersedes conflicting details in [SPA-63 / PR #39](https://github.com/codysilly/spatchin/pull/39): the airport code is now compact; the four-segment flight-category strip is gone; the remove control is in the header; raw METAR is an inset panel. SPA-116 supersedes the earlier header, airport identifier, report typography, freshness labels, ATIS labels and Sources presentation.

## Source of truth and precedence

1. `index.html` and `app.js`: public dashboard structure and semantic/UI behavior (`dashboard/index.html` is a local compatibility copy).
2. `styles.css`: consolidated **structural foundation**, containing layout, SCAN, ATIS, NOTAM reader and accessibility utilities (SPA-68).
3. `charcoal-dashboard.css`: **authoritative current palette and component appearance**, loaded after `styles.css`.
4. This document: approved values and the rationale for retaining them.
5. `BRANDING.md`: airplane geometry, gradient, wordmark tracking and raster icons. It is authoritative for the logo and should not be duplicated or reinterpreted here.

SPA-68 consolidated the original `styles.css` and `dashboard.css` into one structural `styles.css`, removed the superseded navy theme roots and gradients, and retired the `dashboard.css` file. Old component-compatibility rules remain only where needed for computed-style parity and SCAN/NOTAM functionality. SPA-65's obsolete category-strip and footer-remove selectors were removed. The charcoal layer retains the approved appearance. Do **not** infer final styling from an earlier foundation rule without checking computed styles.

## Palette

| Purpose | Effective value | Use |
| --- | --- | --- |
| Page background | `#100e0b` with three fixed, blurred screen gradients | Liquid Metal Aura (SPA-162) |
| Header / charcoal base | `#1b1d1f` | Header and component base |
| Airport card / hover | `rgba(45,49,52,.94)` / `rgba(52,56,59,.94)` | Slightly translucent charcoal surfaces |
| Inset surface | `#151617` | METAR, NOTAM and selected controls |
| Border / divider | `#3a3d40` | Thin panel outlines, table hairlines, separators |
| Primary text | `#e6e6e1` | Headings and primary data |
| Muted text | `#a3a6a8` | Descriptions, metadata, unavailable states |
| Warning / label | `#ffb000` | Staleness, NOTAM headings and SCAN label |
| Link / action | `#4fd1e6` | Links, outlined action buttons and focus ring |
| Headwind / VFR | `#b4e33d` | Headwind values and VFR badge |
| MVFR | `#4fd1e6` | Flight-category badge |
| IFR / high tailwind or crosswind | `#ff6b6b` | Flight badge and wind values |
| LIFR | `#ff4fd8` | Flight-category badge |

These colors are CSS custom properties at the top of `charcoal-dashboard.css`: `--bg`, `--panel`, `--panel2`, `--line`, `--text`, `--muted`, `--blue`, `--amber`, `--green`, `--red` and `--flight-*`.

**Limited exceptions:** the development warning banner uses a brown/gold warning treatment, link hover is lighter cyan (`#8deaff`), interactive selection backgrounds use charcoal shades (`#243034`, `#292c2e`), and SCAN highlight colors can vary by keyword. The approved *airplane logo itself* uses a blue glow behind a white paper plane with black outlines; the restriction on decorative gradients applies to **component surfaces**, not that mark or the owner-approved page background (SPA-162).

## Typography

- **Overpass** (400, 600, 700, 800): headings, airport names, interface labels, controls.
- **Inconsolata** (400, 700): SPATCHIN wordmark, IATA airport code, coded METAR/TAF/ATIS, numeric weather, runway rows and UTC timestamps. Local fallback stacks are defined in `--font-ui` and `--font-data`.
- Wordmark: see `BRANDING.md` (desktop tracking `0.0325em`; compact mobile `0.0175em`). The logo is **18 px** at all widths; the desktop header targets 22 px.
- Airport IATA: **24 px**, weight 700, tracking `-0.045em` at all widths.
- Airport name: **12 px**, weight 500, line-height 1.15, muted, one line with ellipsis. The full name is in the text and title attribute.
- Raw METAR: **15 px**, weight 400, line-height **1.3**, preserved whitespace. Raw TAF uses the same typography. Never reformat or decode the original report merely for style.
- Runway data values: Inconsolata, generally **16 px** (15 px ≤760px); table column labels are small bold Overpass.

## Geometry, lines and spacing

- **Sharp corners:** 0 px radius on cards, ATIS, reader, controls and inputs; no shadows or decorative gradients on component surfaces. The current SCAN keyword chip may use a small 2 px radius and the focus ring may use an outline.
- **Outlines:** generally **1 px solid `--line`**. Runway row dividers use the same 1 px line; links and actions are cyan; visible keyboard focus uses a 2 px cyan outline (some legacy, reader-specific selectors have stronger focus styles).
- Card grid: **3 equal columns**, **16 px gap** by default; **2 columns at ≤1120px**; **1 column at ≤760px**, **14 px gap** on mobile.
- Header: keep the full UTC clock readable at normal sizes; at **≤340px** the clock moves to a second, right-aligned header row rather than overflowing or shrinking the approved logo.
- Main content padding: **14 px top / 28 px sides / 36 px bottom** desktop, **12 / 14 / 28 px** at ≤760px.
- Card padding: **9 px top** at every width; 22 px sides/bottom desktop, 16 px ≤760px, 12 px ≤400px.
- Dashboard controls-to-cards separation: **40 px** desktop; **22 px ≤760px**.
- Airport header uses a content-driven IATA/badge row and one name line (4 px gap, 8 px to METAR). The grip and diagram/remove controls occupy independent columns spanning both text rows, each with a 44 px touch target. Flight badge is 8 px, 8 px clear horizontal gap and bottom-aligned to the IATA glyphs. No four-segment category bar.
- METAR, TAF and ATIS use equal-width bordered inset panels: **12 px vertical / 14 px horizontal** padding on desktop; **10 / 12 px** ≤760px. Raw METAR and TAF start without standalone labels, with source links on their original opening station text.
- Compact runway rows: **7 px vertical cell padding** and 1 px dividers. The inline NOTAM reader and snapshot warning remain associated with their airport; no inference of operational runway availability.
- Weather panel spacing is **10 px** between panels. NOTAM summary spacing is unchanged.

## UI behavior that styling changes must preserve

- Airport order: six-dot grip supports pointer/touch and keyboard reordering, persists under `spatchin-airports`. Up to 30 airports; MEM is removable.
- Flight badge: use only AWC-provided `fltCat`. Its value is the limiting category of ceiling and visibility; a stale report remains marked stale. Missing data gets **NO DATA**, not an inferred value.
- SCAN searches/highlights current dashboard content, case-sensitive when requested, and maintains an accessible navigation/count display.
- Keep the full runway-end list, original NOTAM text, notices with unknown coverage, source links and UTC/Zulu labels. **Never conceal warnings** to match a screenshot.
- ATIS and METAR data-source statuses and any unavailable/unsupported states remain visible. Do not invent forecasts or recency.

## Validation and change procedure

- Run the existing offline frontend checks, with **computed-style browser assertions** at 1440, 1120, 760, 390 and 320px (effective palette, 1px lines, square corners, typography, spacing, 44px controls and horizontal overflow). Check the intentional ≤340px clock wrap; recheck intermediate layouts if changing breakpoints.
- Compare synthetic browser screenshots when changes affect real page geometry or wrapping. Do not claim public-site pixel parity from source review alone.
- If values change after an owner-approved redesign, update this document and its tests in the **same PR**. Maintain `v0.9` unless the owner authorizes a version increment.
- This visual specification is not a license to change the FAA acquisition cadence, NOTAM semantics, or aviation calculations.

## Public site routing (owner decision: 2026-11-24)

The public root (`/`) once again serves the **working v0.9 dashboard**, not a holding page. At the top of the page, a prominent charcoal/amber banner reads exactly **“WORK IN PROGRESS. Under development and not yet validated.”** The same warning remains in `dashboard/index.html` for legacy offline tests. The primary public document is now `index.html`, with root-relative static asset resolution and no `<base href="../">` override. It loads `styles.css` followed by `charcoal-dashboard.css`.

Jekyll continues to exclude the legacy duplicate `dashboard/`, synthetic `preview/`, and retired private staging source `staging/`. No private login or Cloudflare Access check is required to view the public homepage. The old `dev.spatchin.com` Cloudflare resources are an external account cleanup task, not part of the GitHub Pages serving path. Keep aviation warnings, source links, data acquisition and version safeguards unchanged.

## SPA-116 compact display

The application header uses an 18 px solid gradient airplane, 14 px wordmark and 13 px UTC clock (12 px at narrow widths). The WIP banner is unchanged. Current METAR reports omit the routine status label; stale, unavailable and failed-refresh warnings remain. ATIS landing/departing labels omit arrows and the routine unofficial label; noncurrent warnings and source disclosure remain. Sources is a native details disclosure, closed by default, with five entries in owner-specified order. Preserve the distinction between forecast and observed winds in their controls and labels; retain heading-source warnings in their original context.

## SPA-117 second UI pass

Flight-category text is 8 px with 1 px vertical and 2 px horizontal padding and 4 px additional left separation. ATIS uses 15 px Inconsolata, weight 400 except runway values (700), line-height 1.3. Current TAF status is silent; all noncurrent warnings and source times remain. Links preserve original display tokens, and SCAN treats linked prefixes plus the remainder of a report as one logical text stream. When a verified station has no recognizable report prefix, retain an explicit source link. The existing logo is unchanged pending original artwork.

## SPA-118 third UI pass

The collapsed SCAN toggle, IATA input and Add button are 44 px high on one toolbar row; SCAN gets the flexible width, the input fits its placeholder and has an accessible name instead of a visible label. One parent gap matches the card grid (16 px desktop, 14 px mobile). At narrow widths show the numeric active-keyword count with the full label accessible. When expanded, the SCAN panel uses the full toolbar width; older browsers without subgrid may wrap the airport controls while SCAN is open. Airport names remain static, single-line text with ellipsis. Normal ATIS labels are LANDING and DEPARTING; all abnormal suffixes remain. No change to source content, calculations, logo, version or acquisition.

## SPA-124 fourth UI pass

NOTAM shares the 15px Inconsolata weather panel design. The airport disclosure shows NOTAM and RETRIEVED HHMMZ, with a header reload icon for the published snapshot only. Full metadata is inside the disclosure; compact unknown/stale/unavailable and refresh warnings remain visible. No airport notice count or repeated positive literal-match captions. Raw LOCAL_FORMAT notice text is white; alternate-only records are omitted from the text view, with one aggregate explanation and unchanged reference counts. TAF omits repeated issue/validity metadata. The Current/prevailing-range selector uses decoded BASE/FM boundaries and BECMG wind transition boundaries; temporary alternatives overlap the selected interval and are labeled with their applicable times. Exact-time controls remain available. Wind calculation methodology is in Sources; missing-variation warnings remain. Logo, data, acquisition, version and publication configuration are unchanged.

## SPA-126 fifth UI pass

The forecast dropdown and validity caption are removed. The forecast timeline and exact UTC selector retain existing validity limits; Current resets the selected airport to METAR wind. Runway buttons use 3px vertical and 6px horizontal padding with a 24px minimum target; rows use 3px vertical padding and centered content. Missing LOCAL_FORMAT records are counted in one warning per list instead of placeholder articles. Original records, reference counts and source strings remain intact.

## SPA-127 sixth UI pass

Runway NOTAM buttons use a common 112px width, constrained by the column width, with existing compact padding. The RWY column remains 12% in the charcoal dashboard; Head/Tail uses a supported fixed 6em width on narrow cards and the same 12% width as RWY when the card has enough room. Fixed-layout table algorithms do not reliably resolve mixed-unit max() widths. Cross moves left without changing the RWY-to-Head/Tail position. The normal forecast summary is one line: `TAF MM/DD HH:MMZ • DDDSSGggKT`. Additional lines are reserved for applicable uncertainty or unavailable warnings.

## SPA-131 eighth UI pass

The selected forecast is one cyan `MM/DD HH:MMZ • DDDSSGggKT` line inside the timeline, followed by applicable wind warnings and Current. The observed mode shows the neutral slider timestamp without forecast wind. Slider movement previews a pending timestamp until the selection is committed; components remain tied to the committed selection. The NOTAM snapshot reload uses the approved single circular arrow with a solid tip; the action is unchanged. Expanded ATIS retains raw reports, issue information and the `atis.info` station-page link; timestamps remain in source data and freshness calculations. Historical reports are labeled and unknown coverage remains visible. The extraction disclaimer is retained in Sources.

## SPA-128 seventh UI pass

Excluded airports without retained D-ATIS render one compact NO ATIS AVAILABLE panel. Status warnings remain without the provider prefix, and retained reports remain accessible. Airport NOTAM details retain retrieval time and header warnings without repeated source, coverage, freshness or missing-text explanations; an all-undisplayable list has a short explicit warning. Runway detail lists retain their counted warning. Headwind components use neutral text, tailwinds retain amber 1–4 KT and red 5+ KT, and longitudinal labels use H/T. Conditional weather groups no longer add component rows; actual alternate-wind and transition warnings remain in the forecast summary. Forecast controls use the bounded UTC slider and timestamp with Current at the bottom left; the exact-time input is removed.

## SPA-129 NOTAM freshness header

Show NOTAM, retrieval UTC and the reload control on one header row. Only when snapshot age exceeds its two-hour production limit, show amber STALE immediately before RETRIEVED HHMMZ. Do not show CURRENT or ACQUISITION INTERRUPTED. Do not display a general coverage or completeness disclaimer in the dashboard. Preserve original source attribution and actionable warnings. Retain unavailable, invalid freshness and refresh-failure warnings. No data, acquisition, publication or version changes.

## SPA-133 ninth UI pass

METAR, TAF and ATIS panels have independent cyan snapshot reload controls. Each reload reads only that feed's existing same-origin published snapshot and updates the displayed airports; simultaneous requests for the same feed are coalesced. Polling and provider acquisition remain unchanged. ATIS links from its heading to the existing station page; expanded details contain raw reports and issue information, not a duplicate link. RUNWAY WIND COMPONENTS is a compact default-closed disclosure containing the forecast timeline and complete runway table. Its state survives in-page rerenders and SCAN can reveal nested matches. Column headings use neutral white text in observed and forecast modes; component color rules remain unchanged.
NOTAM advisory body text is white in both airport and runway lists. Status warnings retain their existing colors.

## SPA-134 tenth UI pass

SCAN label is white. Airport identifiers and whole-card disclosure arrows use the observation flight-category color, or neutral gray for missing category. Cards start expanded; collapse hides the body only and persists through in-page refresh/reorder. SCAN navigation reveals hidden matches. The drag handle is next to remove. Diagram links are arrow-only beside the airport name, with source and edition information retained in accessible labels and titles; historical arrows are amber. METAR, TAF, ATIS and NOTAM reloads use the same 44px target and top/right inset. Existing snapshot requests, polling and version remain unchanged.

## SPA-135 eleventh UI pass

Remove the flight category badge and dedicated reorder handle. The IATA code and collapse arrow keep the observation category color (gray when unavailable). Category and stale information is available on IATA hover, keyboard focus and touch. Drag the header after 4 CSS pixels of pointer movement; collapse, source links, airport name and remove cannot initiate a drag. Ordinary clicks do not reorder. Keyboard arrows on the focusable header preserve reordering and focus. Only the header disables touch scrolling. The compact two-line header stays identical when the body is collapsed; remove uses a 1px SVG stroke with its 44px hit target retained. Existing airport order storage, cap, acquisition and version are unchanged.

## SPA-137 twelfth UI pass

The airport name and diagram arrow use a start-aligned flex row with a 4px gap. The name does not stretch. The arrow is start-aligned inside its existing 24px link area. IATA hover, keyboard focus and touch show only the observed category (VFR, MVFR, IFR, LIFR), or NO DATA. METAR staleness warnings and source attribution remain in the weather panel. Other header positions, acquisition and version are unchanged.

## SPA-138: Independent airport columns

Airport cards retain saved order in the DOM. At each existing CSS breakpoint, assign cards by their list index modulo the actual grid track count. Each column stacks independently at the configured card gap; the tallest column determines the container height. Single-column and unsupported browsers retain normal grid flow. A ResizeObserver schedules one animation-frame layout pass, ignoring container height-only changes; SCAN reveal scrolls again after placement. Mouse, touch, keyboard order, airport state and data acquisition are unchanged.

## UI15 — Sources, collapsed cards, METAR display (owner decision 2026-11-30)

[SPA-142](https://linear.app/codesilly/issue/SPA-142/ui15-fit-metar-display-and-remarks). This section supersedes earlier Sources, collapsed-card and METAR presentation instructions. Remaining expanded-card hierarchy changes are separate.

- Sources is a four-entry, closed-by-default disclosure: ATIS → atis.info (https://atis.info), METAR and TAF → Aviation Weather Center, NOTAM → FAA NOTAM Search. The owner subsequently rejected the separate Data limitations disclosure on 2026-11-30; remove it entirely. No acquisition URL changes. Existing contextual warnings and WIP banner remain. The source and operational limitations are documented in DASHBOARD.md and README.md.
- When collapsed, the card uses a lighter charcoal surface, stronger square border, white IATA identifier and disclosure arrow, and a vertical left strip using the existing flight category and color. The summary shows observed METAR wind, reported visibility, the lowest reported BKN/OVC/VV ceiling group (unknown when height is unavailable), and UTC observation time/age. Explicit clear or non-ceiling layers are identified without treating FEW/SCT as a ceiling. Stale/unavailable/retained warnings remain visible. The airport name and diagram link remain in the expanded header. No category derivation or forecast data is added. Summary duplicates are excluded from SCAN; the full report retains searchable text.
- The METAR source link remains station-specific with label METAR. Display removes a recognizable opening station group; malformed/missing groups remain. SPECI is retained as a report group. Whitespace tokenization and the first standalone RMK boundary determine the display only. The remarks retain RMK and its following source text, appear below the body, and use the muted token at 12px nominal size. When the body is at its minimum, both sizes may be 12px.
- Body font size is 15px nominal, reduced by floor(base × available width / unwrapped width), with 12px nominal minimum. At the minimum, wrap only between groups; if one group exceeds the available space, permit horizontal scrolling of the body rather than splitting the group. The existing fixed refresh reservation remains. Font sizes use rem for browser text-size settings and zoom. Recalculate on render, ResizeObserver and document.fonts.ready, including hidden-to-visible transitions. Named constants and pure functions are in app.js.
- Raw METAR data is unchanged. The existing dashboard has no explicit METAR clipboard or export command; browser selection copies visible presentation. Do not add a new clipboard/export mechanism or alter the source object. No changes to data acquisition, publication boundaries, version, thresholds, catalog, NOTAM, runway coverage, forecast calculations or SCAN controls.

Validation: synthetic fixture unit and browser regression coverage, source URL, widths, resize, wrapping, remarks, collapsed summary, retained source, and screenshot checks. Record actual test outcomes in the PR/Linear; native Windows rendering is NOT RUN unless tested there.

## UI16 — Unified header and card refinements (owner decisions 2026-11-30)

[SPA-143](https://linear.app/codesilly/issue/SPA-143/ui16-top-bar-and-card-refinements).

- Desktop: one top bar in this order: logo, wordmark/version, IATA input and Add button, flexible SCAN control, UTC clock. Expanded SCAN panel spans the bar. On screens up to 760px, use separate rows for the brand/clock, airport input, and SCAN; below 341px the clock has its own row. Keep existing 44px control targets and keyboard behavior.
- Both airport card states use a 3px square outer border (#44494d) and lighter charcoal surface (#2d3134). Inner panel styling remains unchanged.
- The 15px category rail extends from the top to the bottom of the card inside its border, with the existing category color and vertical text at the top. It follows disclosure and runway panel height without JavaScript sizing. The IATA and disclosure arrow are white.
- Display the TAF source link as TAF without its recognized opening station identifier. Retain AMD/COR, every subsequent group, existing change-group indentation, the existing source URL, raw data and validation. No new mismatch logic.
- The public and local dashboard banner displays only centered WORK IN PROGRESS, without punctuation or added text. The existing banner styling and other contextual warnings remain.

No changes to provider acquisition, source data, publication scope, thresholds, catalog, version or access controls. Native Windows rendering remains NOT RUN unless tested there.

## SPA-162 Liquid Metal Aura background

Owner approved December 3, 2026. Replaces SPA-161's four-layer aurora. Apply the three supplied radial gradients in their original order, geometry and opacity with screen blending. The body is `#100e0b`; the decorative container is transparent, fixed to the viewport and clipped to avoid full-document blur surfaces. Each layer uses `translateZ(0)`, `will-change: transform`, no pointer events and `aria-hidden`. The fixed stacking context also uses screen blending to composite the group against the body. Mobile blur radii are 95/115/75 px; above the existing 760 px breakpoint use 137/166/108 px. Existing dashboard content is above the layers in a positioned wrapper, without changing the page scroll container. Airport cards retain 94% opacity; operational colors, layout, warnings, insets and controls remain unchanged. No new dependencies, demo content or image assets.
