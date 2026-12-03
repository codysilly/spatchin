# Dashboard reader and design

The effective palette, typography, spacing, component outlines and responsive
breakpoints are recorded in [UI_DESIGN.md](UI_DESIGN.md). SPA-65 / PR #50
supersedes SPA-63 for the compact airport heading, category badge, METAR panel
and header removal/reordering controls. The paper-plane artwork is specified
separately in [BRANDING.md](BRANDING.md).

Spatchin remains v0.9 and is not ready for actual use. This reader indexes literal
runway references; it performs no closure, reciprocal, lifecycle or schedule interpretation.
All approved aviation snapshots remain unchanged.

## Notice presentation

Each runway has an independent `NOTAMs (n)` toggle and a following detail row
spanning the four runway-table columns. The bounded region contains a simple,
single-column list of complete **LOCAL_FORMAT** strings, visually separated by
source record. No identifier column, reconstructed headings, raw condition text,
ICAO/other representations or technical metadata is rendered, even in hidden DOM.
Source records with duplicate IDs remain distinct. Multiple LOCAL_FORMAT strings
keep source order and render once each within a record; CR, LF, CRLF, Unicode,
whitespace and markup-like text are preserved exactly with safe escaping.

Matching still indexes the original source fields and all provider representations.
Counts are associated **source-record counts**, not displayed string counts. Missing
LOCAL_FORMAT does not erase an association: show `LOCAL_FORMAT text unavailable.`
when no string entry exists. A supplied empty string renders as an empty string,
never as another representation or reconstructed notice. The normalizer's mapping
is unchanged; `formatted_texts` entries retain provider type and source field.

Named, keyboard-focusable, viewport-bounded scroll regions retain sticky runway
captions. Routine rerenders
retain practical scroll position/focus; explicit SCAN navigation reveals its target
inside the region and page viewport. Mobile source text is 14px, secondary text
at least 12px in the data labels, and primary touch controls at least 44px tall.

There is no airport-wide reader or replacement view. All original records,
representations, metadata, unmatched and airport-wide records remain in the
accepted snapshot and existing storage architecture. The published fixed MEM snapshot inspected on November 20, 2026 contains **38** notices and **59** provider text representations (38 LOCAL_FORMAT, 21 ICAO), retrieved 2026-11-15 10:39 UTC. Completeness remains UNKNOWN and automatic updates are disabled; this is not a live or complete airport feed.
Only associated LOCAL_FORMAT text is rendered and searchable. Source-data
preservation is checked in memory, not by claiming 131 DOM-rendered representations.

Sorting is ascending: explicit four-digit source year first (records without one
follow), then domestic, international, other, missing identifier families. Domestic
month and serial are numeric. International series, source suffix year and serial
use deterministic natural-numeric comparison, without expanding two-digit years.
Other identifiers use natural numeric tokens; ties preserve source order. Dates do
not supply missing years. Neither sorting nor matching changes original records.

Unavailable collections, unknown coverage and no literal matches have different
labels. Empty collections do not establish zero coverage. A display of explicitly
verified zero requires all of: an empty notices array, `completeness: "VERIFIED"`,
`zero_verified: true` and a nonempty `verification_reference`. These are explicit
local publication assertions, **not inferred FAA fields**. No current production
snapshot supplies this evidence. Elapsed snapshot age is shown without inventing
a freshness threshold. Existing collection warnings survive failed reloads.
The running dashboard shows this context once in the prominent per-airport
summary, with concise row labels associated through aria-describedby. Original
collection/legal warnings and failed-reload retention/recovery remain visible.

MEM's fixed diagram header link and dates are preserved from verified metadata
in commit `a986cedf13bcde536987848b16bf91d2d1213eff`; no URL is constructed.
The chart is effective 2026-10-29 through 2026-11-26, not automatically refreshed.
No verified diagram links exist locally for ORD, LAX, JFK or catalog-only airports.
The NASR bearing-source ZIP remains in the underlying runway data, never used as
a diagram. The removed card-details disclosure is not retained in hidden markup.

## METAR panel and airport actions (SPA-65)

Each configured airport has a separate **bordered inset METAR panel**. Its small,
muted METAR source label links to
`https://aviationweather.gov/data/metar/?ids=<verified ICAO>`. Only existing
verified station mappings are used; unknown mappings get a noninteractive label
with an accessible unavailable explanation. Links use a station-specific accessible
name, visible focus, `target="_blank"` and `rel="noopener noreferrer"`. No link
is fetched by the application or by offline tests. General site Sources remain.

The coded METAR remains unmodified in 21px Inconsolata (20px on compact mobile);
observation time, freshness, gusts and component/color calculations remain.
Show details and its duplicate fields/explanations are removed.

The **header**, not the footer, now contains a six-dot 44×44 reorder grip and
a 44×44 × remove button. Pointer, touch and keyboard reorder preserve the
saved `spatchin-airports` order. Removal focuses the next/previous remaining
card's removal control, or the add-airport field when empty. The footer retains
the NOTAM snapshot reload action and the label
`Published snapshot · No live provider request`; internal loader check timestamps
remain available to the data loader but are not displayed.

## Airport and time controls

`airport-catalog.js` contains the owner's 130-code export of approved C070
Sheet1!A1:A130, supplied locally on 2026-11-14, from
https://docs.google.com/spreadsheets/d/17J10F734gVQ5XfTDkPzEoYQZPZMvZ1CUmb8Ghw05fmA/edit.
The export is the selection authority, not verified airport metadata. For example,
DJT is retained verbatim, not corrected by guessing. Only the existing four airport
ICAO/name mappings and published feeds are available. Other selected airports show
unavailable metadata/data; no K-prefix mapping or provider lookup is attempted.
Existing saved selections remain usable; new additions must be catalog members.
Maximum 30 total, MEM is removable, and an intentional empty selection persists.

The per-card UTC selector retains the original METAR observation option. When the
published TAF has decoded forecast periods, a separate TAF option, a 30-minute
step slider and an exact-minute UTC date/time control become available. Changing
the control updates all runway-end head/tail and crosswind calculations at that
airport. The same 5/10/15-kt color thresholds and gust calculations apply.
The UI marks forecast mode in blue and labels the selected UTC time, TAF issue
time, publication time, and heading source; selecting the observation returns
to METAR-only runway values. Forecast selection lasts for the current browser
session and is preserved during routine rerenders, but is not saved between
visits. Other C070 airports do not get guessed ICAO mappings or forecast data.
Existing METAR calculations/70-minute freshness and ATIS extraction remain.

## TAF collection (SPA-74)

The AWC TAF updater runs from `.github/workflows/taf-update.yml` at six UTC minutes per hour (08/18/28/38/48/58) and supports manual dispatch. Each run makes one batched HTTPS request, validates station, raw text and issue/validity times, and saves decoded `fcsts[]` wind periods alongside the original raw TAF. An issue already saved by SPA-74 can gain its missing decoded groups on a later collection of the same issue. Malformed periods are excluded; temporary upstream omission of decoded periods does not erase previously saved groups. Missing stations retain their latest accepted reports; complete retrieval failures do not rewrite the file. The browser polls the published snapshot every two minutes and does not call AWC directly. CI uses synthetic responses without provider contact.

The raw TAF display places FM (six-digit start time), BECMG/BCMG, TEMPO, and PROB groups on new indented lines; a combined PROB30 TEMPO group stays together. This is display-only formatting: the original `rawTAF` text and source link are preserved. The timeline selects BASE and FM as prevailing wind periods. It displays TEMPO and PROB changes as separate alternative wind components with their source labels; a TEMPO/PROB group without wind does not invent an alternate wind. During a BECMG wind transition, runway components are unavailable because the exact change time is unknown. After the transition, the new wind is used until a later FM period. VRB winds, missing decoded winds and stale TAF issues have no calculated components. A TAF issue becomes stale only when it is more than six hours old. At exactly six hours from issuance, the TAF remains current if still valid. At or after its validity end (exclusive), a TAF instead displays **NO LONGER VALID** in red, even when the issue is under six hours old. Expired reports keep their raw source text but cannot supply runway forecast components; forecast controls are unavailable. Raw stale forecasts also remain visible, but stale forecast wind calculations are disabled. All times are UTC, and no aviation data is used to make runway-operation or flight-safety decisions.

The project has not independently verified a current live AWC decoded response for these four stations through this issue. Passing offline tests establishes only synthetic-case behavior. Production collection and a browser check against an actual saved `data/tafs.json` are separate verification conditions.

Following the owner's November 24, 2026 decision, the dashboard and its TAF forecast timeline are visible on the public homepage with a prominent WIP/unvalidated banner. This is not a validation of the data for operational use.

## Remaining acquisition dependencies

Current raw-NOTAM population across the 130-airport catalog still needs a trustworthy accepted live baseline/cutover, delta continuity, reviewed private request accounting and a separately authorized collection-to-publication path. Offline Initial Load decoding, airport association, message identity and synthetic delta candidate work have been merged in PRs #34–#38; these are not live FAA polling or permission to publish new data. Existing HTTP/history code from PR #22 remains separate. This UI work does not activate collectors, change schedules, consume FAA allowances or change production configuration.

## Public URL — owner decision November 24, 2026

`https://www.spatchin.com/` publicly serves the v0.9 WIP dashboard, with the banner **“WORK IN PROGRESS. Under development and not yet validated.”** The retired holding page is gone. The public root loads the existing root scripts, styles and `data/` snapshots directly without an extra `<base>` element. The historic `dashboard/index.html` copy remains for local tests but is excluded from GitHub Pages, as are synthetic preview and private staging source files. No login is required for the public homepage. The separately deployed Cloudflare `dev.spatchin.com` Worker and Access applications must be retired through Cloudflare, without weakening their authentication while they remain active.

No change to aviation data, acquisition cadence, evidence/NOTAM safeguards or the v0.9 version accompanied this public UI change.

## SPA-116 compact UI first pass

METAR and TAF raw text use 15 px Inconsolata, weight 400, line-height 1.3. The ordinary current METAR status is omitted; stale/unavailable/retained-data warnings and the existing threshold remain. ATIS omits the routine unofficial label and arrow glyphs while retaining noncurrent statuses, source links and expanded source warnings. Sources is closed by default and retains five separate entries: ATIS, METAR, TAF, UTC forecast selector and NOTAM reader.

## SPA-117 second UI pass

Uniform METAR, TAF and ATIS inset panels replace the former standalone report labels and asymmetric layout. Verified source links are embedded in the report's existing prefix (METAR/SPECI/TAF plus station, or station alone when the report omits the type). If no recognizable prefix is present, source access remains available separately. TAF CURRENT is omitted; stale, future, expired, unavailable and failed-refresh warnings are unchanged. SCAN literal phrases continue across inline source links. All acquisition and forecast calculations are unchanged.

## SPA-118 compact card and toolbar

Card headers use 9 px top padding, a 4 px text-row gap and 8 px clearance before METAR. The IATA remains 24 px, flight category 8 px, and airport name 12 px with ellipsis and a full-name title attribute. Controls remain 44 px with independent placement. Collapsed SCAN and airport-add controls share a row, with equal 44 px height and a compact labeled input. Current ATIS direction labels omit the routine CURRENT suffix; abnormal states remain visible.

## SPA-124 fourth UI pass

NOTAM text remains LOCAL_FORMAT only. If usable alternative-format text exists but no usable LOCAL_FORMAT text, the individual placeholder is omitted. The reader retains all records and reference counts, with one aggregate notice explaining omitted text. Empty/no-usable-text records retain a warning. Snapshot reload remains same-origin, not a provider request. TAF range selection evaluates existing decoded wind logic over prevailing intervals and includes overlapping TEMPO/PROB alternatives with time ranges. BECMG transitions and gaps must not show a fabricated prevailing wind; exact time selection still uses the existing instant logic. Full retrieval date and coverage/freshness provenance remain available in expanded NOTAM view.

## SPA-126 fifth UI pass

The draggable forecast timeline and exact UTC time control remain available for valid forecasts. Current returns the selected airport to its observed METAR wind; the existing forecast uncertainty and validity checks remain. NOTAM lists display only nonblank LOCAL_FORMAT text, with a single counted warning for records without displayable text, including empty OTHER:ICAO representations. Runway counts still include every matching record; absence of displayed text does not establish absence of NOTAMs.

## SPA-127 sixth UI pass

The selected forecast summary uses a compact UTC timestamp and decoded aviation wind notation. Applicable uncertainty, unavailable and bearing warnings remain visible, and alternate wind components remain separate from prevailing components. Raw TAF text, validity, calculations and source data are unchanged.

## SPA-131 eighth UI pass

The selected forecast is one cyan `MM/DD HH:MMZ • DDDSSGggKT` line inside the timeline, followed by applicable wind warnings and Current. The observed mode shows the neutral slider timestamp without forecast wind. Slider movement previews a pending timestamp until the selection is committed; components remain tied to the committed selection. The NOTAM snapshot reload uses the approved single circular arrow with a solid tip; the action is unchanged. Expanded ATIS retains raw reports, issue information and the `atis.info` station-page link; timestamps remain in source data and freshness calculations. Historical reports are labeled and unknown coverage remains visible. The extraction disclaimer is retained in Sources.

## SPA-128 seventh UI pass

The dashboard uses prevailing wind components only in the runway table. The model still preserves decoded TEMPO/PROB alternatives; actual alternate wind warnings remain in the forecast summary, while conditional weather without specified alternate wind does not add wind warnings. The raw TAF remains unchanged. The timeline and Current reset remain; exact-time input is removed. Airport NOTAM details omit redundant metadata and the missing-text count explanation while retaining retrieval time and unknown/stale header warnings. An all-undisplayable airport list explicitly reports NO DISPLAYABLE NOTAM TEXT. Runway detail warnings, underlying source representations and counts are unchanged. ATIS source attribution remains in Sources; excluded collection coverage without retained reports is shown as NO ATIS AVAILABLE, without claiming provider support or conflating configured feed outages with excluded airports.

## SPA-129 NOTAM freshness display

The compact NOTAM header displays STALE to the left of retrieval UTC only when snapshot age exceeds the configured limit (two hours in production). At exactly two hours the tag is absent. Coverage remains UNKNOWN in the data contract; it is not a freshness state. Do not display a general coverage or completeness disclaimer in the dashboard. Original source attribution and actionable warnings remain. Unknown freshness, unavailable data and refresh failures remain explicit. This changes presentation only.

## SPA-133 ninth UI pass

METAR, TAF and ATIS panels have independent cyan snapshot reload controls. Each reload reads only that feed's existing same-origin published snapshot and updates the displayed airports; simultaneous requests for the same feed are coalesced. Polling and provider acquisition remain unchanged. ATIS links from its heading to the existing station page; expanded details contain raw reports and issue information, not a duplicate link. RUNWAY WIND COMPONENTS is a compact default-closed disclosure containing the forecast timeline and complete runway table. Its state survives in-page rerenders and SCAN can reveal nested matches. Column headings use neutral white text in observed and forecast modes; component color rules remain unchanged.
NOTAM advisory body text is white in both airport and runway lists. Status warnings retain their existing colors.

## SPA-134 tenth UI pass

SCAN label is white. Airport identifiers and whole-card disclosure arrows use the observation flight-category color, or neutral gray for missing category. Cards start expanded; collapse hides the body only and persists through in-page refresh/reorder. SCAN navigation reveals hidden matches. The drag handle is next to remove. Diagram links are arrow-only beside the airport name, with source and edition information retained in accessible labels and titles; historical arrows are amber. METAR, TAF, ATIS and NOTAM reloads use the same 44px target and top/right inset. Existing snapshot requests, polling and version remain unchanged.

## SPA-135 eleventh UI pass

Remove the flight category badge and dedicated reorder handle. The IATA code and collapse arrow keep the observation category color (gray when unavailable). Category and stale information is available on IATA hover, keyboard focus and touch. Drag the header after 4 CSS pixels of pointer movement; collapse, source links and remove cannot initiate a drag. Ordinary clicks do not reorder. Keyboard arrows on the focusable header preserve reordering and focus. Only the header disables touch scrolling. The compact two-line header stays identical when the body is collapsed; remove uses a 1px SVG stroke with its 44px hit target retained. Existing airport order storage, cap, acquisition and version are unchanged.

## SPA-137 twelfth UI pass

The airport name and diagram arrow use a start-aligned flex row with a 4px gap. The name does not stretch. The arrow is start-aligned inside its existing 24px link area. IATA hover, keyboard focus and touch show only the observed category (VFR, MVFR, IFR, LIFR), or NO DATA. METAR staleness warnings and source attribution remain in the weather panel. Other header positions, acquisition and version are unchanged.

## SPA-138: Independent airport columns

Airport cards retain saved order in the DOM. At each existing CSS breakpoint, assign cards by their list index modulo the actual grid track count. Each column stacks independently at the configured card gap; the tallest column determines the container height. Single-column and unsupported browsers retain normal grid flow. A ResizeObserver schedules one animation-frame layout pass, ignoring container height-only changes; SCAN reveal scrolls again after placement. Mouse, touch, keyboard order, airport state and data acquisition are unchanged.

## UI15 presentation amendment (2026-11-30)

The [UI15 design contract](UI_DESIGN.md#ui15--sources-collapsed-cards-metar-display-owner-decision-2026-11-30) supersedes the earlier five-entry Sources list, category-colored collapsed header and unscaled METAR prefix. The separate Data limitations disclosure is removed at the owner's direction (2026-11-30). Existing contextual warnings and the WIP banner remain. The collapsed summary uses accepted observed METAR data only; the expanded METAR has a 15px/12px adaptive body and separate muted remarks. Raw source objects, provider links, freshness checks, forecast models, runway data, NOTAM and SCAN behavior remain unchanged. No collector, version or publication-policy changes.

Source limitations: ATIS is an unofficial snapshot; do not use it for real-world flight planning or navigation. Automated advertised runway extraction can be incomplete. METAR and TAF use published AWC observations and forecasts; issue and validity remain in the reports. Runway wind projections use decoded AWC forecast groups, with conditional forecasts uncertain and magnetic variation adjustments approximate. Published NOTAM snapshots do not assess runway availability.

## December 1 UI changes

The runway wind selector lists Current (METAR), prevailing UTC ranges and each decoded FM, TEMPO, PROB and BECMG group. There is no BASE label, slider or separate Current button. Conditional wind scenarios are selectable and identified as conditional; BECMG wind transitions retain uncertainty. Collapsed airport cards show the complete METAR body before RMK; expanding reveals remarks in the existing muted style. NOTAM SCAN remains dashboard-wide and supports saved text and background colors. Zero literal matches are represented by NOTAMs (0), without a duplicate caption. The logo and wordmark reload the current page; the version label is unchanged.

## December 3 UI changes

Airport cards start collapsed on first use and when added. Whole-card expansion is stored locally by IATA code, survives reload and reorder, and is updated by SCAN reveal. Removal clears the saved state for that airport. The WIP banner is twice its prior height, with a slightly translucent background; its X dismisses it persistently in the current browser. Other warnings are unchanged. All forecast dropdown text is white.
