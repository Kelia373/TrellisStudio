//! Pure-Rust Set-of-Marks overlay + PNG encoding for the fast observe fallback.
//!
//! Operates on an already captured RGBA buffer (screen coordinates in
//! `capture_rect`), scales it down to `max_width` (<= 1024), draws a numbered
//! outline + label chip for every visible element, then encodes PNG + base64.
//! Kept platform-neutral so it is unit-testable without Windows.

use std::io::Cursor;

use base64::Engine as _;

use super::ops::FastElement;

/// One contact-sheet digit glyph, 5 columns by 7 rows (`'#'` = lit pixel).
const DIGITS: [[&str; 7]; 10] = [
    ["###", "#.#", "#.#", "#.#", "#.#", "#.#", "###"],
    ["..#", "..#", "..#", "..#", "..#", "..#", "..#"],
    ["###", "..#", "..#", "###", "#..", "#..", "###"],
    ["###", "..#", "..#", "###", "..#", "..#", "###"],
    ["#.#", "#.#", "#.#", "###", "..#", "..#", "..#"],
    ["###", "#..", "#..", "###", "..#", "..#", "###"],
    ["###", "#..", "#..", "###", "#.#", "#.#", "###"],
    ["###", "..#", "..#", "..#", "..#", "..#", "..#"],
    ["###", "#.#", "#.#", "###", "#.#", "#.#", "###"],
    ["###", "#.#", "#.#", "###", "..#", "..#", "###"],
];

const BOX_COLOR: [u8; 4] = [255, 48, 48, 255];
const LABEL_BG: [u8; 4] = [220, 20, 20, 255];
const LABEL_FG: [u8; 4] = [255, 255, 255, 255];

fn set_pixel(buf: &mut [u8], width: u32, height: u32, x: i32, y: i32, color: [u8; 4]) {
    if x < 0 || y < 0 || x as u32 >= width || y as u32 >= height {
        return;
    }
    let idx = ((y as u32 * width + x as u32) * 4) as usize;
    if let Some(px) = buf.get_mut(idx..idx + 4) {
        px.copy_from_slice(&color);
    }
}

#[allow(clippy::too_many_arguments)]
fn fill_rect(
    buf: &mut [u8],
    width: u32,
    height: u32,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    color: [u8; 4],
) {
    for yy in y..y.saturating_add(h) {
        for xx in x..x.saturating_add(w) {
            set_pixel(buf, width, height, xx, yy, color);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn draw_rect_outline(
    buf: &mut [u8],
    width: u32,
    height: u32,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    thickness: i32,
    color: [u8; 4],
) {
    let x1 = x.saturating_add(w);
    let y1 = y.saturating_add(h);
    for t in 0..thickness.max(1) {
        // Top / bottom
        for xx in x..=x1 {
            set_pixel(buf, width, height, xx, y + t, color);
            set_pixel(buf, width, height, xx, y1 - t, color);
        }
        // Left / right
        for yy in y..=y1 {
            set_pixel(buf, width, height, x + t, yy, color);
            set_pixel(buf, width, height, x1 - t, yy, color);
        }
    }
}

fn draw_digit(buf: &mut [u8], width: u32, height: u32, digit: usize, x: i32, y: i32, scale: i32) {
    let glyph = DIGITS[digit.min(9)];
    for (row_idx, row) in glyph.iter().enumerate() {
        for (col_idx, ch) in row.bytes().enumerate() {
            if ch == b'#' {
                fill_rect(
                    buf,
                    width,
                    height,
                    x + col_idx as i32 * scale,
                    y + row_idx as i32 * scale,
                    scale,
                    scale,
                    LABEL_FG,
                );
            }
        }
    }
}

fn draw_number_label(
    buf: &mut [u8],
    width: u32,
    height: u32,
    mut x: i32,
    mut y: i32,
    number: usize,
) {
    let text = number.to_string();
    let scale = 2;
    let digit_w = 3 * scale;
    let digit_h = 7 * scale;
    let pad = 3;
    let gap = 2;
    let label_w =
        pad * 2 + text.len() as i32 * digit_w + (text.len().saturating_sub(1)) as i32 * gap;
    let label_h = digit_h + pad * 2;
    if x + label_w > width as i32 {
        x = (width as i32 - label_w).max(0);
    }
    if y + label_h > height as i32 {
        y = (height as i32 - label_h).max(0);
    }
    fill_rect(buf, width, height, x, y, label_w, label_h, LABEL_BG);
    draw_rect_outline(
        buf,
        width,
        height,
        x,
        y,
        label_w - 1,
        label_h - 1,
        1,
        LABEL_FG,
    );
    for (idx, ch) in text.bytes().enumerate() {
        if ch.is_ascii_digit() {
            let digit = (ch - b'0') as usize;
            let dx = x + pad + idx as i32 * (digit_w + gap);
            let dy = y + pad;
            draw_digit(buf, width, height, digit, dx, dy, scale);
        }
    }
}

/// Draw numbered boxes for `elements` onto the scaled RGBA buffer.
///
/// `capture_rect` is `[origin_x, origin_y, capture_w, capture_h]` in screen
/// coordinates; `out_w` / `out_h` are the scaled buffer dimensions.
#[allow(clippy::too_many_arguments)]
pub fn draw_som_overlay(
    rgba: &mut [u8],
    out_w: u32,
    out_h: u32,
    capture_rect: [i32; 4],
    elements: &[FastElement],
) {
    let [capture_x, capture_y, capture_w, capture_h] = capture_rect;
    if out_w == 0 || out_h == 0 || capture_w <= 0 || capture_h <= 0 {
        return;
    }
    let scale_x = out_w as f32 / capture_w as f32;
    let scale_y = out_h as f32 / capture_h as f32;
    for element in elements {
        let [ex, ey, ew, eh] = element.rect;
        let rel_x = ex - capture_x;
        let rel_y = ey - capture_y;
        // Fully off-screen / off-capture elements get no marker.
        if rel_x + ew < 0 || rel_y + eh < 0 || rel_x >= capture_w || rel_y >= capture_h {
            continue;
        }
        let x = ((rel_x as f32 * scale_x).floor() as i32).clamp(0, out_w as i32 - 1);
        let y = ((rel_y as f32 * scale_y).floor() as i32).clamp(0, out_h as i32 - 1);
        let x2 = (((rel_x + ew) as f32 * scale_x).ceil() as i32).clamp(x + 1, out_w as i32 - 1);
        let y2 = (((rel_y + eh) as f32 * scale_y).ceil() as i32).clamp(y + 1, out_h as i32 - 1);
        let w = (x2 - x).max(1);
        let h = (y2 - y).max(1);
        draw_rect_outline(rgba, out_w, out_h, x, y, w, h, 2, BOX_COLOR);
        // Prefer placing the chip above the box; fall back to inside top-left.
        let label_y = if y >= 22 { y - 20 } else { y + 2 };
        draw_number_label(rgba, out_w, out_h, x, label_y, element.id);
    }
}

/// Scale an RGBA buffer down so its width is <= `max_width`.
pub fn scale_rgba_to_width(
    rgba: &[u8],
    width: u32,
    height: u32,
    max_width: u32,
) -> Result<(Vec<u8>, u32, u32), String> {
    if width == 0 || height == 0 {
        return Err("empty capture".to_string());
    }
    if width <= max_width {
        return Ok((rgba.to_vec(), width, height));
    }
    let image = image::RgbaImage::from_raw(width, height, rgba.to_vec())
        .ok_or_else(|| "RGBA buffer size mismatch".to_string())?;
    let new_w = max_width.max(1);
    let new_h = ((height as f64 * new_w as f64 / width as f64).round() as u32).max(1);
    let resized =
        image::imageops::resize(&image, new_w, new_h, image::imageops::FilterType::Triangle);
    Ok((resized.into_raw(), new_w, new_h))
}

/// Encode RGBA pixels as PNG, then base64 (standard alphabet).
pub fn encode_png_base64(rgba: &[u8], width: u32, height: u32) -> Result<String, String> {
    let image = image::RgbaImage::from_raw(width, height, rgba.to_vec())
        .ok_or_else(|| "RGBA buffer size mismatch".to_string())?;
    let mut cursor = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(image)
        .write_to(&mut cursor, image::ImageFormat::Png)
        .map_err(|error| format!("PNG encode failed: {error}"))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(cursor.into_inner()))
}

/// Scale, overlay numbered boxes, and encode to base64 PNG.
pub fn render_som_png(
    rgba: &[u8],
    width: u32,
    height: u32,
    capture_rect: [i32; 4],
    elements: &[FastElement],
    max_width: u32,
) -> Result<String, String> {
    let (mut scaled, out_w, out_h) = scale_rgba_to_width(rgba, width, height, max_width)?;
    draw_som_overlay(&mut scaled, out_w, out_h, capture_rect, elements);
    encode_png_base64(&scaled, out_w, out_h)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tiny_element(id: usize, rect: [i32; 4]) -> FastElement {
        FastElement {
            id,
            hwnd: 10,
            pid: 20,
            window_title: "Demo".to_string(),
            control_type: "Button".to_string(),
            name: "OK".to_string(),
            rect,
            cx: rect[0] + rect[2] / 2,
            cy: rect[1] + rect[3] / 2,
            enabled: true,
            focused: false,
        }
    }

    #[test]
    fn render_som_png_scales_and_places_deterministic_marker_pixels() {
        // 2048x1024 solid grey capture -> scaled to 1024x512.
        let width = 2048;
        let height = 1024;
        let rgba = vec![128u8; (width * height * 4) as usize];
        let elements = vec![tiny_element(12, [200, 200, 400, 100])];
        let png = render_som_png(
            &rgba,
            width,
            height,
            [0, 0, width as i32, height as i32],
            &elements,
            1024,
        )
        .expect("png");
        assert!(png.starts_with("iVBORw0KGgo"), "PNG base64 prefix");
        // Also verify the overlay mutated expected pixels at scaled coords.
        let (mut scaled, out_w, out_h) =
            scale_rgba_to_width(&rgba, width, height, 1024).expect("scaled");
        assert_eq!((out_w, out_h), (1024, 512));
        assert_eq!(&scaled[0..4], &[128, 128, 128, 128]);
        draw_som_overlay(
            &mut scaled,
            out_w,
            out_h,
            [0, 0, width as i32, height as i32],
            &elements,
        );
        // Scaled box starts at (100, 100): outline pixel is red.
        let idx = ((100 * out_w + 100) * 4) as usize;
        assert_eq!(&scaled[idx..idx + 4], &BOX_COLOR);
        // Label chip has some white digit pixels somewhere in the buffer.
        assert!(scaled.as_chunks::<4>().0.contains(&LABEL_FG));
    }

    #[test]
    fn overlay_skips_off_capture_elements_without_panicking() {
        let mut buf = vec![0u8; 16 * 16 * 4];
        let elements = vec![tiny_element(1, [5000, 5000, 10, 10])];
        draw_som_overlay(&mut buf, 16, 16, [0, 0, 100, 100], &elements);
        assert!(buf.iter().all(|&b| b == 0));
    }
}
