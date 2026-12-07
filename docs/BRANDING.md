# Spatchin branding

The owner approved the expanded blue-glow paper plane on December 7, 2026 (SPA-169). It replaces the earlier artwork from SPA-168.

## Canonical paper plane

Use `assets/branding/paperplane-blue-glow.webp` in the header of the root dashboard, the compatibility dashboard and both local previews. The 1254 × 1254 pixel master is the owner's supplied `paperplane-blue-glow3(1).webp`, preserved byte for byte. The compact dashboard header displays it in an 18 × 18 px box on desktop and narrow screens. The dashboard logo and wordmark share the Reload Spatchin button.

The 16 × 16 and 32 × 32 PNGs are the browser favicons. The 180 × 180 PNG is the Apple touch icon. The supplied PNGs match a direct Lanczos resize of the master to each square icon size. To regenerate them, install Pillow and run `python scripts/render-brand-icons.py`.

## Wordmark

Render **SPATCHIN** as selectable text alongside the paper plane. The dashboard uses Inconsolata Bold, weight 700, color `#e6e6e1`, and letter spacing of `0.0325em` on desktop and `0.0175em` at widths up to 400px. Keep the muted `v0.9` label. Overpass is the interface font and Inconsolata is the aviation-data font.

## Maintenance

When asset paths change, update the four HTML entry points, the staging asset manifest and its check, and the matching assets in the Pages allowlist. SPA-169 keeps the existing paths. Git history retains the retired assets. Local previews and private staging keep their existing publication boundaries.

Run `node --test tests/branding-assets.test.cjs`, the offline frontend and staging checks, and the desktop and narrow browser tests. Verify the Pages build against the merge commit.
