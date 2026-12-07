# Spatchin branding

The owner approved the black-and-white paper plane on December 7, 2026 (SPA-167).

## Canonical paper plane

Use `assets/branding/paperplane-outline.webp` in the header of the root dashboard, the compatibility dashboard and both local previews. This is the original `paperplane-bw.webp` from the owner’s `spatchin-logo-assets.zip`. The compact dashboard header displays it at 18 × 18 px on desktop and narrow screens. The dashboard logo and wordmark share the existing Reload Spatchin button.

The 16 × 16 and 32 × 32 PNGs are the browser favicons. The 180 × 180 PNG is the Apple touch icon. The repository uses the three supplied PNGs, which match a Lanczos resize of the canonical WebP. To regenerate them, install Pillow and run `python scripts/render-brand-icons.py`.

## Wordmark

Render **SPATCHIN** as selectable text alongside the paper plane. The dashboard uses Inconsolata Bold, weight 700, color `#e6e6e1`, and letter spacing of `0.0325em` on desktop and `0.0175em` at widths up to 400px. Keep the muted `v0.9` label. Overpass is the interface font and Inconsolata is the aviation-data font.

## Maintenance

Update the four HTML entry points, the staging asset manifest and its check, and the matching assets in the Pages allowlist when replacing artwork. Git history retains the retired assets. Local previews and private staging keep their existing publication boundaries.

Run `node --test tests/branding-assets.test.cjs`, the offline frontend and staging checks, and the desktop and narrow browser tests. Verify the Pages build against the merge commit.
