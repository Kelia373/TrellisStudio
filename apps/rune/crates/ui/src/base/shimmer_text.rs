//! `ShimmerText` (`components/ui/shimmer-text.tsx`, `.t-shimmer` in `index.css`): a loading label
//! in `shimmer-base` with a `shimmer-highlight` band sweeping across its glyphs, left to right,
//! once every `--shimmer-dur`, at a constant speed.
//!
//! The CSS paints a `linear-gradient(90deg, transparent 40%, highlight 50%, transparent 60%)`
//! at `background-size: 400%` into the glyphs and moves it from `background-position: 100%` to
//! `0%`. For a label `w` wide that is a band `0.8 w` across, bright at its centre and fading
//! linearly to nothing at its edges, whose centre runs from `-w` to `2 w`: on the label for 60%
//! of the period, off it for the rest. Rune has no text-clipped gradient, so the band is the
//! toolkit's shimmer shape: a window with linear soft edges slides across the label while a
//! bright copy inside it slides back by the same amount, so the copy stays on the dim glyphs.
//! Reduced motion shows the base colour only, as the CSS does (`animation: none` parks the band
//! off the label).

use rune::{Cycle, Easing, El, LoopSpec, TextStyle, el, text};
use theme::Tokens;

/// The band's width, in label widths (`transparent 40%` to `transparent 60%` of `400%`).
pub const BAND: f32 = 0.8;
/// Where the band's left edge starts and ends each period, in label widths.
const FROM: f32 = -1.0 - BAND / 2.0;
const TO: f32 = 2.0 - BAND / 2.0;

/// Whole while motion runs, gone under reduced motion: `Cycle::still` is what a reduced window
/// samples. Constant, so it never repaints on its own.
const SHOWN: Cycle = Cycle { period: 1.0, phase: 0.0, stops: &[(0.0, 1.0), (1.0, 1.0)], still: 0.0, fps: 1.0 };

pub fn shimmer_text(t: &Tokens, s: impl Into<String>, font: TextStyle, still: bool) -> El {
    let s = s.into();
    let base = text(s.clone()).font(font).color(t.colors.shimmer_base);
    if still {
        return base;
    }
    let (w, _) = rune::text::measure(&s, &[], font, None);
    if w <= 0.0 {
        return base;
    }
    let band = w * BAND;
    let period = f64::from(t.numbers.shimmer_dur) / 1000.0;
    // A slide moves in fractions of the sliding node's own width: both nodes are `band` wide.
    let sweep = |from: f32, to: f32| LoopSpec::slide(period, [from, 0.0], [to, 0.0]).easing(Easing::LINEAR);
    let (from, to) = (FROM / BAND, TO / BAND);
    let lit = el()
        .key("shimmer-lit")
        .absolute(0.0, 0.0)
        .w(band)
        .h_full()
        .looping(sweep(-from, -to))
        .child(text(s).font(font).color(t.colors.shimmer_highlight).absolute(0.0, 0.0));
    let window = el()
        .key("shimmer-band")
        .absolute(0.0, 0.0)
        .w(band)
        .h_full()
        .clip_fade_linear(band / 2.0, 0.0, band / 2.0, 0.0)
        .looping(sweep(from, to))
        .child(lit);
    let cover = el().absolute(0.0, 0.0).w(w).h_full().a11y_hidden().cycle(SHOWN).child(window);
    el().child(base).child(cover)
}
