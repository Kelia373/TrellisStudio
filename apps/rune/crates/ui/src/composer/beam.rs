//! `ComposerBeamShell` (`border-beam`, `size="md"`, `colorVariant="mono"`): while a chat's turn
//! runs, a light runs clockwise around the composer's edge, one lap every 1.96 s.
//!
//! The web client masks a spinning conic gradient to the border ring and a soft band inside it.
//! Rune has neither a conic gradient nor a mask, so the beam is built from what it has: a large
//! square of wedges, each a little brighter towards the head (the conic gradient), turned by a
//! rotation loop about the surface's centre, clipped to the surface's corners. Over it lies a
//! blurred copy of the surface's own fill, inset a point, which hides the sweep everywhere but
//! the rim and lets it bleed a few points inward: the border ring and the inner glow in one.
//! It sits under the surface's content and over its fill and border.

use rune::{Color, El, LoopSpec, Shape, el};
use theme::Tokens;

/// One lap, as `border-beam`'s default `md` duration.
const LAP: f64 = 1.96;
/// The turning square's side, in points: its centre sits on the surface's centre, so it covers
/// any composer up to 1600 points across the diagonal (the chat column is 768 wide).
const SIDE: f32 = 1600.0;
/// Wedges in one lap: 2 degrees each, fine enough that neighbours differ by a few percent.
const WEDGES: usize = 180;
/// The head's opacity over the surface. The cover lets a little over half of it through at the
/// rim, which lands near the web's stroke and glow together.
const PEAK: f32 = 0.5;
/// How far in the cover starts, and its blur (sigma): the rim shows through, fading out over
/// some 8 points inward.
const COVER_INSET: f32 = 1.0;
const COVER_BLUR: f32 = 3.0;

/// The beam layer for a surface of corner `radius` filled with `surface`, in the foreground
/// colour (`mono`: light on dark, dark on light). Mount it as the surface's first child, only
/// while the turn runs.
pub fn beam(t: &Tokens, key: &str, radius: f32, surface: Color) -> El {
    let ink = t.colors.foreground;
    let sweep = el()
        .key(format!("{key}-beam-sweep"))
        .w(SIDE)
        .h(SIDE)
        .shape(sweep(ink))
        .looping(LoopSpec::rotation(LAP));
    let cover = el()
        .key(format!("{key}-beam-cover"))
        .pin(
            Some(COVER_INSET),
            Some(COVER_INSET),
            Some(COVER_INSET),
            Some(COVER_INSET),
        )
        .radius((radius - COVER_INSET).max(0.0))
        .fill(surface)
        .blur(COVER_BLUR);
    el().key(format!("{key}-beam"))
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .center()
        .clip_rounded(radius)
        .a11y_hidden()
        .child(sweep)
        .child(cover)
}

/// The conic gradient as wedges from the centre of a 2-by-2 view box, clockwise from the top.
fn sweep(ink: Color) -> Shape {
    let mut shape = Shape::new();
    let point = |f: f32| {
        let a = f * std::f32::consts::TAU;
        [1.0 + a.sin(), 1.0 - a.cos()]
    };
    for i in 0..WEDGES {
        let (f0, f1) = (i as f32 / WEDGES as f32, (i + 1) as f32 / WEDGES as f32);
        let alpha = PEAK * strength((f0 + f1) / 2.0);
        if alpha <= 0.0 {
            continue;
        }
        shape = shape.fill(vec![[1.0, 1.0], point(f0), point(f1)], ink.alpha(alpha));
    }
    shape.view_box(2.0, 2.0)
}

/// The beam's strength at `f` of a lap from the top: the web's ring mask (a long tail from 30 %
/// to 95 %) carrying its brighter sweep (54 % to 78 %, headed at 66 %).
pub(crate) fn strength(f: f32) -> f32 {
    const MASK: [(f32, f32); 10] = [
        (0.0, 0.0),
        (0.30, 0.0),
        (0.36, 0.1),
        (0.44, 0.35),
        (0.52, 1.0),
        (0.80, 1.0),
        (0.86, 0.35),
        (0.92, 0.1),
        (0.95, 0.0),
        (1.0, 0.0),
    ];
    const SWEEP: [(f32, f32); 11] = [
        (0.0, 0.0),
        (0.54, 0.0),
        (0.57, 0.1),
        (0.60, 0.3),
        (0.63, 0.6),
        (0.66, 0.75),
        (0.69, 0.6),
        (0.72, 0.3),
        (0.75, 0.1),
        (0.78, 0.0),
        (1.0, 0.0),
    ];
    lerp(&MASK, f) * (0.3 + 0.7 * lerp(&SWEEP, f) / 0.75)
}

/// Piecewise-linear `stops` at `f`.
fn lerp(stops: &[(f32, f32)], f: f32) -> f32 {
    for pair in stops.windows(2) {
        let ((x0, y0), (x1, y1)) = (pair[0], pair[1]);
        if f <= x1 {
            return if x1 > x0 {
                y0 + (y1 - y0) * ((f - x0) / (x1 - x0)).clamp(0.0, 1.0)
            } else {
                y1
            };
        }
    }
    stops.last().map_or(0.0, |s| s.1)
}
